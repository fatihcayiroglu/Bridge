// X-P8-F: isolated WebAssembly plugin runtime (server/plugins/wasmRuntime.ts).
// Modules are assembled by hand below so the test needs no toolchain and no download.
import { DEFAULT_WASM_LIMITS, readMemoryImport, runWasmPlugin, type CapabilityHandler, type WasmRunOptions } from '../plugins/wasmRuntime';
import { Worker } from 'worker_threads';

// ── a tiny WebAssembly binary assembler ─────────────────────────────────────
const u32 = (n: number): number[] => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const str = (s: string): number[] => { const b = [...Buffer.from(s)]; return [...u32(b.length), ...b]; };
const vec = (items: number[][]): number[] => [...u32(items.length), ...items.flat()];
const section = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];
const I32 = 0x7f;
const fnType = (params: number[], results: number[]): number[] => [0x60, ...u32(params.length), ...params, ...u32(results.length), ...results];
const body = (code: number[]): number[] => { const b = [0, ...code, 0x0b]; return [...u32(b.length), ...b]; };

interface ModuleSpec {
  types: number[][]; imports?: number[][]; funcs: number[]; ownMemory?: boolean;
  exports: Array<{ name: string; kind: 0 | 2; index: number }>; code: number[][]; data?: Array<{ offset: number; bytes: number[] }>;
}
function wasm(spec: ModuleSpec): Uint8Array {
  const parts: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  parts.push(...section(1, vec(spec.types)));
  if (spec.imports?.length) parts.push(...section(2, vec(spec.imports)));
  parts.push(...section(3, vec(spec.funcs.map((t) => [t]))));
  if (spec.ownMemory) parts.push(...section(5, vec([[0x00, 1]])));
  parts.push(...section(7, vec(spec.exports.map((e) => [...str(e.name), e.kind, ...u32(e.index)]))));
  parts.push(...section(10, vec(spec.code)));
  if (spec.data?.length) parts.push(...section(11, vec(spec.data.map((d) => [0x00, 0x41, ...u32(d.offset), 0x0b, ...u32(d.bytes.length), ...d.bytes]))));
  return Uint8Array.from(parts);
}
const importMemory = (min = 1, max = 2): number[] => [...str('env'), ...str('memory'), 0x02, 0x01, min, max];
const importFunc = (name: string, typeIdx: number, mod = 'env'): number[] => [...str(mod), ...str(name), 0x00, typeIdx];

const add = wasm({ types: [fnType([I32, I32], [I32])], funcs: [0], exports: [{ name: 'add', kind: 0, index: 0 }], code: [body([0x20, 0, 0x20, 1, 0x6a])] });
const spin = wasm({ types: [fnType([], [])], funcs: [0], exports: [{ name: 'spin', kind: 0, index: 0 }], code: [body([0x03, 0x40, 0x0c, 0x00, 0x0b])] });
const trap = wasm({ types: [fnType([], [])], funcs: [0], exports: [{ name: 'boom', kind: 0, index: 0 }], code: [body([0x00])] });
// grow(pages): memory.grow(pages) -> previous size, or -1 when the growth is refused.
const grow = wasm({
  types: [fnType([I32], [I32])], imports: [importMemory(1, 4)], funcs: [0],
  exports: [{ name: 'grow', kind: 0, index: 0 }], code: [body([0x20, 0, 0x40, 0x00])],
});
// run(): log(0, 2) with "hi" at offset 0.
const logger = wasm({
  types: [fnType([], []), fnType([I32, I32], [])], imports: [importMemory(1, 4), importFunc('log', 1)], funcs: [0],
  exports: [{ name: 'run', kind: 0, index: 1 }], code: [body([0x41, 0, 0x41, 2, 0x10, 0x00])], data: [{ offset: 0, bytes: [0x68, 0x69] }],
});
// run(cap): returns cap_call(cap, 0, 2, 16, 16) with "hi" at offset 0.
const capper = wasm({
  types: [fnType([I32], [I32]), fnType([I32, I32, I32, I32, I32], [I32])],
  imports: [importMemory(1, 4), importFunc('cap_call', 1)], funcs: [0],
  exports: [{ name: 'run', kind: 0, index: 1 }],
  code: [body([0x20, 0, 0x41, 0, 0x41, 2, 0x41, 16, 0x41, 16, 0x10, 0x00])], data: [{ offset: 0, bytes: [0x68, 0x69] }],
});
// run(n): calls cap_call(0,0,2,16,16) n times (loop) and returns the last result.
const looper = wasm({
  types: [fnType([I32], [I32]), fnType([I32, I32, I32, I32, I32], [I32])],
  imports: [importMemory(1, 4), importFunc('cap_call', 1)], funcs: [0],
  exports: [{ name: 'run', kind: 0, index: 1 }],
  // local 0 = n; loop { r = cap_call(...); n -= 1; br_if n != 0 }; return r  (r kept in a local via second local)
  code: [[...(() => { const b = [1, 1, I32, 0x03, 0x40, 0x41, 0, 0x41, 0, 0x41, 2, 0x41, 16, 0x41, 16, 0x10, 0x00, 0x21, 1, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b, 0x20, 1, 0x0b]; return [...u32(b.length), ...b]; })()]],
  data: [{ offset: 0, bytes: [0x68, 0x69] }],
});
const ownMem = wasm({ types: [fnType([], [])], funcs: [0], ownMemory: true, exports: [{ name: 'm', kind: 2, index: 0 }, { name: 'f', kind: 0, index: 0 }], code: [body([])] });
const privateMem = wasm({ types: [fnType([], [])], funcs: [0], ownMemory: true, exports: [{ name: 'f', kind: 0, index: 0 }], code: [body([])] });
const evilImport = wasm({
  types: [fnType([], []), fnType([I32], [])], imports: [importFunc('read_file', 1, 'fs')], funcs: [0],
  exports: [{ name: 'run', kind: 0, index: 1 }], code: [body([])],
});
const wrongEnvImport = wasm({
  types: [fnType([], []), fnType([I32], [])], imports: [importFunc('fetch', 1)], funcs: [0],
  exports: [{ name: 'run', kind: 0, index: 1 }], code: [body([])],
});

