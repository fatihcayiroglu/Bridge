/**
 * X-P8-F / P8-08 — isolated WebAssembly runtime for plugins and bots.
 *
 * The plugin loader uses this runtime for WASM manifests only when
 * `BRIDGE_WASM_PLUGINS=true`.
 *
 * What the isolation actually is (and is not):
 *   · The module runs in its own `worker_threads` Worker: a separate V8 isolate with its
 *     own heap (`resourceLimits`), no access to this process's modules, `process`, the
 *     file system or the network. `vm` contexts give none of that.
 *   · A wall-clock deadline terminates the worker: an infinite loop or a stuck host call
 *     cannot hold the server. This is a time limit, not instruction metering.
 *   · Linear memory is provided by the host with a fixed maximum; a module that defines
 *     its own memory is refused, so it cannot choose its own limit.
 *   · The only imports a module may have are `env.memory`, `env.log` and `env.cap_call`.
 *     Anything else is refused before the module is instantiated.
 *   · `cap_call` is the ONLY door to the host. It takes a capability by index; a
 *     capability the plugin was not granted is refused (-1) without running, counted, and
 *     recorded in the audit trail. The number and size of calls are bounded.
 *
 * Not claimed: this is not a hardened sandbox against a V8 or WebAssembly engine bug (a
 * process-level boundary would be needed for hostile code), and CPU use below the
 * deadline is not limited.
 */
import { Worker } from 'worker_threads';

export const WASM_PAGE_BYTES = 65536;

export interface WasmLimits {
  /** Wall-clock budget for the whole run, host calls included. */
  timeoutMs: number;
  /** Linear memory maximum, in 64 KiB pages. */
  maxMemoryPages: number;
  /** V8 old-generation heap cap for the worker. */
  maxHeapMb: number;
  /** Largest module accepted, in bytes. */
  maxModuleBytes: number;
  /** Host calls allowed per run. */
  maxHostCalls: number;
  /** Largest request/response payload for one host call, in bytes. */
  maxPayloadBytes: number;
  /** Total bytes of log output kept. */
  maxLogBytes: number;
}

export const DEFAULT_WASM_LIMITS: WasmLimits = {
  timeoutMs: 1_000, maxMemoryPages: 16, maxHeapMb: 32, maxModuleBytes: 1024 * 1024,
  maxHostCalls: 64, maxPayloadBytes: 16 * 1024, maxLogBytes: 8 * 1024,
};

export type CapabilityHandler = (payload: Uint8Array) => Uint8Array | Promise<Uint8Array>;

export interface WasmRunOptions {
  wasm: Uint8Array;
  /** Exported function to call; arguments and result are plain numbers. */
  entry: string;
  args?: readonly number[];
  /** Every capability that exists, in index order. A module refers to them by index. */
  capabilityNames: readonly string[];
  /** The subset this plugin has been granted. */
  granted: ReadonlySet<string>;
  handlers: Readonly<Record<string, CapabilityHandler>>;
  limits?: Partial<WasmLimits>;
}

export interface CapabilityAudit { capability: string; allowed: boolean; ok: boolean }

export type WasmFailure =
  | 'too_large' | 'bad_module' | 'forbidden_import' | 'own_memory' | 'missing_entry'
  | 'bad_args' | 'trap' | 'timeout' | 'worker_error';

export type WasmResult =
  | { ok: true; value: number | null; logs: string[]; audit: CapabilityAudit[]; elapsedMs: number }
  | { ok: false; reason: WasmFailure; detail: string; logs: string[]; audit: CapabilityAudit[]; elapsedMs: number };

