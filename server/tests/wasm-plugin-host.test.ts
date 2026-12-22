// X-P8-F: WebAssembly plugins inside the plugin architecture (plugins/wasmPluginHost.ts).
// Real modules (hand-assembled) run in the real isolated runtime; only the hook bus is a test double.
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_CONSECUTIVE_FAILURES, MAX_PENDING_EVENTS, WASM_CAPABILITIES, isWasmManifest, loadWasmPlugin, readWasmManifest,
  wasmPluginsEnabled, type HookBus, type LoadedWasmPlugin,
} from '../plugins/wasmPluginHost';
import type { WasmResult } from '../plugins/wasmRuntime';

// ── tiny WebAssembly assembler (same encoding as tests/wasm-runtime.test.ts) ──
const u32 = (n: number): number[] => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const str = (s: string): number[] => { const b = [...Buffer.from(s)]; return [...u32(b.length), ...b]; };
const vec = (items: number[][]): number[] => [...u32(items.length), ...items.flat()];
const section = (id: number, b: number[]): number[] => [id, ...u32(b.length), ...b];
const I32 = 0x7f;
const fnType = (p: number[], r: number[]): number[] => [0x60, ...u32(p.length), ...p, ...u32(r.length), ...r];
const fnBody = (locals: number[][], code: number[]): number[] => { const b = [...vec(locals), ...code, 0x0b]; return [...u32(b.length), ...b]; };
function module(code: number[], locals: number[][] = []): Uint8Array {
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([fnType([I32], [I32]), fnType([I32, I32, I32, I32, I32], [I32])])),
    ...section(2, vec([[...str('env'), ...str('memory'), 0x02, 0x01, 1, 4], [...str('env'), ...str('cap_call'), 0x00, 1]])),
    ...section(3, vec([[0]])),
    ...section(7, vec([[...str('on_event'), 0x00, 1]])),
    ...section(10, vec([fnBody(locals, code)])),
  ]);
}
// on_event: len = cap_call(0,0,0,64,1024); if (len < 0) return len; return cap_call(1, 64, len, 2048, 64)
const ECHO = module([
  0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0xc0, 0x00, 0x41, 0x80, 0x08, 0x10, 0x00, 0x22, 1,
  0x41, 0, 0x48, 0x04, 0x40, 0x20, 1, 0x0f, 0x0b,
  0x41, 1, 0x41, 0xc0, 0x00, 0x20, 1, 0x41, 0x80, 0x10, 0x41, 0xc0, 0x00, 0x10, 0x00,
], [[1, I32]]);
const TRAP = module([0x00]);
const SPIN = module([0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0]);

jest.setTimeout(30_000);

function bus() {
  const handlers = new Map<string, Set<(p: unknown) => unknown>>();
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const b: HookBus & { fire(e: string, p: unknown): void; count(e: string): number } = {
    on: (e, h) => { if (!handlers.has(e)) handlers.set(e, new Set()); handlers.get(e)!.add(h); },
    off: (e, h) => { handlers.get(e)?.delete(h); },
    emit: async (e, p) => { emitted.push({ event: e, payload: p }); },
    fire: (e, p) => { for (const h of handlers.get(e) ?? []) void h(p); },
    count: (e) => handlers.get(e)?.size ?? 0,
  };
  return { b, emitted };
}
const logger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-plugin-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const put = (bytes: Uint8Array, name = 'plugin.wasm') => fs.writeFileSync(path.join(dir, name), bytes);
const meta = (over: Record<string, unknown> = {}) => ({ id: 'echo-bot', runtime: 'wasm', wasm: 'plugin.wasm', hooks: ['message:created'], permissions: ['messages:read', 'messages:send'], ...over });

describe('flag and manifest detection', () => {
  it('is off unless BRIDGE_WASM_PLUGINS=true', () => {
    expect(wasmPluginsEnabled({})).toBe(false);
    expect(wasmPluginsEnabled({ BRIDGE_WASM_PLUGINS: '1' })).toBe(false);
    expect(wasmPluginsEnabled({ BRIDGE_WASM_PLUGINS: ' TRUE ' })).toBe(true);
    expect(isWasmManifest({ runtime: 'wasm' })).toBe(true);
    expect(isWasmManifest({ runtime: 'js' })).toBe(false);
    expect(isWasmManifest(null)).toBe(false);
    expect(WASM_CAPABILITIES[0]).toBe('event:payload');
  });
});

