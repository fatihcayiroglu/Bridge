// P8-07 — WhisperTinyEngine: opt-in download (verified, cancellable, no partial leftovers) and the worker protocol.
import { describe, it, expect, vi } from 'vitest';
import { WhisperTinyEngine, parseManifest, readBody, CACHE_PREFIX, type WhisperEngineDeps, type WorkerLike } from '../js/core/voice/transcription/whisper-engine.ts';
import { TranscriptionError } from '../js/core/voice/transcription/local-transcription.ts';

const BASE = 'https://bridge.test/api/v1/transcription-assets/';
const hex = (n: number) => n.toString(16).padStart(64, '0');
const BYTES: Record<string, string> = { 'models/whisper-tiny/config.json': '{}', 'ort/ort-wasm-simd-threaded.wasm': 'wasm' };
const FILES = [
  { path: 'models/whisper-tiny/config.json', size: 2, sha256: hex(1) },
  { path: 'ort/ort-wasm-simd-threaded.wasm', size: 4, sha256: hex(2) },
];
const manifestBody = (extra: Record<string, unknown> = {}) => ({ available: true, model: 'onnx-community/whisper-tiny', revision: 'rev1', totalBytes: 6, files: FILES, ...extra });

class FakeCache {
  rows = new Map<string, Response>();
  async match(url: string) { const r = this.rows.get(url); return r ? r.clone() : undefined; }
  async put(url: string, res: Response) { this.rows.set(url, res); }
  async keys() { return [...this.rows.keys()].map((url) => ({ url })); }
  async delete(url: string) { return this.rows.delete(url); }
}
class FakeCaches {
  store = new Map<string, FakeCache>();
  async open(name: string) { if (!this.store.has(name)) this.store.set(name, new FakeCache()); return this.store.get(name)!; }
  async keys() { return [...this.store.keys()]; }
  async delete(name: string) { return this.store.delete(name); }
  async has(name: string) { return this.store.has(name); }
  async match() { return undefined; }
}

class FakeWorker implements WorkerLike {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  posted: Array<{ message: any; transfer?: Transferable[] }> = [];
  terminated = false;
  postMessage(message: unknown, transfer?: Transferable[]) { this.posted.push({ message, transfer }); }
  terminate() { this.terminated = true; }
  reply(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
}

function setup(over: Partial<WhisperEngineDeps> & { manifest?: unknown; manifestStatus?: number; bodies?: Record<string, string | Response> } = {}) {
  const caches = new FakeCaches();
  const workers: FakeWorker[] = [];
  const fetched: string[] = [];
  const deps: WhisperEngineDeps = {
    assetBase: () => BASE,
    caches: caches as unknown as CacheStorage,
    supported: () => true,
    digest: async (buf) => {
      const text = new TextDecoder().decode(buf);
      const i = Object.values(BYTES).indexOf(text);
      return i >= 0 ? hex(i + 1) : hex(99);
    },
    createWorker: () => { const w = new FakeWorker(); workers.push(w); return w; },
    fetch: async (url, init) => {
      fetched.push(url);
      expect(init.credentials).toBe('omit');
      if (url === `${BASE}manifest`) return new Response(JSON.stringify(over.manifest ?? manifestBody()), { status: over.manifestStatus ?? 200 });
      const rel = url.slice(BASE.length);
      const body = over.bodies?.[rel] ?? BYTES[rel];
      if (body instanceof Response) return body;
      return body === undefined ? new Response('no', { status: 404 }) : new Response(body);
    },
    ...over,
  };
  return { engine: new WhisperTinyEngine(deps), caches, workers, fetched, deps };
}

async function readyEngine() {
  const s = setup();
  await s.engine.download(() => undefined, new AbortController().signal);
  return s;
}

describe('manifest parsing', () => {
  it('accepts a valid manifest and recomputes the total', () => {
    const m = parseManifest(manifestBody({ totalBytes: 999 }));
    expect(m.totalBytes).toBe(6);
    expect(m.available).toBe(true);
    expect(parseManifest(manifestBody({ available: 'yes' })).available).toBe(false);
  });
  it.each([
    null, {}, manifestBody({ files: [] }), manifestBody({ model: 1 }), manifestBody({ revision: '../x' }),
    manifestBody({ files: [{ path: '../x', size: 1, sha256: hex(1) }] }),
    manifestBody({ files: [{ path: 'a/..b', size: 1, sha256: hex(1) }] }),
    manifestBody({ files: [{ path: 'a.json', size: 0, sha256: hex(1) }] }),
    manifestBody({ files: [{ path: 'a.json', size: 1.5, sha256: hex(1) }] }),
    manifestBody({ files: [{ path: 'a.json', size: 1, sha256: 'xyz' }] }),
    manifestBody({ files: [{ path: 'a.json', size: 1 }] }),
    manifestBody({ files: [null] }),
  ])('rejects %j', (bad) => expect(() => parseManifest(bad)).toThrow('invalid_manifest'));
});

describe('readBody', () => {
  const stream = (...parts: string[]) => new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); } });
  it('streams with progress', async () => {
    const seen: number[] = [];
    const buf = await readBody(new Response(stream('ab', 'cd')), 4, (n) => seen.push(n), new AbortController().signal);
    expect(new TextDecoder().decode(buf)).toBe('abcd');
    expect(seen).toEqual([2, 4]);
  });
  it('returns a short body as-is (the caller rejects the size)', async () => {
    const buf = await readBody(new Response(stream('ab')), 4, () => undefined, new AbortController().signal);
    expect(buf.byteLength).toBe(2);
  });
  it('refuses a body larger than expected', async () => {
    await expect(readBody(new Response(stream('abcdef')), 4, () => undefined, new AbortController().signal)).rejects.toThrow('size_mismatch');
  });
  it('stops when cancelled', async () => {
    const ctl = new AbortController(); ctl.abort();
    await expect(readBody(new Response(stream('ab')), 4, () => undefined, ctl.signal)).rejects.toThrow('cancelled');
  });
  it('reads a stream-less (CapacitorHttp) response whole', async () => {
    const res = { body: null, arrayBuffer: async () => new TextEncoder().encode('abcd').buffer } as unknown as Response;
    const seen: number[] = [];
    expect((await readBody(res, 4, (n) => seen.push(n), new AbortController().signal)).byteLength).toBe(4);
    expect(seen).toEqual([4]);
  });
});

