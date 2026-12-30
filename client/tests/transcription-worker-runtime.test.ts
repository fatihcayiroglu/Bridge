// P8-07 — worker message handling, audio decoding and the app runtime of on-device transcription.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createWorkerHandler, outputText, whisperLanguage, type WorkerRuntime, type WorkerReply, type CacheFetch } from '../js/core/voice/transcription/worker-core.ts';
import { decodeTo16kMono, mixToMono, platformDecoder, resampleLinear, TARGET_RATE, type DecodedAudio } from '../js/core/voice/transcription/audio-decode.ts';
import {
  LocalStorageTranscriptStore, MAX_TRANSCRIPTS, TRANSCRIPT_PREFIX, assetBase, browserEngineDeps, createTranscriptionRuntime, currentAccountId,
  getTranscriptionRuntime, onTranscriptionSignOut, onVoiceMessageDeleted, setTranscriptionRuntime, storageSettings, transcribeVoiceBlob, transcriptionReady,
} from '../js/core/voice/transcription/runtime.ts';
import type { StoredTranscript } from '../js/core/voice/transcription/local-transcription.ts';
import type { WhisperEngineDeps } from '../js/core/voice/transcription/whisper-engine.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
}

// ── worker core ──────────────────────────────────────────────────────────────
describe('transcription worker core', () => {
  const req = (over: Record<string, unknown> = {}) => ({ type: 'transcribe', id: 7, pcm: new Float32Array(16), language: 'tr-TR', assetBase: 'https://b.test/a/', cacheName: 'bridge-transcription-r', ...over });
  function rt(files: Record<string, string>, pipeOut: unknown = { text: '  merhaba   dünya ' }) {
    const configured: Array<{ assetBase: string; wasmBinary: ArrayBuffer; cacheFetch: CacheFetch }> = [];
    const calls: Array<Record<string, unknown>> = [];
    const runtime: WorkerRuntime = {
      openCache: vi.fn(async () => ({ match: async (u: string) => (u in files ? new Response(files[u]) : undefined) })),
      configure: (o) => { configured.push(o); },
      createPipeline: vi.fn(async () => async (_pcm: Float32Array, opts: Record<string, unknown>) => { calls.push(opts); if (pipeOut instanceof Error) throw pipeOut; return pipeOut as any; }),
    };
    return { runtime, configured, calls };
  }
  const wasm = { 'https://b.test/a/ort/ort-wasm-simd-threaded.wasm': 'WASM', 'https://b.test/a/models/whisper-tiny/config.json': '{}' };

  it('configures from the local cache only and answers with trimmed text', async () => {
    const { runtime, configured, calls } = rt(wasm);
    const replies: WorkerReply[] = [];
    const handle = createWorkerHandler(runtime, (r) => replies.push(r));
    await handle(req());
    expect(replies).toEqual([{ id: 7, ok: true, text: 'merhaba dünya' }]);
    expect(new TextDecoder().decode(configured[0].wasmBinary)).toBe('WASM');
    expect(calls[0]).toMatchObject({ task: 'transcribe', language: 'tr', chunk_length_s: 30, no_repeat_ngram_size: 4 });
    expect(calls[0].max_new_tokens).toBeLessThanOrEqual(440);
    // the cache-only fetch: hit, miss (404, no network), URL and Request inputs
    const f = configured[0].cacheFetch;
    expect(await (await f('https://b.test/a/models/whisper-tiny/config.json')).text()).toBe('{}');
    expect((await f(new URL('https://b.test/a/missing.json'))).status).toBe(404);
    expect((await f(new Request('https://b.test/a/models/whisper-tiny/config.json'))).status).toBe(200);
    // path-only requests (how Transformers.js asks for local model files) resolve against the asset origin
    expect(await (await f('/a/models/whisper-tiny/config.json')).text()).toBe('{}');
    // the pipeline is reused for the same cache/base, rebuilt for another
    await handle(req({ id: 8, language: 'xx' }));
    expect(runtime.createPipeline).toHaveBeenCalledTimes(1);
    expect(calls[1].language).toBeUndefined();
    await handle(req({ id: 9, cacheName: 'bridge-transcription-other' }));
    expect(runtime.createPipeline).toHaveBeenCalledTimes(2);
  });

  it('a request without a language lets the model detect it', async () => {
    const { runtime, calls } = rt(wasm);
    await createWorkerHandler(runtime, () => undefined)(req({ language: undefined }));
    expect(calls[0].language).toBeUndefined();
  });

  it('refuses when the runtime is not downloaded, then recovers after a later success', async () => {
    const files: Record<string, string> = {};
    const { runtime } = rt(files);
    const replies: WorkerReply[] = [];
    const handle = createWorkerHandler(runtime, (r) => replies.push(r));
    await handle(req());
    expect(replies[0]).toEqual({ id: 7, ok: false, error: 'asset_not_downloaded' });
    Object.assign(files, wasm);
    await handle(req({ id: 8 }));
    expect(replies[1].ok).toBe(true);
  });

  it('ignores foreign messages and rejects malformed requests', async () => {
    const { runtime } = rt(wasm);
    const replies: WorkerReply[] = [];
    const handle = createWorkerHandler(runtime, (r) => replies.push(r));
    await handle(null);
    await handle({ type: 'other', id: 1 });
    await handle({ type: 'transcribe', id: 'x' });
    expect(replies).toEqual([]);
    await handle(req({ pcm: [1, 2] }));
    await handle(req({ id: 2, assetBase: 5 }));
    await handle(req({ id: 3, cacheName: null }));
    expect(replies.map((r) => r.ok ? '' : r.error)).toEqual(['bad_request', 'bad_request', 'bad_request']);
  });

  it('reports model failures without crashing', async () => {
    const replies: WorkerReply[] = [];
    await createWorkerHandler(rt(wasm, new Error('oom')).runtime, (r) => replies.push(r))(req());
    await createWorkerHandler(rt(wasm, new Error('')).runtime, (r) => replies.push(r))(req());
    expect(replies).toEqual([{ id: 7, ok: false, error: 'oom' }, { id: 7, ok: false, error: 'engine_failed' }]);
  });

  it('language and output helpers', () => {
    expect(whisperLanguage('en-US')).toBe('en');
    expect(whisperLanguage('pt_BR')).toBe('pt');
    expect(whisperLanguage('')).toBeUndefined();
    expect(whisperLanguage(undefined as unknown as string)).toBeUndefined();
    expect(outputText([{ text: 'a' }, { text: 5 }, { text: ' b ' }] as any)).toBe('a b');
    expect(outputText({} as any)).toBe('');
  });
});

