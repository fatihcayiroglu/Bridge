// The web client's side of encrypted conversations around the WebAssembly module: the WASI calls it may make,
// keeping an answer's rows before it is given, the worker that runs one request after another, the page's client,
// the IndexedDB rows and the key from a passkey. The module itself is tested where it is built (rust/bridge-e2ee-wasm).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { WasiExit, wasiImports } from '../js/core/e2ee/wasi.ts';
import { E2eeDevice, E2eeError, E2eeModule, MemoryRowStore, type Answer, type Command, type E2eeCore, type RowChange } from '../js/core/e2ee/device.ts';
import { createE2eeWorkerHandler, type Reply } from '../js/core/e2ee/worker-core.ts';
import { E2eeClient, type WorkerLike } from '../js/core/e2ee/e2ee-client.ts';
import { IndexedDbRowStore, rowKey } from '../js/core/e2ee/rows-store.ts';
import { deviceKey, forgetPasskey, keyFrom, rememberedPasskey, saltFor } from '../js/core/e2ee/passkey-key.ts';

const put = (id: string, sealed: string | null = `s-${id}`): RowChange => ({ kind: 'put', table: 'mls', id, sealed });

/** Stands in for the module: answers from a script and remembers what it was asked. */
class FakeCore implements E2eeCore {
  asked: Command[] = [];
  answers: Answer[] = [];
  raw(command: Command): Answer {
    this.asked.push(command);
    if (command.op === 'open') return { ok: true, writes: [put('own')], device: { user: String(command.user), device: 'd1' }, code: '123' };
    if (command.op === 'close') return { ok: true, writes: [] };
    return this.answers.shift() ?? { ok: true, writes: [] };
  }
}

describe('the WASI calls', () => {
  const memory = new WebAssembly.Memory({ initial: 2 });
  const view = () => new DataView(memory.buffer);

  it('fill randomness in chunks, tell the clocks and an empty environment', () => {
    const calls: number[] = [];
    const wasi = wasiImports(() => memory, {
      crypto: { getRandomValues: <T extends ArrayBufferView | null>(b: T) => { calls.push((b as unknown as Uint8Array).length); (b as unknown as Uint8Array).fill(7); return b; } },
      now: () => 1_700_000_000_123, monotonic: () => 1.5,
    });
    expect(wasi.random_get(0, 65536 + 10)).toBe(0);
    expect(calls).toEqual([65536, 10]);
    expect(new Uint8Array(memory.buffer, 65536, 10).every((b) => b === 7)).toBe(true);
    expect(wasi.clock_time_get(0, 0, 100)).toBe(0);
    expect(view().getBigUint64(100, true)).toBe(1_700_000_000_123_000_000n);
    expect(wasi.clock_time_get(1, 0, 100)).toBe(0);
    expect(view().getBigUint64(100, true)).toBe(1_500_000n);
    expect(wasi.clock_time_get(3, 0, 100)).toBe(28);
    view().setUint32(200, 9, true); view().setUint32(204, 9, true);
    expect(wasi.environ_sizes_get(200, 204)).toBe(0);
    expect([view().getUint32(200, true), view().getUint32(204, true)]).toEqual([0, 0]);
    expect(wasi.environ_get(0, 0)).toBe(0);
  });

  it('pass what the module writes to stderr on, refuse other files, and stop on exit', () => {
    const said: string[] = [];
    const wasi = wasiImports(() => memory, { crypto: webcrypto as unknown as Crypto, onError: (text) => said.push(text) });
    new Uint8Array(memory.buffer).set(new TextEncoder().encode('panicked'), 300);
    view().setUint32(400, 300, true); view().setUint32(404, 8, true);
    expect(wasi.fd_write(2, 400, 1, 500)).toBe(0);
    expect(said).toEqual(['panicked']);
    expect(view().getUint32(500, true)).toBe(8);
    expect(wasi.fd_write(3, 400, 1, 500)).toBe(8);
    expect(() => wasi.proc_exit(3)).toThrow(WasiExit);
  });

  it('are not given without secure randomness', () => {
    expect(() => wasiImports(() => memory, { crypto: {} as Crypto })).toThrow('no secure randomness here');
  });
});