const CAPS = ['read_channel', 'send_message', 'read_files'] as const;
const echo: CapabilityHandler = (p) => Uint8Array.from([...p].map((b) => b + 1));
const base = (over: Partial<WasmRunOptions> & { wasm: Uint8Array; entry: string }): WasmRunOptions => ({
  capabilityNames: CAPS, granted: new Set(['read_channel']), handlers: { read_channel: echo, send_message: echo, read_files: echo }, ...over,
});

jest.setTimeout(30_000);

describe('wasm plugin runtime — execution', () => {
  it('runs an exported function with numeric arguments', async () => {
    const r = await runWasmPlugin(base({ wasm: add, entry: 'add', args: [2, 40] }));
    expect(r).toMatchObject({ ok: true, value: 42 });
  });

  it('a void function returns null', async () => {
    const r = await runWasmPlugin(base({ wasm: logger, entry: 'run' }));
    expect(r).toMatchObject({ ok: true, value: null, logs: ['hi'] });
  });

  it('turns a trap into a refusal, not a crash of the host', async () => {
    const r = await runWasmPlugin(base({ wasm: trap, entry: 'boom' }));
    expect(r).toMatchObject({ ok: false, reason: 'trap' });
  });

  it('refuses bad arguments, a missing entry, an invalid module and an oversized module', async () => {
    expect(await runWasmPlugin(base({ wasm: add, entry: 'add', args: [1, NaN] }))).toMatchObject({ ok: false, reason: 'bad_args' });
    expect(await runWasmPlugin(base({ wasm: add, entry: 'nope' }))).toMatchObject({ ok: false, reason: 'missing_entry' });
    expect(await runWasmPlugin(base({ wasm: Uint8Array.from([1, 2, 3]), entry: 'x' }))).toMatchObject({ ok: false, reason: 'bad_module' });
    expect(await runWasmPlugin(base({ wasm: add, entry: 'add', limits: { maxModuleBytes: 10 } }))).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('rejects an invalid configuration', async () => {
    await expect(runWasmPlugin(base({ wasm: add, entry: 'add', limits: { timeoutMs: 0 } }))).rejects.toThrow(RangeError);
    await expect(runWasmPlugin(base({ wasm: add, entry: 'add', limits: { maxMemoryPages: 0 } }))).rejects.toThrow(RangeError);
    expect(DEFAULT_WASM_LIMITS.timeoutMs).toBeGreaterThan(0);
  });
});

describe('wasm plugin runtime — limits', () => {
  it('terminates an infinite loop at the deadline', async () => {
    const terminate = jest.spyOn(Worker.prototype, 'terminate');
    try {
      const started = Date.now();
      const r = await runWasmPlugin(base({ wasm: spin, entry: 'spin', limits: { timeoutMs: 300 } }));
      expect(r).toMatchObject({ ok: false, reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate.mock.contexts[0]).toMatchObject({ threadId: -1 });
    } finally {
      terminate.mockRestore();
    }
  });

  it('memory cannot grow past the host-set maximum', async () => {
    const options = base({ wasm: grow, entry: 'grow', limits: { maxMemoryPages: 2 } });
    await expect(runWasmPlugin({ ...options, args: [1] })).resolves.toMatchObject({ ok: true, value: 1 });
    await expect(runWasmPlugin({ ...options, args: [2] })).resolves.toMatchObject({ ok: true, value: -1 });
  });

  it('a module that defines its own memory is refused', async () => {
    expect(await runWasmPlugin(base({ wasm: ownMem, entry: 'f' }))).toMatchObject({ ok: false, reason: 'own_memory' });
  });

  it('also refuses private linear memory that the module does not export', async () => {
    expect(await runWasmPlugin(base({ wasm: privateMem, entry: 'f' }))).toMatchObject({ ok: false, reason: 'own_memory' });
  });

  it('only env.memory, env.log and env.cap_call may be imported', async () => {
    expect(await runWasmPlugin(base({ wasm: evilImport, entry: 'run' }))).toMatchObject({ ok: false, reason: 'forbidden_import', detail: 'fs.read_file' });
    expect(await runWasmPlugin(base({ wasm: wrongEnvImport, entry: 'run' }))).toMatchObject({ ok: false, reason: 'forbidden_import', detail: 'env.fetch' });
  });

  it('bounds log output', async () => {
    const r = await runWasmPlugin(base({ wasm: logger, entry: 'run', limits: { maxLogBytes: 1 } }));
    expect(r).toMatchObject({ ok: true, logs: ['h'] });
    const none = await runWasmPlugin(base({ wasm: logger, entry: 'run', limits: { maxLogBytes: 0 } }));
    expect(none).toMatchObject({ ok: true, logs: [] });
  });
});

describe('wasm plugin runtime — capabilities', () => {
  it('a granted capability runs and returns the host answer', async () => {
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0] }));
    expect(r).toMatchObject({ ok: true, value: 2, audit: [{ capability: 'read_channel', allowed: true, ok: true }] });
  });

  it('an ungranted capability is refused without ever running the handler, and is audited', async () => {
    const handler = jest.fn(echo);
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [1], handlers: { send_message: handler } }));
    expect(r).toMatchObject({ ok: true, value: -1, audit: [{ capability: 'send_message', allowed: false, ok: false }] });
    expect(handler).not.toHaveBeenCalled();
  });

  it('an unknown capability index is refused', async () => {
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [99] }));
    expect(r).toMatchObject({ ok: true, value: -1, audit: [{ capability: '#99', allowed: false, ok: false }] });
  });

  it('a granted capability with no handler, or a throwing/oversized handler, reports failure to the plugin', async () => {
    const none = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: {} }));
    expect(none).toMatchObject({ ok: true, value: -2, audit: [{ allowed: true, ok: false }] });
    const throws = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: () => { throw new Error('db down'); } } }));
    expect(throws).toMatchObject({ ok: true, value: -5, audit: [{ allowed: true, ok: false }] });
    const rejects = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: async () => { throw new Error('x'); } } }));
    expect(rejects).toMatchObject({ ok: true, value: -5 });
    const big = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: () => new Uint8Array(100) }, limits: { maxPayloadBytes: 50 } }));
    expect(big).toMatchObject({ ok: true, value: -5 });
  });

  it('a response larger than the plugin buffer is refused rather than truncated', async () => {
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: () => new Uint8Array(40) } }));
    expect(r).toMatchObject({ ok: true, value: -3 });
  });

  it('supports an async handler', async () => {
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: async (p) => { await new Promise((res) => setTimeout(res, 20)); return p; } } }));
    expect(r).toMatchObject({ ok: true, value: 2 });
  });

  it('the number of host calls is bounded', async () => {
    const r = await runWasmPlugin(base({ wasm: looper, entry: 'run', args: [10], limits: { maxHostCalls: 3 } }));
    expect(r).toMatchObject({ ok: true, value: -4 });
    expect(r.audit).toHaveLength(3);
  });

  it('a stuck host call cannot outlive the deadline', async () => {
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], handlers: { read_channel: () => new Promise<Uint8Array>(() => {}) }, limits: { timeoutMs: 300 } }));
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('the plugin sees no host globals (no process, require or fetch is importable)', async () => {
    // The only door is cap_call; an import of anything else was refused above. Granting nothing
    // means even a well-formed call reaches no handler.
    const handler = jest.fn(echo);
    const r = await runWasmPlugin(base({ wasm: capper, entry: 'run', args: [0], granted: new Set(), handlers: { read_channel: handler } }));
    expect(r).toMatchObject({ ok: true, value: -1 });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('wasm plugin runtime — memory import planning', () => {
  const memModule = (min: number, max: number | null) => wasm({
    types: [fnType([], [I32])], imports: [[...str('env'), ...str('memory'), 0x02, max === null ? 0x00 : 0x01, ...u32(min), ...(max === null ? [] : u32(max))]],
    funcs: [0], exports: [{ name: 'grow', kind: 0, index: 0 }], code: [body([0x41, ...u32(100), 0x40, 0x00])],
  });

  it('reads declared limits, with and without a maximum', () => {
    expect(readMemoryImport(memModule(1, 4))).toEqual({ min: 1, max: 4 });
    expect(readMemoryImport(memModule(17, null))).toEqual({ min: 17, max: null });
    expect(readMemoryImport(add)).toBeNull();
  });

  it('skips function, table and global imports on the way, and reads sections after other kinds', () => {
    const mixed = wasm({
      types: [fnType([], [])],
      imports: [
        [...str('a'), ...str('f'), 0x00, 0],                         // function
        [...str('a'), ...str('t'), 0x01, 0x70, 0x00, 1],             // table funcref min 1
        [...str('a'), ...str('g'), 0x03, I32, 0x00],                 // global i32 const
        [...str('env'), ...str('memory'), 0x02, 0x01, 2, 8],         // memory
      ],
      funcs: [0], exports: [{ name: 'f', kind: 0, index: 1 }], code: [body([])],
    });
    expect(readMemoryImport(mixed)).toEqual({ min: 2, max: 8 });
  });

  it('refuses shared or 64-bit memories, unknown import kinds and truncated sections', () => {
    const shared = wasm({ types: [fnType([], [])], imports: [[...str('env'), ...str('memory'), 0x02, 0x03, 1, 2]], funcs: [0], exports: [{ name: 'f', kind: 0, index: 0 }], code: [body([])] });
    expect(readMemoryImport(shared)).toBe('invalid');
    const weird = wasm({ types: [fnType([], [])], imports: [[...str('env'), ...str('x'), 0x09]], funcs: [0], exports: [{ name: 'f', kind: 0, index: 0 }], code: [body([])] });
    expect(readMemoryImport(weird)).toBe('invalid');
    expect(readMemoryImport(add.subarray(0, 14))).toBe('invalid');
    expect(readMemoryImport(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, 0xff, 0xff, 0xff, 0xff, 0x0f]))).toBe('invalid');
    // an unterminated LEB128
    expect(readMemoryImport(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, 0x06, 0x01, 0x80, 0x80, 0x80, 0x80, 0x80]))).toBe('invalid');
  });

  it('runs a module with no declared maximum under the host cap', async () => {
    const r = await runWasmPlugin(base({ wasm: memModule(1, null), entry: 'grow', limits: { maxMemoryPages: 4 } }));
    expect(r).toMatchObject({ ok: true, value: -1 });
  });

  it('refuses a module that needs more memory than the host allows, or declares max below min', async () => {
    expect(await runWasmPlugin(base({ wasm: memModule(20, null), entry: 'grow', limits: { maxMemoryPages: 16 } }))).toMatchObject({ ok: false, reason: 'bad_module' });
    expect(await runWasmPlugin(base({ wasm: memModule(5, 3), entry: 'grow', limits: { maxMemoryPages: 16 } }))).toMatchObject({ ok: false, reason: 'bad_module' });
  });

  it('an unreadable import section is refused before a worker is started', async () => {
    const shared = wasm({ types: [fnType([I32], [])], imports: [[...str('env'), ...str('memory'), 0x02, 0x03, 1, 2]], funcs: [0], exports: [{ name: 'f', kind: 0, index: 0 }], code: [body([])] });
    expect(await runWasmPlugin(base({ wasm: shared, entry: 'f' }))).toMatchObject({ ok: false, reason: 'bad_module' });
  });
});
