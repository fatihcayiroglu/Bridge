// P8-07: on-device transcription privacy layer (no engine is approved; nothing is downloaded).
import { describe, it, expect } from 'vitest';
import {
  LocalTranscriptionService, MAX_SAMPLES, MemoryTranscriptStore, TranscriptionError, UnapprovedEngine,
  type EngineStatus, type SettingsStore, type TranscriptionEngine,
} from '../js/core/voice/transcription/local-transcription.ts';

function settings(): SettingsStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (k) => map.get(k) ?? null, set: (k, v) => { map.set(k, v); }, remove: (k) => { map.delete(k); } };
}

class FakeEngine implements TranscriptionEngine {
  modelId = 'whisper-tiny-test';
  st: EngineStatus = 'absent';
  removed = 0;
  calls: Array<{ n: number; lang: string }> = [];
  failDownload = false;
  text = '  merhaba dünya  ';
  hang = false;
  status() { return this.st; }
  async download(onProgress: (p: { loadedBytes: number; totalBytes: number | null }) => void, signal: AbortSignal) {
    onProgress({ loadedBytes: 10, totalBytes: 41 });
    if (signal.aborted || this.failDownload) throw new Error('stopped');
    onProgress({ loadedBytes: 41, totalBytes: 41 });
    this.st = 'ready';
  }
  async remove() { this.removed += 1; this.st = 'absent'; }
  transcribe(pcm: Float32Array, lang: string, signal: AbortSignal): Promise<string> {
    this.calls.push({ n: pcm.length, lang });
    if (this.hang) return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
    return Promise.resolve(this.text);
  }
}

const pcm = (n = 16_000) => new Float32Array(n);
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as TranscriptionError).code; } };

function setup(over: Partial<{ account: string | null; engine: TranscriptionEngine; allowDm: boolean }> = {}) {
  let account: string | null = over.account === undefined ? 'acct-a' : over.account;
  const engine = over.engine ?? new FakeEngine();
  const store = new MemoryTranscriptStore();
  const s = settings();
  const svc = new LocalTranscriptionService({ engine, store, settings: s, account: () => account, allowDirectMessages: over.allowDm, now: () => 42 });
  return { svc, engine: engine as FakeEngine, store, s, setAccount: (a: string | null) => { account = a; } };
}
const req = (over: Partial<{ messageId: string; pcm16k: Float32Array; language: string; isDirectMessage: boolean }> = {}) =>
  ({ messageId: 'm1', pcm16k: pcm(), language: 'tr', isDirectMessage: false, ...over });

describe('without an approved engine (today)', () => {
  it('refuses opt-in and transcription, downloads nothing', async () => {
    const { svc } = setup({ engine: new UnapprovedEngine() });
    expect(await code(svc.optIn(() => {}, new AbortController().signal))).toBe('not_approved');
    expect(svc.isOptedIn()).toBe(false);
    expect(await code(svc.transcribe(req()))).toBe('not_approved');
    const e = new UnapprovedEngine();
    expect(await code(e.download())).toBe('not_approved');
    expect(await code(e.transcribe())).toBe('not_approved');
    await e.remove();
    expect(e.modelId).toBe('none');
  });
});

describe('opt-in and download', () => {
  it('is per account and off by default; reports download progress', async () => {
    const { svc, engine, setAccount } = setup();
    expect(svc.isOptedIn()).toBe(false);
    const progress: number[] = [];
    expect(await svc.optIn((p) => progress.push(p.loadedBytes), new AbortController().signal)).toBe('ready');
    expect(progress).toEqual([10, 41]);
    expect(svc.isOptedIn()).toBe(true);
    setAccount('acct-b');
    expect(svc.isOptedIn()).toBe(false);                 // another account has not opted in
    engine.st = 'ready';
    expect(await svc.optIn(() => {}, new AbortController().signal)).toBe('ready');   // already downloaded: no second download
  });

  it('a cancelled download leaves the account opted out', async () => {
    const { svc } = setup();
    const ctl = new AbortController(); ctl.abort();
    expect(await code(svc.optIn(() => {}, ctl.signal))).toBe('cancelled');
    expect(svc.isOptedIn()).toBe(false);
  });

  it('a failed download keeps the error visible', async () => {
    const engine = new FakeEngine(); engine.failDownload = true;
    const { svc } = setup({ engine });
    await expect(svc.optIn(() => {}, new AbortController().signal)).rejects.toThrow('stopped');
  });

  it('needs a signed-in account', async () => {
    const { svc } = setup({ account: null });
    expect(await code(svc.optIn(() => {}, new AbortController().signal))).toBe('no_account');
    expect(await code(svc.transcribe(req()))).toBe('no_account');
    expect(svc.isOptedIn()).toBe(false);
    await svc.optOut();
    await svc.onMessageDeleted('m1');
  });
});