describe('the module in WebAssembly', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Exports as the module has them: one buffer for the command, one for the answer. */
  function exportsFor(answer: (command: string) => string, room = true) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const seen: string[] = [];
    let out = 0;
    let len = 0;
    let inLen = 0;
    const exports = {
      memory,
      _initialize: vi.fn(),
      input: (n: number) => { inLen = n; return room ? 16 : 0; },
      call: () => {
        const command = new TextDecoder().decode(new Uint8Array(memory.buffer, 16, inLen));
        seen.push(command);
        const bytes = new TextEncoder().encode(answer(command));
        new Uint8Array(memory.buffer, 4096, bytes.length).set(bytes);
        out = 4096; len = bytes.length;
        return 1;
      },
      output: () => out,
      output_len: () => len,
    };
    return { exports, seen };
  }

  it('writes a command in, reads the answer out, from bytes or from a compiled module', async () => {
    const { exports, seen } = exportsFor((c) => JSON.stringify({ ok: true, writes: [], echo: JSON.parse(c).op }));
    let imports: WebAssembly.Imports | undefined;
    const instantiate = vi.spyOn(WebAssembly, 'instantiate').mockImplementation((async (_s: unknown, i?: WebAssembly.Imports) => {
      imports = i;
      return { instance: { exports }, module: {} };
    }) as never);
    const fromBytes = await E2eeModule.load(new Uint8Array(8), { crypto: webcrypto as unknown as Crypto });
    expect(fromBytes.raw({ op: 'deviceCode' })).toEqual({ ok: true, writes: [], echo: 'deviceCode' });
    expect(seen).toEqual(['{"op":"deviceCode"}']);
    expect(exports._initialize).toHaveBeenCalledTimes(1);
    expect(Object.keys(imports!.wasi_snapshot_preview1!).sort()).toEqual(['clock_time_get', 'environ_get', 'environ_sizes_get', 'fd_write', 'proc_exit', 'random_get']);
    // The memory the WASI calls write to is the module's own.
    const random = (imports!.wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>).random_get!;
    expect(random(100, 4)).toBe(0);

    const compiled = Object.create(WebAssembly.Module.prototype) as WebAssembly.Module;
    instantiate.mockImplementation((async () => ({ exports })) as never);
    const fromModule = await E2eeModule.load(compiled, { crypto: webcrypto as unknown as Crypto });
    expect(fromModule.raw({ op: 'close' }).echo).toBe('close');
  });

  it('answers that a command too large for the module is refused', async () => {
    const { exports } = exportsFor(() => '{}', false);
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((async () => ({ instance: { exports }, module: {} })) as never);
    const core = await E2eeModule.load(new Uint8Array(8), { crypto: webcrypto as unknown as Crypto });
    expect(core.raw({ op: 'x' })).toEqual({ ok: false, error: { kind: 'input', why: 'too large' }, writes: [] });
  });

  it('refuses a WASI call before the module is there', async () => {
    let imports: WebAssembly.Imports | undefined;
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((async (_s: unknown, i?: WebAssembly.Imports) => { imports = i; throw new Error('not a module'); }) as never);
    await expect(E2eeModule.load(new Uint8Array(8), { crypto: webcrypto as unknown as Crypto })).rejects.toThrow('not a module');
    const random = (imports!.wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>).random_get!;
    expect(() => random(0, 1)).toThrow('the module is not there yet');
  });

  it('takes the page’s own randomness and clocks when none are given', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const wasi = wasiImports(() => memory);
    expect(wasi.random_get(0, 8)).toBe(0);
    expect(wasi.clock_time_get(0, 0, 8)).toBe(0);
    expect(new DataView(memory.buffer).getBigUint64(8, true)).toBeGreaterThan(1_700_000_000_000_000_000n);
    expect(wasi.clock_time_get(1, 0, 8)).toBe(0);
    view(memory).setUint32(32, 0, true); view(memory).setUint32(36, 0, true);
    expect(wasi.fd_write(1, 32, 1, 40)).toBe(0);
  });
});

function view(memory: WebAssembly.Memory) { return new DataView(memory.buffer); }