// The worker source. Kept as a string so the runtime has no build-time file dependency.
const WORKER_SOURCE = `
(() => {
const { parentPort, workerData } = require('worker_threads');
const { wasm, entry, args, capNames, limits, control, shared, memoryPlan } = workerData;
const ctrl = new Int32Array(control);
const data = new Uint8Array(shared);
const fail = (reason, detail) => parentPort.postMessage({ type: 'done', ok: false, reason, detail: String(detail) });
let logBytes = 0; let hostCalls = 0;
try {
  if (!(args.every((a) => typeof a === 'number' && Number.isFinite(a)))) { fail('bad_args', 'arguments must be finite numbers'); return; }
  let module;
  try { module = new WebAssembly.Module(wasm); } catch (e) { fail('bad_module', e.message); return; }
  const allowed = new Set(['env.memory', 'env.log', 'env.cap_call']);
  for (const imp of WebAssembly.Module.imports(module)) {
    if (!allowed.has(imp.module + '.' + imp.name)) { fail('forbidden_import', imp.module + '.' + imp.name); return; }
  }
  const exps = WebAssembly.Module.exports(module);
  if (exps.some((e) => e.kind === 'memory')) { fail('own_memory', 'a module must import env.memory, not export its own'); return; }
  if (!exps.some((e) => e.name === entry && e.kind === 'function')) { fail('missing_entry', entry); return; }
  const memory = new WebAssembly.Memory({ initial: memoryPlan.initial, maximum: memoryPlan.maximum });
  const view = () => new Uint8Array(memory.buffer);
  const imports = { env: {
    memory,
    log(ptr, len) {
      const mem = view();
      if (ptr < 0 || len < 0 || ptr + len > mem.length) return;
      const take = Math.max(0, Math.min(len, limits.maxLogBytes - logBytes));
      if (take === 0) return;
      logBytes += take;
      parentPort.postMessage({ type: 'log', text: Buffer.from(mem.slice(ptr, ptr + take)).toString('utf8') });
    },
    cap_call(capIndex, inPtr, inLen, outPtr, outCap) {
      const mem = view();
      if (hostCalls >= limits.maxHostCalls) return -4;
      hostCalls += 1;
      if (inLen < 0 || inLen > limits.maxPayloadBytes || inPtr < 0 || inPtr + inLen > mem.length) return -2;
      if (outCap < 0 || outPtr < 0 || outPtr + outCap > mem.length) return -2;
      const request = mem.slice(inPtr, inPtr + inLen);
      Atomics.store(ctrl, 0, 0);
      parentPort.postMessage({ type: 'cap', index: capIndex, payload: request });
      // Block until the host answers; the host's wall-clock deadline terminates us otherwise.
      Atomics.wait(ctrl, 0, 0);
      const status = Atomics.load(ctrl, 1);
      const length = Atomics.load(ctrl, 2);
      if (status !== 0) return status;
      if (length > outCap) return -3;
      view().set(data.subarray(0, length), outPtr);
      return length;
    },
  } };
  const instance = new WebAssembly.Instance(module, imports);
  const value = instance.exports[entry](...args);
  parentPort.postMessage({ type: 'done', ok: true, value: typeof value === 'number' ? value : null });
} catch (e) {
  fail(e instanceof WebAssembly.RuntimeError ? 'trap' : 'worker_error', e && e.message);
}
})();
`;

/** Declared limits of the imported `env.memory`, in pages. `max` is null when the module sets none. */
export interface MemoryImportLimits { min: number; max: number | null }

function inspectLinearMemory(bytes: Uint8Array): { imported: MemoryImportLimits | null; defined: boolean } | 'invalid' {
  let p = 8;
  const u32 = (): number => {
    let result = 0; let shift = 0;
    for (;;) {
      if (p >= bytes.length || shift > 28) throw new Error('eof');
      const b = bytes[p++];
      if (b === undefined) throw new Error('eof');
      result |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return result >>> 0;
      shift += 7;
    }
  };
  const name = (): string => { const n = u32(); if (p + n > bytes.length) throw new Error('eof'); const t = Buffer.from(bytes.subarray(p, p + n)).toString('utf8'); p += n; return t; };
  const limits = (): MemoryImportLimits => {
    const flag = bytes[p++];
    if (flag !== 0 && flag !== 1) throw new Error('unsupported memory flags');
    const min = u32();
    return { min, max: flag === 1 ? u32() : null };
  };
  try {
    let imported: MemoryImportLimits | null = null;
    let defined = false;
    while (p < bytes.length) {
      const id = bytes[p++];
      const size = u32();
      const end = p + size;
      if (end > bytes.length) return 'invalid';
      if (id === 5) {
        if (size === 0) return 'invalid';
        defined = u32() > 0;
        if (p > end) return 'invalid';
      }
      if (id !== 2) { p = end; continue; }
      const count = u32();
      for (let i = 0; i < count; i += 1) {
        const mod = name(); const field = name(); const kind = bytes[p++];
        if (kind === 0) u32();
        else if (kind === 1) { p += 1; limits(); }
        else if (kind === 2) { const l = limits(); if (mod === 'env' && field === 'memory') imported = l; }
        else if (kind === 3) { p += 2; }
        else return 'invalid';
        if (p > end) return 'invalid';
      }
      if (p !== end) return 'invalid';
    }
    return { imported, defined };
  } catch { return 'invalid'; }
}

/**
 * Reads the import limits the linker needs to create host-capped memory.
 * Returns null when the module imports no `env.memory`.
 */
export function readMemoryImport(bytes: Uint8Array): MemoryImportLimits | null | 'invalid' {
  const memory = inspectLinearMemory(bytes);
  return memory === 'invalid' ? memory : memory.imported;
}

const STATUS_DENIED = -1;
const STATUS_BAD_REQUEST = -2;
const STATUS_FAILED = -5;