describe('transcription rules', () => {
  async function ready(o: Parameters<typeof setup>[0] = {}) {
    const h = setup(o);
    await h.svc.optIn(() => {}, new AbortController().signal);
    return h;
  }

  it('transcribes locally, trims, marks the result approximate, and caches per account+message', async () => {
    const { svc, engine, store } = await ready();
    const r = await svc.transcribe(req());
    expect(r).toEqual({ accountId: 'acct-a', messageId: 'm1', text: 'merhaba dünya', modelId: 'whisper-tiny-test', language: 'tr', createdAt: 42, approximate: true });
    await svc.transcribe(req());
    expect(engine.calls).toHaveLength(1);
    expect(store.size()).toBe(1);
  });

  it('refuses when not opted in, engine not ready, audio too long, or DM audio without approval', async () => {
    const plain = setup();
    expect(await code(plain.svc.transcribe(req()))).toBe('not_opted_in');
    const h = await ready();
    expect(await code(h.svc.transcribe(req({ isDirectMessage: true })))).toBe('dm_not_allowed');
    expect(await code(h.svc.transcribe(req({ pcm16k: pcm(MAX_SAMPLES + 1) })))).toBe('too_long');
    h.engine.st = 'downloading';
    expect(await code(h.svc.transcribe(req()))).toBe('engine_not_ready');
    const dm = await ready({ allowDm: true });
    expect(await code(dm.svc.transcribe(req({ isDirectMessage: true })))).toBe('ok');
  });

  it('runs one job at a time, can be cancelled, and an engine failure is reported', async () => {
    const h = await ready();
    h.engine.hang = true;
    const first = h.svc.transcribe(req());
    expect(await code(h.svc.transcribe(req({ messageId: 'm2' })))).toBe('busy');
    h.svc.cancel();
    expect(await code(first)).toBe('cancelled');
    h.engine.hang = false;
    h.engine.transcribe = () => Promise.reject(new Error('oom'));
    expect(await code(h.svc.transcribe(req({ messageId: 'm3' })))).toBe('engine_failed');
  });

  it('never stores a transcript into an account that changed while the engine ran', async () => {
    const h = await ready();
    let release!: (s: string) => void;
    h.engine.transcribe = () => new Promise((res) => { release = res; });
    const p = h.svc.transcribe(req());
    await Promise.resolve();
    h.setAccount('acct-b');
    release('secret');
    expect(await code(p)).toBe('cancelled');
    expect(h.store.size()).toBe(0);
  });
});

describe('deletion', () => {
  it('message deletion, opt-out and sign-out delete transcripts; opt-out also removes the model', async () => {
    const h = setup();
    await h.svc.optIn(() => {}, new AbortController().signal);
    await h.svc.transcribe(req({ messageId: 'm1' }));
    await h.svc.transcribe(req({ messageId: 'm2' }));
    await h.svc.onMessageDeleted('m1');
    expect(await h.store.get('acct-a', 'm1')).toBeNull();
    expect(await h.store.get('acct-a', 'm2')).not.toBeNull();
    await h.store.put({ accountId: 'acct-b', messageId: 'x', text: 't', modelId: 'm', language: 'tr', createdAt: 1, approximate: true });
    await h.svc.onSignOut('acct-a');
    expect(await h.store.get('acct-a', 'm2')).toBeNull();
    expect(await h.store.get('acct-b', 'x')).not.toBeNull();      // other accounts untouched
    await h.svc.transcribe(req({ messageId: 'm3' }));
    await h.svc.optOut();
    expect(h.svc.isOptedIn()).toBe(false);
    expect(h.engine.removed).toBe(1);
    expect(h.store.size()).toBe(1);                                // only acct-b's row remains
  });
});