// ── audio decoding ───────────────────────────────────────────────────────────
describe('audio decoding to 16 kHz mono', () => {
  const audio = (channels: number[][], sampleRate: number): DecodedAudio => ({
    sampleRate, numberOfChannels: channels.length, length: channels[0]?.length ?? 0, getChannelData: (c) => Float32Array.from(channels[c]),
  });
  it('averages channels and copies mono', () => {
    expect([...mixToMono(audio([[1, 0], [0, 1]], 16000))]).toEqual([0.5, 0.5]);
    const mono = mixToMono(audio([[0.25, 0.5]], 16000));
    expect([...mono]).toEqual([0.25, 0.5]);
  });
  it('resamples linearly only when needed', () => {
    const x = Float32Array.from([0, 1, 0, 1]);
    expect(resampleLinear(x, TARGET_RATE)).toBe(x);
    expect(resampleLinear(new Float32Array(0), 48000).length).toBe(0);
    expect([...resampleLinear(Float32Array.from([0, 1]), 8000)]).toEqual([0, 0.5, 1, 1]);
    expect(resampleLinear(new Float32Array(48000), 48000).length).toBe(16000);
  });
  it('decodes through the given decoder and refuses empty audio', async () => {
    const decode = vi.fn(async () => audio([[0, 1, 0, 1, 0, 1]], 48000));
    const pcm = await decodeTo16kMono(new Blob([new Uint8Array([1, 2])]), decode);
    expect(pcm.length).toBe(2);
    expect(decode.mock.calls[0][0]).toBeInstanceOf(ArrayBuffer);
    await expect(decodeTo16kMono(new Blob([]), async () => audio([[]], 16000))).rejects.toThrow('empty_audio');
    await expect(decodeTo16kMono(new Blob([]), async () => null as unknown as DecodedAudio)).rejects.toThrow('empty_audio');
  });
  it('uses OfflineAudioContext at 16 kHz when present', async () => {
    expect(platformDecoder()).toBeNull();
    const made: unknown[][] = [];
    class FakeCtx { constructor(...a: unknown[]) { made.push(a); } decodeAudioData = async () => audio([[1]], 16000); }
    vi.stubGlobal('OfflineAudioContext', FakeCtx);
    try {
      const d = platformDecoder()!;
      expect((await d(new ArrayBuffer(1))).sampleRate).toBe(16000);
      expect(made[0]).toEqual([1, 1, 16000]);
    } finally { vi.unstubAllGlobals(); }
  });
});