describe('readWasmManifest', () => {
  it('accepts a well-formed manifest and reads the module', () => {
    put(ECHO);
    const r = readWasmManifest(dir, meta());
    expect(r.ok && r.manifest).toEqual({ id: 'echo-bot', runtime: 'wasm', wasm: 'plugin.wasm', hooks: ['message:created'], permissions: ['messages:read', 'messages:send'] });
  });

  it.each([
    [{ id: 'Bad Id' }, 'bad id'], [{ wasm: '../escape.wasm' }, 'wasm must'], [{ wasm: 'x.js' }, 'wasm must'], [{ wasm: 5 }, 'wasm must'],
    [{ hooks: [] }, 'hooks'], [{ hooks: ['a', 5] }, 'hooks'], [{ hooks: 'message:created' }, 'hooks'],
    [{ hooks: Array.from({ length: 17 }, (_, i) => `e${i}`) }, 'hooks'], [{ wasm: 'missing.wasm' }, 'missing'],
  ])('refuses %j', (over, reason) => {
    put(ECHO);
    const r = readWasmManifest(dir, meta(over));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain(reason);
  });

  it('refuses an empty or oversized module and tolerates a missing permissions list', () => {
    put(new Uint8Array(0));
    expect(readWasmManifest(dir, meta())).toMatchObject({ ok: false, reason: expect.stringContaining('too large') });
    put(ECHO);
    expect(readWasmManifest(dir, meta(), 10)).toMatchObject({ ok: false });
    const r = readWasmManifest(dir, meta({ permissions: undefined }));
    expect(r.ok && r.manifest.permissions).toEqual([]);
  });
});