describe('a device in a page', () => {
  it('keeps the rows of an answer before it gives the answer back', async () => {
    const core = new FakeCore();
    const store = new MemoryRowStore();
    const device = new E2eeDevice(core, store, 'ada', 'k');
    await device.open();
    expect(device.device).toEqual({ user: 'ada', device: 'd1' });
    expect(core.asked[0]).toEqual({ op: 'open', user: 'ada', key: 'k', rows: [] });
    core.answers.push({ ok: true, writes: [put('a'), put('b')], id: 'm1' });
    const keep = vi.spyOn(store, 'keep');
    const answer = await device.ask({ op: 'send', conversation: 'dm-1' });
    expect(keep).toHaveBeenCalledWith('ada', [put('a'), put('b')]);
    expect(answer.id).toBe('m1');
    expect(store.rows.get('ada')).toHaveLength(3);
  });

  it('opens again from what was kept when keeping fails, and does not give the answer', async () => {
    const core = new FakeCore();
    const store = new MemoryRowStore();
    const device = new E2eeDevice(core, store, 'ada', 'k');
    await device.open();
    core.answers.push({ ok: true, writes: [put('lost')] });
    store.failNext = true;
    await expect(device.ask({ op: 'receive' })).rejects.toThrow('the store refused');
    expect(core.asked.map((c) => c.op)).toEqual(['open', 'receive', 'close', 'open']);
    expect((core.asked[3] as { rows: RowChange[] }).rows).toEqual([put('own')]);
    expect(device.device).toEqual({ user: 'ada', device: 'd1' });
  });

  it('throws a refusal with its kind after keeping what it wrote on the way', async () => {
    const core = new FakeCore();
    const store = new MemoryRowStore();
    const device = new E2eeDevice(core, store, 'ada', 'k');
    await device.open();
    core.answers.push({ ok: false, writes: [put('stop')], error: { kind: 'refused', why: 'a message is missing before this one' } });
    const refusal = await device.ask({ op: 'receive' }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(E2eeError);
    expect((refusal as E2eeError).kind).toBe('refused');
    expect(store.rows.get('ada')?.at(-1)).toEqual(put('stop'));
    await expect(device.ask({ op: 'open' })).rejects.toThrow('open with open()');
    core.answers.push({ ok: false, writes: [] });
    await expect(device.ask({ op: 'receive' })).rejects.toMatchObject({ kind: 'unknown', why: 'refused' });
  });

  it('opens nothing with the wrong key', async () => {
    const core: E2eeCore = { raw: () => ({ ok: false, writes: [], error: { kind: 'store', why: 'aead' } }) };
    const device = new E2eeDevice(core, new MemoryRowStore(), 'ada', 'wrong');
    await expect(device.open()).rejects.toMatchObject({ kind: 'store' });
    expect(device.device).toBeNull();
  });
});

describe('the worker', () => {
  it('opens once, answers in order and closes', async () => {
    const core = new FakeCore();
    const replies: Reply[] = [];
    let loads = 0;
    const handle = createE2eeWorkerHandler({ loadCore: async () => { loads += 1; return core; }, store: new MemoryRowStore() }, (r) => replies.push(r));
    const before = handle({ id: 1, type: 'ask', command: { op: 'outgoing' } });
    const opened = handle({ id: 2, type: 'open', user: 'ada', key: 'k' });
    core.answers.push({ ok: true, writes: [put('x')], outgoing: [] });
    const asked = handle({ id: 3, type: 'ask', command: { op: 'outgoing', conversation: 'dm-1' } });
    await Promise.all([before, opened, asked]);
    expect(replies).toEqual([
      { id: 1, ok: false, error: { kind: 'unavailable', why: 'no device is open' } },
      { id: 2, ok: true, answer: { device: { user: 'ada', device: 'd1' }, code: '123' } },
      { id: 3, ok: true, answer: { outgoing: [] } },
    ]);
    await handle({ id: 4, type: 'open', user: 'ada', key: 'k' });
    expect(loads).toBe(1);
    await handle({ id: 5, type: 'close' });
    await handle({ id: 6, type: 'ask', command: { op: 'outgoing' } });
    expect(replies.at(-1)).toMatchObject({ id: 6, ok: false, error: { kind: 'unavailable' } });
    await handle({ id: 7, type: 'fly' } as never);
    expect(replies.at(-1)).toEqual({ id: 7, ok: false, error: { kind: 'input', why: 'not a request' } });
  });

  it('says only that the browser refused when something underneath broke, and loads the module again next time', async () => {
    const replies: Reply[] = [];
    let fail = true;
    const handle = createE2eeWorkerHandler({
      loadCore: async () => { if (fail) throw new Error('/secret/path not found'); return new FakeCore(); },
      store: new MemoryRowStore(),
    }, (r) => replies.push(r));
    await handle({ id: 1, type: 'open', user: 'ada', key: 'k' });
    expect(replies[0]).toEqual({ id: 1, ok: false, error: { kind: 'host', why: 'the browser refused' } });
    fail = false;
    await handle({ id: 2, type: 'open', user: 'ada', key: 'k' });
    expect(replies[1]).toMatchObject({ id: 2, ok: true });
  });
});

describe('the page’s client', () => {
  class FakeWorker implements WorkerLike {
    sent: Array<Record<string, unknown>> = [];
    onmessage: WorkerLike['onmessage'] = null;
    onerror: WorkerLike['onerror'] = null;
    terminated = false;
    postMessage(message: never) { this.sent.push(message); }
    terminate() { this.terminated = true; }
    answer(reply: Reply) { this.onmessage?.({ data: reply } as MessageEvent<Reply>); }
  }

  it('matches replies to requests and turns refusals into errors', async () => {
    const worker = new FakeWorker();
    const client = new E2eeClient(worker);
    const opened = client.open('ada', 'k');
    const asked = client.ask({ op: 'outgoing', conversation: 'dm-1' });
    expect(worker.sent).toEqual([{ type: 'open', user: 'ada', key: 'k', id: 1 }, { type: 'ask', command: { op: 'outgoing', conversation: 'dm-1' }, id: 2 }]);
    worker.answer({ id: 2, ok: false, error: { kind: 'refused', why: 'no' } });
    worker.answer({ id: 1, ok: true, answer: { code: '1' } });
    worker.answer({ id: 99, ok: true, answer: {} });
    await expect(opened).resolves.toEqual({ code: '1' });
    await expect(asked).rejects.toMatchObject({ kind: 'refused', why: 'no' });
    const closed = client.close();
    worker.answer({ id: 3, ok: true, answer: {} });
    await expect(closed).resolves.toEqual({});
  });

  it('fails what waits when the worker stops or is closed', async () => {
    const worker = new FakeWorker();
    const client = new E2eeClient(worker);
    const first = client.ask({ op: 'x' });
    worker.onerror?.({} as ErrorEvent);
    await expect(first).rejects.toMatchObject({ kind: 'host', why: 'the worker stopped' });
    const second = client.ask({ op: 'x' });
    client.terminate();
    await expect(second).rejects.toMatchObject({ why: 'the worker was closed' });
    expect(worker.terminated).toBe(true);
  });
});

/** Enough of IndexedDB for one object store keyed by a string, with transactions that can fail. */
function fakeIndexedDb() {
  const rows = new Map<string, unknown>();
  let failNext = false;
  let opens = 0;
  const range = { bound: (lower: string, upper: string) => ({ lower, upper, includes: (k: string) => k >= lower && k <= upper }) };
  type Range = ReturnType<typeof range.bound>;
  const request = <T>(run: () => T) => {
    const r: { result?: T; error?: Error; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => { r.result = run(); r.onsuccess?.(); });
    return r;
  };
  let closed = 0;
  const db = {
    close() { closed += 1; },
    objectStoreNames: { contains: () => true },
    transaction(_name: string, mode: string) {
      const staged: Array<() => void> = [];
      const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error: Error | null; objectStore: () => unknown } = {
        error: null,
        objectStore: () => ({
          put: (value: { key: string }) => { staged.push(() => rows.set(value.key, structuredClone(value))); },
          delete: (key: string | Range) => {
            staged.push(() => {
              if (typeof key === 'string') rows.delete(key);
              else for (const k of [...rows.keys()]) if (key.includes(k)) rows.delete(k);
            });
          },
          getAll: (r: Range) => request(() => [...rows.entries()].filter(([k]) => r.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v)),
        }),
      };
      queueMicrotask(() => queueMicrotask(() => {
        if (mode !== 'readwrite') return;
        if (failNext) { failNext = false; tx.error = new Error('QuotaExceededError'); tx.onerror?.(); return; }
        for (const step of staged) step();
        tx.oncomplete?.();
      }));
      return tx;
    },
  };
  const factory = {
    open() {
      opens += 1;
      const r: { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void; onerror?: () => void; onblocked?: () => void } = {};
      queueMicrotask(() => { r.result = db; r.onupgradeneeded?.(); r.onsuccess?.(); });
      return r;
    },
  };
  return { factory: factory as unknown as IDBFactory, range: range as unknown as typeof IDBKeyRange, rows, fail: () => { failNext = true; }, opens: () => opens, closed: () => closed };
}