describe('WhisperTinyEngine status', () => {
  it('is unsupported without the platform pieces, and never downloads then', async () => {
    const { engine, fetched } = setup({ supported: () => false });
    expect(engine.status()).toBe('unsupported');
    expect(await engine.refresh()).toBe('unsupported');
    await expect(engine.download(() => undefined, new AbortController().signal)).rejects.toThrow('unsupported');
    expect(fetched).toEqual([]);
    await engine.remove();
    expect(engine.status()).toBe('unsupported');
    expect(setup({ caches: undefined }).engine.status()).toBe('unsupported');
  });
  it('refresh: unsupported when the server has no assets, absent when nothing is stored, error on failure', async () => {
    expect(await setup({ manifest: manifestBody({ available: false }) }).engine.refresh()).toBe('unsupported');
    const s = setup();
    expect(await s.engine.refresh()).toBe('absent');
    expect(s.engine.downloadSize()).toBe(6);
    expect(s.engine.modelId).toBe('onnx-community/whisper-tiny@rev1');
    expect(await setup({ manifestStatus: 500 }).engine.refresh()).toBe('error');
    expect(setup().engine.modelId).toBe('onnx-community/whisper-tiny');
    expect(setup().engine.downloadSize()).toBeNull();
  });
  it('refresh never creates a cache: checking status stores nothing before opt-in (Android finding)', async () => {
    const s = setup();
    expect(await s.engine.refresh()).toBe('absent');
    expect(await s.caches.keys()).toEqual([]);
  });
  it('refresh: ready only when every file is stored with its size', async () => {
    const { engine, caches } = await readyEngine();
    expect(await engine.refresh()).toBe('ready');
    const cache = await caches.open(`${CACHE_PREFIX}rev1`);
    cache.rows.set(`${BASE}ort/ort-wasm-simd-threaded.wasm`, new Response('w', { headers: { 'content-length': '1' } }));
    expect(await engine.refresh()).toBe('absent');
  });
});