describe('loadWasmPlugin — real module in the isolated runtime', () => {
  let loaded: LoadedWasmPlugin | null = null;
  afterEach(() => { loaded?.unload(); loaded = null; });

  it('receives a subscribed event and acts only through the signed action envelope', async () => {
    put(ECHO);
    const { b, emitted } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: log });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    expect(r.events).toEqual(['message:created']);
    b.fire('message:created', { channelId: 'c1', content: 'hi' });
    await r.idle();
    expect(log.warn.mock.calls).toEqual([]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe('plugin:sendMessage');
    expect(emitted[0].payload).toEqual({ __bridgePluginAction: true, pluginId: 'echo-bot', permissions: ['messages:read', 'messages:send'], payload: { channelId: 'c1', content: 'hi' } });
  });

  it('without messages:send the action capability is refused inside the runtime and nothing is emitted', async () => {
    put(ECHO);
    const { b, emitted } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta({ permissions: ['messages:read'] }), hooks: b, logger: log });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    b.fire('message:created', { content: 'x' });
    await r.idle();
    expect(emitted).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ capability: 'plugin:sendMessage', event: 'plugins.wasm.capability_denied' }), expect.any(String));
  });

  it('a hook without its read permission is not subscribed at all', () => {
    put(ECHO);
    const { b } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta({ permissions: ['messages:send'], hooks: ['message:created', 'no:such:event'] }), hooks: b, logger: log });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    expect(r.events).toEqual([]);
    expect(b.count('message:created')).toBe(0);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('a module that keeps failing is switched off after the limit', async () => {
    put(TRAP);
    const { b } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: log });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES + 2; i += 1) b.fire('message:created', { i });
    await r.idle();
    expect(r.isDisabled()).toBe(true);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'plugins.wasm.disabled' }), expect.any(String));
    const runs = log.warn.mock.calls.filter(([o]) => (o as { event?: string }).event === 'plugins.wasm.run_failed').length;
    expect(runs).toBe(MAX_CONSECUTIVE_FAILURES);
    b.fire('message:created', {});                 // ignored once disabled
    await r.idle();
  });

  it('a module stuck in a loop is killed at the deadline and counted as a failure', async () => {
    put(SPIN);
    const { b } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: log, limits: { timeoutMs: 200 } });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    b.fire('message:created', {});
    await r.idle();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'timeout' }), expect.any(String));
  });

  it('a success resets the failure count', async () => {
    const results: WasmResult[] = [
      { ok: false, reason: 'trap', detail: 'x', logs: [], audit: [], elapsedMs: 1 },
      { ok: true, value: 0, logs: [], audit: [], elapsedMs: 1 },
    ];
    put(ECHO);
    const { b } = bus();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: logger(), run: async () => results.shift() ?? results[0] ?? { ok: true, value: 0, logs: [], audit: [], elapsedMs: 1 } });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    for (let i = 0; i < 2; i += 1) b.fire('message:created', {});
    await r.idle();
    expect(r.isDisabled()).toBe(false);
  });

  it('applies backpressure: events beyond the bound are dropped, never queued without limit', async () => {
    put(ECHO);
    const { b } = bus();
    const log = logger();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: log, run: async () => { await gate; return { ok: true, value: 0, logs: [], audit: [], elapsedMs: 1 }; } });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    for (let i = 0; i < MAX_PENDING_EVENTS + 5; i += 1) b.fire('message:created', {});
    const drops = log.warn.mock.calls.filter(([o]) => (o as { event?: string }).event === 'plugins.wasm.backpressure_drop').length;
    expect(drops).toBe(5);
    release();
    await r.idle();
  });

  it('an unserialisable payload or a host error is logged, not thrown into the emitter', async () => {
    put(ECHO);
    const { b } = bus();
    const log = logger();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: log, run: async () => { throw new Error('host exploded'); } });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    b.fire('message:created', cyclic);
    b.fire('message:created', { ok: 1 });
    await r.idle();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'plugins.wasm.payload_unserialisable' }), expect.any(String));
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'plugins.wasm.host_error' }), expect.any(String));
  });

  it('an action request that is not JSON is answered with an error and emits nothing', async () => {
    put(ECHO);
    const { b, emitted } = bus();
    const r = loadWasmPlugin({
      pluginDir: dir, meta: meta(), hooks: b, logger: logger(),
      run: async (o) => { const out = await o.handlers['plugin:sendMessage'](new TextEncoder().encode('{not json')); expect(new TextDecoder().decode(out)).toContain('bad json'); return { ok: true, value: 0, logs: [], audit: [], elapsedMs: 1 }; },
    });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    b.fire('message:created', {});
    await r.idle();
    expect(emitted).toEqual([]);
  });

  it('unload removes every subscription', () => {
    put(ECHO);
    const { b } = bus();
    const r = loadWasmPlugin({ pluginDir: dir, meta: meta(), hooks: b, logger: logger() });
    if ('error' in r) throw new Error(r.error);
    expect(b.count('message:created')).toBe(1);
    r.unload();
    expect(b.count('message:created')).toBe(0);
    expect(r.isDisabled()).toBe(true);
  });

  it('unload revokes action dispatch from a worker that was already running', async () => {
    put(ECHO);
    const { b, emitted } = bus();
    let start!: () => void;
    let resume!: () => void;
    const running = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const r = loadWasmPlugin({
      pluginDir: dir, meta: meta(), hooks: b, logger: logger(),
      run: async options => {
        start();
        await gate;
        const action = options.handlers['plugin:sendMessage']!;
        await action(new TextEncoder().encode('{"channelId":"test"}'));
        return { ok: true, value: 0, logs: [], audit: [], elapsedMs: 1 };
      },
    });
    if ('error' in r) throw new Error(r.error);
    loaded = r;
    b.fire('message:created', {});
    await running;
    r.unload();
    resume();
    await r.idle();
    expect(emitted).toEqual([]);
  });

  it('a bad manifest is returned as an error', () => {
    const { b } = bus();
    expect(loadWasmPlugin({ pluginDir: dir, meta: meta({ wasm: 'nope.wasm' }), hooks: b, logger: logger() })).toEqual({ error: 'wasm file missing' });
  });
});