describe('the rows in IndexedDB', () => {
  it('keep one row per name, take rows away, and give each account only its own', async () => {
    const idb = fakeIndexedDb();
    const store = new IndexedDbRowStore(idb.factory, idb.range);
    const entry: RowChange = { kind: 'entry', of: 'c1', position: 3, sealed: 'e3' };
    await store.keep('ada', [put('a', 'one'), put('b'), entry]);
    await store.keep('ada', [put('a', 'two'), put('b', null)]);
    await store.keep('adam', [put('a', 'other')]);
    await store.keep('ada', []);
    // The order is the database's; a device takes its rows in any order.
    expect(await store.load('ada')).toEqual(expect.arrayContaining([put('a', 'two'), entry]));
    expect(await store.load('ada')).toHaveLength(2);
    expect(await store.load('adam')).toEqual([put('a', 'other')]);
    expect(rowKey('ada', entry)).toBe('ada\u0000entry:c1:3');
    await store.forget('ada');
    expect(await store.load('ada')).toEqual([]);
    expect(await store.load('adam')).toHaveLength(1);
    expect(idb.opens()).toBe(1);
    // Closed, it lets go of the database and opens it again when asked.
    store.close();
    await vi.waitFor(() => expect(idb.closed()).toBe(1));
    store.close();
    expect(await store.load('adam')).toHaveLength(1);
    expect(idb.opens()).toBe(2);
  });

  it('keep nothing of a transaction that failed', async () => {
    const idb = fakeIndexedDb();
    const store = new IndexedDbRowStore(idb.factory, idb.range);
    await store.keep('ada', [put('a', 'one')]);
    idb.fail();
    await expect(store.keep('ada', [put('a', 'two'), put('c')])).rejects.toThrow('QuotaExceededError');
    expect(await store.load('ada')).toEqual([put('a', 'one')]);
  });

  it('says when IndexedDB does not open, and tries again the next time', async () => {
    let mode: 'error' | 'blocked' | 'ok' = 'error';
    const idb = fakeIndexedDb();
    const factory = {
      open() {
        const r: Record<string, unknown> & { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void; onupgradeneeded?: () => void } = { error: null };
        queueMicrotask(() => {
          if (mode === 'error') r.onerror?.();
          else if (mode === 'blocked') r.onblocked?.();
          else (idb.factory.open('x') as unknown as { onsuccess?: () => void; result?: unknown }).onsuccess = () => undefined;
        });
        return r;
      },
    } as unknown as IDBFactory;
    const store = new IndexedDbRowStore(factory, idb.range);
    await expect(store.load('ada')).rejects.toThrow('IndexedDB did not open');
    mode = 'blocked';
    await expect(store.keep('ada', [put('a')])).rejects.toThrow('IndexedDB is held by another tab');
  });

  it('says when reading or forgetting fails', async () => {
    const idb = fakeIndexedDb();
    const store = new IndexedDbRowStore(idb.factory, idb.range);
    const db = await (store as unknown as { open(): Promise<{ transaction: (n: string, m: string) => { objectStore: () => Record<string, unknown> } }> }).open();
    const original = db.transaction.bind(db);
    db.transaction = (n: string, m: string) => {
      const tx = original(n, m) as { objectStore: () => Record<string, unknown>; oncomplete?: () => void; onerror?: () => void };
      const objects = tx.objectStore();
      tx.objectStore = () => ({ ...objects, getAll: () => { const r: { onerror?: () => void; error: null } = { error: null }; queueMicrotask(() => r.onerror?.()); return r; } });
      if (m === 'readwrite') queueMicrotask(() => { tx.oncomplete = undefined; tx.onerror?.(); });
      return tx as never;
    };
    await expect(store.load('ada')).rejects.toThrow('IndexedDB refused');
    await expect(store.forget('ada')).rejects.toThrow('IndexedDB did not forget the rows');
  });

  it('says when a transaction was given up', async () => {
    const idb = fakeIndexedDb();
    const store = new IndexedDbRowStore(idb.factory, idb.range);
    await store.load('ada');
    const db = await (store as unknown as { open(): Promise<{ transaction: (n: string, m: string) => Record<string, unknown> }> }).open();
    const original = db.transaction.bind(db);
    db.transaction = (n: string, m: string) => {
      const tx = original(n, m) as { onabort?: () => void; oncomplete?: () => void };
      queueMicrotask(() => { tx.oncomplete = undefined; tx.onabort?.(); });
      return tx as never;
    };
    await expect(store.keep('ada', [put('a')])).rejects.toThrow('IndexedDB gave the rows up');
  });

  it('is not made without IndexedDB', () => {
    expect(() => new IndexedDbRowStore(undefined as never, undefined as never)).toThrow('IndexedDB is unavailable');
  });
});