describe('WhisperTinyEngine download', () => {
  it('downloads only this server\'s files, verifies them, reports progress and stores them', async () => {
    const s = setup();
    await s.caches.open(`${CACHE_PREFIX}old-revision`);
    // A file this revision had before and no longer uses.
    await (await s.caches.open(`${CACHE_PREFIX}rev1`)).put(`${BASE}models/whisper-tiny/onnx/encoder_model_quantized.onnx`, new Response('old'));
    const progress: number[] = [];
    await s.engine.download((p) => { progress.push(p.loadedBytes); expect(p.totalBytes).toBe(6); }, new AbortController().signal);
    expect(s.engine.status()).toBe('ready');
    expect(s.fetched.every((u) => u.startsWith(BASE))).toBe(true);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(6);
    expect(await s.caches.keys()).toEqual([`${CACHE_PREFIX}rev1`]);
    const stored = await (await s.caches.open(`${CACHE_PREFIX}rev1`)).match(`${BASE}ort/ort-wasm-simd-threaded.wasm`);
    expect(await (await s.caches.open(`${CACHE_PREFIX}rev1`)).match(`${BASE}models/whisper-tiny/onnx/encoder_model_quantized.onnx`)).toBeUndefined();
    expect(stored!.headers.get('content-type')).toBe('application/wasm');
    expect(stored!.headers.get('content-length')).toBe('4');
  });
  it('keeps already-stored files and does not fetch them again', async () => {
    const s = await readyEngine();
    s.fetched.length = 0;
    await s.engine.download(() => undefined, new AbortController().signal);
    expect(s.fetched).toEqual([`${BASE}manifest`]);
  });
  it('a file with the wrong hash fails the download and deletes everything stored', async () => {
    const s = setup({ bodies: { 'ort/ort-wasm-simd-threaded.wasm': 'evil' } });
    await expect(s.engine.download(() => undefined, new AbortController().signal)).rejects.toThrow('integrity_failed');
    expect(s.engine.status()).toBe('absent');
    expect(await s.caches.keys()).toEqual([]);
  });
  it('an unknown file type is stored as octet-stream', async () => {
    const files = [{ path: 'models/whisper-tiny/x.bin', size: 2, sha256: hex(1) }];
    const s = setup({ manifest: manifestBody({ files }), bodies: { 'models/whisper-tiny/x.bin': '{}' } });
    await s.engine.download(() => undefined, new AbortController().signal);
    expect((await (await s.caches.open(`${CACHE_PREFIX}rev1`)).match(`${BASE}models/whisper-tiny/x.bin`))!.headers.get('content-type')).toBe('application/octet-stream');
  });
  it('HTTP errors and an unavailable server fail cleanly', async () => {
    const s = setup({ bodies: { 'ort/ort-wasm-simd-threaded.wasm': new Response('x', { status: 503 }) } });
    await expect(s.engine.download(() => undefined, new AbortController().signal)).rejects.toThrow('asset_http_503');
    expect(await s.caches.keys()).toEqual([]);
    const u = setup({ manifest: manifestBody({ available: false }) });
    await expect(u.engine.download(() => undefined, new AbortController().signal)).rejects.toThrow('unavailable');
    expect(u.engine.status()).toBe('absent');
  });
  it('cancel stops the download, reports cancelled and leaves nothing behind', async () => {
    const ctl = new AbortController();
    const s = setup();
    const p = s.engine.download((pr) => { if (pr.loadedBytes > 0) ctl.abort(); }, ctl.signal);
    await expect(p).rejects.toBeInstanceOf(TranscriptionError);
    await expect(p).rejects.toThrow('cancelled');
    expect(await s.caches.keys()).toEqual([]);
    expect(s.engine.status()).toBe('absent');
  });
  it('one download at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup();
    const slowFetch = s.deps.fetch;
    s.deps.fetch = async (u, i) => { await gate; return slowFetch(u, i); };
    const first = s.engine.download(() => undefined, new AbortController().signal);
    expect(s.engine.status()).toBe('downloading');
    expect(await s.engine.refresh()).toBe('downloading');
    await expect(s.engine.download(() => undefined, new AbortController().signal)).rejects.toThrow('busy');
    release();
    await first;
    expect(s.engine.status()).toBe('ready');
  });
  it('a status check that finishes during a download does not overwrite "downloading" (race)', async () => {
    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>((r) => { releaseManifest = r; });
    let releaseFile!: () => void;
    const fileGate = new Promise<void>((r) => { releaseFile = r; });
    const s = setup();
    const real = s.deps.fetch;
    let manifestCalls = 0;
    s.deps.fetch = async (u, i) => {
      if (u.endsWith('manifest') && manifestCalls++ === 0) await manifestGate; // the refresh's manifest read is slow
      if (!u.endsWith('manifest')) await fileGate;
      return real(u, i);
    };
    const refresh = s.engine.refresh();           // starts first, still waiting for the manifest
    const download = s.engine.download(() => undefined, new AbortController().signal);
    releaseManifest();
    await refresh;
    expect(s.engine.status()).toBe('downloading');
    releaseFile();
    await download;
    expect(s.engine.status()).toBe('ready');
  });

  it('cancel between two files stops before the next fetch', async () => {
    const ctl = new AbortController();
    const s = setup();
    const p = s.engine.download((pr) => { if (pr.loadedBytes === 2) ctl.abort(); }, ctl.signal);
    await expect(p).rejects.toThrow('cancelled');
    expect(s.fetched.filter((u) => u.endsWith('.wasm'))).toEqual([]);
  });
  it('remove without Cache Storage is a no-op', async () => {
    const s = setup({ caches: undefined });
    await expect(s.engine.remove()).resolves.toBeUndefined();
  });
  it('remove deletes every stored revision and stops the worker', async () => {
    const s = await readyEngine();
    await s.caches.open(`${CACHE_PREFIX}other`);
    await s.caches.open('unrelated-cache');
    void s.engine.transcribe(new Float32Array(4), 'en', new AbortController().signal).catch(() => undefined);
    await s.engine.remove();
    expect(await s.caches.keys()).toEqual(['unrelated-cache']);
    expect(s.workers[0].terminated).toBe(true);
    expect(s.engine.status()).toBe('absent');
  });
});