export async function runWasmPlugin(options: WasmRunOptions): Promise<WasmResult> {
  const limits: WasmLimits = { ...DEFAULT_WASM_LIMITS, ...options.limits };
  const started = Date.now();
  const logs: string[] = [];
  const audit: CapabilityAudit[] = [];
  const result = (r: { ok: true; value: number | null } | { ok: false; reason: WasmFailure; detail: string }): WasmResult =>
    ({ ...r, logs, audit, elapsedMs: Date.now() - started }) as WasmResult;

  if (options.wasm.byteLength > limits.maxModuleBytes) return result({ ok: false, reason: 'too_large', detail: `${options.wasm.byteLength} bytes` });
  if (!(limits.timeoutMs > 0) || !(limits.maxMemoryPages >= 1)) throw new RangeError('invalid wasm limits');

  // Size the memory from the module's declaration, never above the host cap.
  const memory = inspectLinearMemory(options.wasm);
  if (memory === 'invalid') return result({ ok: false, reason: 'bad_module', detail: 'unreadable or unsupported memory declaration' });
  if (memory.defined) return result({ ok: false, reason: 'own_memory', detail: 'a module must import env.memory' });
  const declared = memory.imported;
  const min = declared?.min ?? 1;
  if (min > limits.maxMemoryPages) return result({ ok: false, reason: 'bad_module', detail: `needs ${min} pages, limit is ${limits.maxMemoryPages}` });
  const maximum = Math.min(limits.maxMemoryPages, declared?.max ?? limits.maxMemoryPages);
  if (maximum < min) return result({ ok: false, reason: 'bad_module', detail: 'declared maximum below minimum' });
  const memoryPlan = { initial: min, maximum };

  const control = new SharedArrayBuffer(16);
  const shared = new SharedArrayBuffer(limits.maxPayloadBytes);
  const ctrl = new Int32Array(control);
  const data = new Uint8Array(shared);

  return new Promise<WasmResult>((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        wasm: options.wasm, entry: options.entry, args: [...(options.args ?? [])],
        capNames: [...options.capabilityNames], limits, control, shared, memoryPlan,
      },
      resourceLimits: { maxOldGenerationSizeMb: limits.maxHeapMb, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
    const finish = (r: WasmResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(
        () => resolve(r),
        (err: unknown) => resolve(result({ ok: false, reason: 'worker_error', detail: String(err) })),
      );
    };
    const timer = setTimeout(() => finish(result({ ok: false, reason: 'timeout', detail: `${limits.timeoutMs} ms` })), limits.timeoutMs);

    const respond = (status: number, bytes?: Uint8Array): void => {
      Atomics.store(ctrl, 1, status);
      Atomics.store(ctrl, 2, bytes?.byteLength ?? 0);
      if (bytes) data.set(bytes, 0);
      Atomics.store(ctrl, 0, 1);
      Atomics.notify(ctrl, 0);
    };

    worker.on('message', (msg: { type: string; [k: string]: unknown }) => {
      if (settled) return;
      if (msg.type === 'log') { logs.push(String(msg.text)); return; }
      if (msg.type === 'cap') {
        const name = options.capabilityNames[Number(msg.index)];
        const payload = msg.payload as Uint8Array;
        if (name === undefined || !options.granted.has(name)) {
          audit.push({ capability: name ?? `#${String(msg.index)}`, allowed: false, ok: false });
          respond(STATUS_DENIED);
          return;
        }
        const handler = options.handlers[name];
        if (!handler || payload.byteLength > limits.maxPayloadBytes) {
          audit.push({ capability: name, allowed: true, ok: false });
          respond(STATUS_BAD_REQUEST);
          return;
        }
        Promise.resolve().then(() => handler(payload)).then((out) => {
          if (settled) return;
          if (out.byteLength > limits.maxPayloadBytes) { audit.push({ capability: name, allowed: true, ok: false }); respond(STATUS_FAILED); return; }
          audit.push({ capability: name, allowed: true, ok: true });
          respond(0, out);
        }, () => { if (!settled) { audit.push({ capability: name, allowed: true, ok: false }); respond(STATUS_FAILED); } });
        return;
      }
      if (msg.type === 'done') {
        finish(msg.ok
          ? result({ ok: true, value: msg.value as number | null })
          : result({ ok: false, reason: msg.reason as WasmFailure, detail: String(msg.detail) }));
      }
    });
    worker.on('error', (err: Error) => finish(result({ ok: false, reason: 'worker_error', detail: err.message })));
    worker.on('exit', (code) => { if (!settled) finish(result({ ok: false, reason: 'worker_error', detail: `worker exited with ${code}` })); });
  });
}