// ── runtime ──────────────────────────────────────────────────────────────────
const row = (accountId: string, messageId: string, createdAt = 1): StoredTranscript => ({ accountId, messageId, text: `t-${messageId}`, modelId: 'm', language: 'en', createdAt, approximate: true });

describe('transcript store (localStorage)', () => {
  it('stores per account, deletes per message, per account and everything', async () => {
    const s = new MemStorage();
    const store = new LocalStorageTranscriptStore(s);
    await store.put(row('a', 'm1'));
    await store.put(row('b', 'm1'));
    expect((await store.get('a', 'm1'))!.text).toBe('t-m1');
    expect(await store.get('a', 'nope')).toBeNull();
    await store.remove('a', 'nope');
    await store.remove('a', 'm1');
    expect(s.getItem(`${TRANSCRIPT_PREFIX}a`)).toBeNull();
    await store.put(row('a', 'm2'));
    await store.removeAccount('a');
    expect(await store.get('a', 'm2')).toBeNull();
    s.setItem('unrelated', '1');
    await store.put(row('c', 'm3'));
    store.removeAll();
    expect(s.length).toBe(1);
    expect(s.getItem('unrelated')).toBe('1');
  });
  it('caps each account and survives corrupt or foreign rows', async () => {
    const s = new MemStorage();
    const store = new LocalStorageTranscriptStore(s);
    for (let i = 0; i <= MAX_TRANSCRIPTS; i += 1) await store.put(row('a', `m${i}`, i));
    expect(await store.get('a', 'm0')).toBeNull();
    expect(await store.get('a', `m${MAX_TRANSCRIPTS}`)).not.toBeNull();
    s.setItem(`${TRANSCRIPT_PREFIX}x`, '{bad json');
    expect(await store.get('x', 'm')).toBeNull();
    s.setItem(`${TRANSCRIPT_PREFIX}x`, '[1]');
    expect(await store.get('x', 'm')).toBeNull();
    s.setItem(`${TRANSCRIPT_PREFIX}x`, JSON.stringify({ m: { ...row('y', 'm') } }));
    expect(await store.get('x', 'm')).toBeNull();
  });
  it('settings adapter', () => {
    const s = new MemStorage();
    const st = storageSettings(s);
    st.set('k', 'v');
    expect(st.get('k')).toBe('v');
    st.remove('k');
    expect(st.get('k')).toBeNull();
  });
});