describe('WhisperTinyEngine transcribe', () => {
  it('refuses until ready, and when no worker can be created', async () => {
    await expect(setup().engine.transcribe(new Float32Array(1), 'en', new AbortController().signal)).rejects.toThrow('engine_not_ready');
    const s = await readyEngine();
    s.deps.createWorker = () => null;
    await expect(s.engine.transcribe(new Float32Array(1), 'en', new AbortController().signal)).rejects.toThrow('worker_unavailable');
  });
  it('hands only PCM, language and asset location to the worker (transferred), and returns its text', async () => {
    const s = await readyEngine();
    const pcm = new Float32Array([0.1, 0.2]);
    const p = s.engine.transcribe(pcm, 'tr', new AbortController().signal);
    const w = s.workers[0];
    const { message, transfer } = w.posted[0];
    expect(Object.keys(message).sort()).toEqual(['assetBase', 'cacheName', 'id', 'language', 'pcm', 'type']);
    expect(message).toMatchObject({ type: 'transcribe', language: 'tr', assetBase: BASE, cacheName: `${CACHE_PREFIX}rev1` });
    expect(transfer).toEqual([pcm.buffer]);
    w.reply({ id: message.id + 1, ok: true, text: 'not mine' });
    w.reply({ id: message.id, ok: true, text: 'merhaba' });
    await expect(p).resolves.toBe('merhaba');
    // the worker is reused
    const p2 = s.engine.transcribe(new Float32Array(1), 'en', new AbortController().signal);
    expect(s.workers).toHaveLength(1);
    w.reply({ id: w.posted[1].message.id, ok: false, error: 'boom' });
    await expect(p2).rejects.toThrow('boom');
    const p3 = s.engine.transcribe(new Float32Array(1), 'en', new AbortController().signal);
    w.reply({ id: w.posted[2].message.id, ok: false });
    await expect(p3).rejects.toThrow('engine_failed');
  });
  it('a worker crash rejects and the next call starts a fresh worker', async () => {
    const s = await readyEngine();
    const p = s.engine.transcribe(new Float32Array(1), 'en', new AbortController().signal);
    s.workers[0].onerror?.(new Event('error'));
    await expect(p).rejects.toThrow('worker_failed');
    expect(s.workers[0].terminated).toBe(true);
    void s.engine.transcribe(new Float32Array(1), 'en', new AbortController().signal).catch(() => undefined);
    expect(s.workers).toHaveLength(2);
  });
  it('cancel terminates the worker (before and during the run)', async () => {
    const s = await readyEngine();
    const pre = new AbortController(); pre.abort();
    await expect(s.engine.transcribe(new Float32Array(1), 'en', pre.signal)).rejects.toThrow('cancelled');
    const ctl = new AbortController();
    const p = s.engine.transcribe(new Float32Array(1), 'en', ctl.signal);
    ctl.abort();
    await expect(p).rejects.toThrow('cancelled');
    expect(s.workers.every((w) => w.terminated)).toBe(true);
    const late = vi.fn();
    s.workers.at(-1)!.onmessage = late;
    expect(late).not.toHaveBeenCalled();
  });
});