describe('the key from a passkey', () => {
  const subtle = webcrypto.subtle as unknown as SubtleCrypto;
  afterEach(() => vi.unstubAllGlobals());

  function storage() {
    const kept = new Map<string, string>();
    return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); }, kept };
  }

  function passkey(prf: Uint8Array | null, rawId = new Uint8Array([1, 2, 250])) {
    const asked: CredentialRequestOptions[] = [];
    return {
      asked,
      credentials: {
        get: async (options: CredentialRequestOptions) => {
          asked.push(options);
          return { rawId: rawId.buffer, getClientExtensionResults: () => (prf ? { prf: { results: { first: prf } } } : {}) } as unknown as Credential;
        },
      },
    };
  }

  it('is the same for the same passkey and account, and another for another account', async () => {
    vi.stubGlobal('PublicKeyCredential', class {});
    const out = new Uint8Array(32).fill(5);
    const store = storage();
    const pk = passkey(out);
    const first = await deviceKey('ada', { credentials: pk.credentials, subtle, storage: store, random: (b) => b.fill(1) });
    const again = await deviceKey('ada', { credentials: pk.credentials, subtle, storage: store, random: (b) => b.fill(2) });
    expect(first.ok && again.ok && first.key === again.key).toBe(true);
    if (!first.ok) throw new Error('no key');
    expect(Buffer.from(first.key, 'base64')).toHaveLength(32);
    expect(first.key).toBe(await keyFrom(out, 'ada', subtle));
    expect(first.key).not.toBe(await keyFrom(out, 'bora', subtle));
    // The first time any passkey may answer; then the one that did is asked for.
    expect(pk.asked[0]!.publicKey!.allowCredentials).toEqual([]);
    expect(pk.asked[1]!.publicKey!.allowCredentials).toEqual([{ type: 'public-key', id: Uint8Array.from([1, 2, 250]) }]);
    expect(pk.asked[0]!.publicKey!.userVerification).toBe('required');
    const salt = (pk.asked[0]!.publicKey!.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first;
    expect(Buffer.from(salt)).toEqual(Buffer.from(await saltFor('ada', subtle)));
    expect(rememberedPasskey('ada', { storage: store })).toBe('AQL6');
    forgetPasskey('ada', { storage: store });
    expect(rememberedPasskey('ada', { storage: store })).toBeNull();
  });

  it('is not there without PRF, without passkeys, or when the person says no', async () => {
    vi.stubGlobal('PublicKeyCredential', class {});
    expect(await deviceKey('ada', { credentials: passkey(null).credentials, subtle, storage: storage() })).toEqual({ ok: false, reason: 'no-prf' });
    const refused = (name: string) => ({ get: async () => { throw Object.assign(new Error('x'), { name }); } });
    expect(await deviceKey('ada', { credentials: refused('NotAllowedError'), subtle, storage: null })).toEqual({ ok: false, reason: 'cancelled' });
    expect(await deviceKey('ada', { credentials: refused('SecurityError'), subtle, storage: null })).toEqual({ ok: false, reason: 'failed' });
    expect(await deviceKey('ada', { credentials: { get: async () => null }, subtle, storage: null })).toEqual({ ok: false, reason: 'cancelled' });
    expect(await deviceKey('ada', { credentials: null, subtle })).toEqual({ ok: false, reason: 'unsupported' });
    vi.stubGlobal('PublicKeyCredential', undefined);
    expect(await deviceKey('ada', { credentials: passkey(new Uint8Array(32)).credentials, subtle })).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('ignores a remembered passkey that is not one and asks the relying party it is given', async () => {
    vi.stubGlobal('PublicKeyCredential', class {});
    const store = storage();
    store.setItem('bridge-e2ee-passkey:ada', 'not/an id');
    const pk = passkey(new Uint8Array(32).fill(9));
    const result = await deviceKey('ada', { credentials: pk.credentials, subtle, storage: store, rpId: 'bridge.example' });
    expect(result.ok).toBe(true);
    expect(pk.asked[0]!.publicKey!.allowCredentials).toEqual([]);
    expect(pk.asked[0]!.publicKey!.rpId).toBe('bridge.example');
  });
});