describe('transcription runtime', () => {
  let me: { _id?: string; id?: string } | null;
  beforeEach(() => {
    me = { _id: 'acct1' };
    BridgeRegistry.register('getMe', () => me);
  });
  afterEach(() => { setTranscriptionRuntime(null); vi.unstubAllGlobals(); });

  it('account id and asset base', () => {
    expect(currentAccountId()).toBe('acct1');
    me = { id: 'acct2' };
    expect(currentAccountId()).toBe('acct2');
    me = null;
    expect(currentAccountId()).toBeNull();
    vi.stubGlobal('BRIDGE_API', 'https://api.bridge.test/');
    expect(assetBase()).toBe('https://api.bridge.test/api/v1/transcription-assets/');
  });

  it('browser deps: unsupported in this environment, worker URL carries only the asset base', async () => {
    const deps = browserEngineDeps();
    expect(deps.supported()).toBe(false);
    expect(deps.createWorker('x')).toBeNull();
    const made: Array<[string, WorkerOptions]> = [];
    vi.stubGlobal('Worker', class { constructor(u: string, o: WorkerOptions) { made.push([u, o]); } });
    browserEngineDeps().createWorker('https://api.bridge.test/api/v1/transcription-assets/');
    const url = new URL(made[0][0]);
    expect(url.pathname).toBe('/dist/js/transcription-worker.js');
    expect([...url.searchParams.keys()]).toEqual(['assets']);
    expect(made[0][1]).toMatchObject({ type: 'module' });
    expect(await deps.digest(new TextEncoder().encode('abc').buffer)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const f = vi.fn(async () => new Response('x'));
    vi.stubGlobal('fetch', f);
    await deps.fetch('u', { credentials: 'omit' });
    expect(f).toHaveBeenCalledWith('u', { credentials: 'omit' });
    expect(getTranscriptionRuntime()).toBe(getTranscriptionRuntime());
  });

  it('browser deps: supported when every platform piece is present', () => {
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('caches', {});
    vi.stubGlobal('OfflineAudioContext', class {});
    expect(browserEngineDeps().supported()).toBe(true);
  });

  function fakeRuntime(status: 'ready' | 'absent' = 'ready', decodeOk = true) {
    const s = new MemStorage();
    const deps = { assetBase: () => 'b/', fetch: vi.fn(), caches: {} as CacheStorage, digest: vi.fn(), createWorker: vi.fn(), supported: () => true } as unknown as WhisperEngineDeps;
    const rt = createTranscriptionRuntime(deps, s, decodeOk ? async () => ({ sampleRate: 16000, numberOfChannels: 1, length: 2, getChannelData: () => new Float32Array(2) }) : null);
    let st: string = status;
    vi.spyOn(rt.engine, 'status').mockImplementation(() => st as any);
    const refresh = vi.spyOn(rt.engine, 'refresh').mockImplementation(async () => { st = 'ready'; return 'ready'; });
    vi.spyOn(rt.engine, 'transcribe').mockResolvedValue(' merhaba ');
    return { rt, s, refresh };
  }

  it('ready only for an opted-in account; reads the manifest at most once', async () => {
    const { rt, s, refresh } = fakeRuntime('absent');
    expect(await transcriptionReady(rt)).toBe(false);
    s.setItem('bridge.transcription.optin.acct1', '1');
    expect(await transcriptionReady(rt)).toBe(true);
    expect(await transcriptionReady(rt)).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    const ready = fakeRuntime('ready');
    ready.s.setItem('bridge.transcription.optin.acct1', '1');
    expect(await transcriptionReady(ready.rt)).toBe(true);
    expect(ready.refresh).not.toHaveBeenCalled();
  });

  it('transcribes a channel voice blob and keeps the transcript for this account', async () => {
    const { rt, s } = fakeRuntime();
    s.setItem('bridge.transcription.optin.acct1', '1');
    const out = await transcribeVoiceBlob('m1', new Blob([new Uint8Array(4)]), 'tr-TR', rt);
    expect(out).toMatchObject({ text: 'merhaba', accountId: 'acct1', approximate: true });
    expect((await rt.store.get('acct1', 'm1'))!.text).toBe('merhaba');
    const noDecoder = fakeRuntime('ready', false);
    await expect(transcribeVoiceBlob('m1', new Blob([]), 'tr', noDecoder.rt)).rejects.toThrow('unsupported');
  });

  it('message deletion and sign-out remove transcripts', async () => {
    const s = new MemStorage();
    const store = new LocalStorageTranscriptStore(s);
    await store.put(row('acct1', 'm1'));
    await store.put(row('acct1', 'm2'));
    onVoiceMessageDeleted('m1', s);
    await Promise.resolve();
    expect(await store.get('acct1', 'm1')).toBeNull();
    me = null;
    onVoiceMessageDeleted('m2', s);
    expect(await store.get('acct1', 'm2')).not.toBeNull();
    const { rt } = fakeRuntime();
    setTranscriptionRuntime(rt);
    const cancel = vi.spyOn(rt.service, 'cancel');
    await store.put(row('other', 'm9'));
    onTranscriptionSignOut(s, 'acct1');
    expect(await store.get('acct1', 'm2')).toBeNull();
    expect(await store.get('other', 'm9')).not.toBeNull();
    onTranscriptionSignOut(s);
    expect(cancel).toHaveBeenCalled();
    expect(s.length).toBe(0);
    setTranscriptionRuntime(null);
    onTranscriptionSignOut(s);
  });

  it('the global sign-out event clears this device\'s transcripts', () => {
    localStorage.setItem(`${TRANSCRIPT_PREFIX}acct1`, JSON.stringify({ m: row('acct1', 'm') }));
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    expect(localStorage.getItem(`${TRANSCRIPT_PREFIX}acct1`)).toBeNull();
  });
});
