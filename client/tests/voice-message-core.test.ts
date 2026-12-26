// P8-07: voice-message client core — waveform helpers, recorder, durable send queue, sender.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WAVEFORM_MAX_BARS, barHeightPercent, formatClock, fromBase64, placeholderBars, playedBarCount, reduceLevels, toWire,
} from '../js/core/voice/voice-waveform.ts';
import {
  MIN_RECORDING_MS, VoiceRecorder, VoiceRecorderError, browserEnv, classifyMediaError, pickMime,
  type RecorderEnv, type LevelMeter,
} from '../js/core/voice/voice-recorder.ts';
import {
  IndexedDbVoiceStore, MemoryVoiceStore, VoiceSendQueue, type PendingVoice, type SendOutcome, type VoiceStore,
} from '../js/core/voice/voice-queue.ts';
import { buildVoiceForm, isRetryableStatus, makeVoiceSender } from '../js/core/voice/voice-send.ts';

describe('voice waveform helpers', () => {
  it('reduces to at most 64 peak bars on a 0..255 scale', () => {
    const levels = Array.from({ length: 1000 }, (_, i) => (i === 500 ? 1 : 0.1));
    const bars = reduceLevels(levels);
    expect(bars).toHaveLength(WAVEFORM_MAX_BARS);
    expect(Math.max(...bars)).toBe(255);
    expect(bars.filter((b) => b === 255)).toHaveLength(1);
    expect(bars.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)).toBe(true);
  });

  it('keeps short input as one bar per sample, ignores junk, clamps >1', () => {
    expect(reduceLevels([])).toEqual([]);
    expect(reduceLevels([0.5])).toEqual([128]);
    expect(reduceLevels([NaN, Infinity, -1, 5])).toEqual([0, 0, 255, 255]);
    expect(reduceLevels([0, 1, 0, 1], 0)).toHaveLength(1);
    expect(reduceLevels([0, 1, 0, 1], 2)).toEqual([255, 255]);
    expect(reduceLevels(new Array(10).fill(0.2), 500)).toHaveLength(10);
  });

  it('toWire/fromBase64 round-trip the server format and reject anything else', () => {
    expect(toWire([0, 12.4, 255, 300, -4])).toBe('0,12,255,255,0');
    const b64 = btoa(String.fromCharCode(0, 12, 255));
    expect(fromBase64(b64)).toEqual([0, 12, 255]);
    expect(fromBase64(null)).toBeNull();
    expect(fromBase64('')).toBeNull();
    expect(fromBase64('!!!')).toBeNull();
    expect(fromBase64(btoa('x'.repeat(65)))).toBeNull();
  });

  it('bar height never reaches zero, placeholders are flat, played count is clamped', () => {
    expect(barHeightPercent(0)).toBe(10);
    expect(barHeightPercent(255)).toBe(100);
    expect(barHeightPercent(NaN)).toBe(10);
    expect(barHeightPercent(9999)).toBe(100);
    expect(new Set(placeholderBars()).size).toBe(1);
    expect(placeholderBars(1000)).toHaveLength(WAVEFORM_MAX_BARS);
    expect(placeholderBars(0)).toHaveLength(1);
    expect(playedBarCount(10, 0.5)).toBe(5);
    expect(playedBarCount(10, 2)).toBe(10);
    expect(playedBarCount(10, -1)).toBe(0);
    expect(playedBarCount(10, NaN)).toBe(0);
    expect(playedBarCount(0, 0.5)).toBe(0);
  });

  it('formats clock times', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(65.9)).toBe('1:05');
    expect(formatClock(-3)).toBe('0:00');
    expect(formatClock(NaN)).toBe('0:00');
  });
});

// ── recorder ────────────────────────────────────────────────────────────────
class FakeRecorder {
  state = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  stopCalls = 0;
  constructor(readonly mime: string, private readonly emitData = true) {}
  start() { this.state = 'recording'; }
  stop() {
    this.stopCalls += 1; this.state = 'inactive';
    if (this.emitData) this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: this.mime }) });
    this.onstop?.();
  }
}

function makeEnv(over: Partial<RecorderEnv> & { supported?: string[]; level?: number; emitData?: boolean } = {}) {
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
  const meter: LevelMeter = { read: vi.fn(() => over.level ?? 0.5), close: vi.fn() };
  const created: FakeRecorder[] = [];
  let clock = 1_000;
  const env: RecorderEnv = {
    isTypeSupported: (m) => (over.supported ?? ['audio/webm;codecs=opus']).includes(m),
    getUserMedia: over.getUserMedia ?? (async () => ({ getTracks: () => tracks })),
    createRecorder: (_s, mime) => { const r = new FakeRecorder(mime, over.emitData ?? true); created.push(r); return r; },
    createMeter: over.createMeter ?? (() => meter),
    now: () => clock,
  };
  return { env, tracks, meter, created, advance: (ms: number) => { clock += ms; } };
}

describe('VoiceRecorder', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('picks the first supported container and reports support', () => {
    expect(pickMime(() => false)).toBeNull();
    expect(pickMime((m) => m === 'audio/ogg')).toBe('audio/ogg');
    expect(VoiceRecorder.isSupported(makeEnv().env)).toBe(true);
    expect(VoiceRecorder.isSupported(makeEnv({ supported: [] }).env)).toBe(false);
    expect(VoiceRecorder.isSupported(null)).toBe(false);
  });

  it('records, re-types the blob to a bare MIME the server accepts, and releases the microphone', async () => {
    const h = makeEnv({ level: 1 });
    const levels: number[] = [];
    const rec = new VoiceRecorder({ env: h.env, onLevel: (l) => levels.push(l) });
    await rec.start();
    expect(rec.state).toBe('recording');
    vi.advanceTimersByTime(500); h.advance(2_400);
    expect(levels.length).toBeGreaterThan(5);
    const out = await rec.stop();
    expect(out.blob.type).toBe('audio/webm');          // not "audio/webm;codecs=opus"
    expect(out.mime).toBe('audio/webm');
    expect(out.durationSec).toBe(2);
    expect(out.bars.length).toBeGreaterThan(0);
    expect(out.bars.every((b) => b === 255)).toBe(true);
    expect(h.tracks.every((t) => t.stop.mock.calls.length === 1)).toBe(true);
    expect(h.meter.close).toHaveBeenCalledTimes(1);
    expect(rec.state).toBe('idle');
  });

  it('uses audio/ogg when only ogg is supported', async () => {
    const h = makeEnv({ supported: ['audio/ogg;codecs=opus'] });
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start(); h.advance(1_500);
    expect((await rec.stop()).blob.type).toBe('audio/ogg');
  });

  it('works without a level meter (bars empty, nothing invented)', async () => {
    const h = makeEnv({ createMeter: () => null });
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start(); vi.advanceTimersByTime(300); h.advance(1_500);
    const out = await rec.stop();
    expect(out.bars.every((b) => b === 0)).toBe(true);
  });

  it('rejects a tap shorter than the minimum and still releases the microphone', async () => {
    const h = makeEnv();
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start(); h.advance(MIN_RECORDING_MS - 1);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'too_short' });
    expect(h.tracks[0].stop).toHaveBeenCalled();
    expect(rec.state).toBe('idle');
  });

  it('fails cleanly when the recorder produced no audio', async () => {
    const h = makeEnv({ emitData: false });
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start(); h.advance(2_000);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'failed' });
  });

  it('cancel() discards audio, stops the tracks and ignores late data', async () => {
    const h = makeEnv();
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start();
    rec.cancel();
    expect(rec.state).toBe('idle');
    expect(h.tracks.every((t) => t.stop.mock.calls.length === 1)).toBe(true);
    expect(h.created[0].stopCalls).toBe(1);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'failed' });
    rec.cancel(); // idempotent
  });

  it('maps getUserMedia failures to stable codes and returns to idle', async () => {
    for (const [name, code] of [['NotAllowedError', 'permission_denied'], ['NotFoundError', 'no_device'], ['NotReadableError', 'busy'], ['Weird', 'failed']] as const) {
      const h = makeEnv({ getUserMedia: async () => { throw Object.assign(new Error('x'), { name }); } });
      const rec = new VoiceRecorder({ env: h.env });
      await expect(rec.start()).rejects.toMatchObject({ code });
      expect(rec.state).toBe('idle');
      expect(classifyMediaError({ name })).toBe(code);
    }
    expect(classifyMediaError(null)).toBe('failed');
  });

  it('is unsupported without an environment or container, and refuses a second start', async () => {
    await expect(new VoiceRecorder({ env: null }).start()).rejects.toMatchObject({ code: 'unsupported' });
    await expect(new VoiceRecorder({ env: makeEnv({ supported: [] }).env }).start()).rejects.toBeInstanceOf(VoiceRecorderError);
    const h = makeEnv();
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start();
    await expect(rec.start()).rejects.toMatchObject({ code: 'busy' });
    rec.cancel();
  });

  it('cancel while the permission prompt is open releases the stream that arrives later', async () => {
    const tracks = [{ stop: vi.fn() }];
    let grant!: () => void;
    const h = makeEnv({ getUserMedia: () => new Promise((res) => { grant = () => res({ getTracks: () => tracks }); }) });
    const rec = new VoiceRecorder({ env: h.env });
    const started = rec.start();
    rec.cancel();
    grant();
    await expect(started).rejects.toMatchObject({ code: 'failed' });
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(rec.state).toBe('idle');
  });

  it('stops by itself at the time cap and delivers the recording', async () => {
    const h = makeEnv();
    const onAutoStop = vi.fn();
    const rec = new VoiceRecorder({ env: h.env, maxMs: 2_000, onAutoStop });
    await rec.start(); h.advance(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onAutoStop).toHaveBeenCalledTimes(1);
    expect(onAutoStop.mock.calls[0][0].durationSec).toBe(2);
    expect(rec.state).toBe('idle');
  });

  it('reports a failure at the cap through onAutoStopError, and the cap never exceeds 5 minutes', async () => {
    const h = makeEnv();
    const onAutoStopError = vi.fn();
    const rec = new VoiceRecorder({ env: h.env, maxMs: 1_000, onAutoStopError });
    await rec.start(); // clock not advanced: shorter than the minimum -> too_short at the cap
    await vi.advanceTimersByTimeAsync(1_100);
    expect(onAutoStopError.mock.calls[0][0]).toMatchObject({ code: 'too_short' });
    const long = new VoiceRecorder({ env: makeEnv().env, maxMs: 10 * 60 * 1000 });
    expect((long as unknown as { maxMs: number }).maxMs).toBe(5 * 60 * 1000);
  });

  it('the time cap stops and releases the microphone even when no callback is registered', async () => {
    const h = makeEnv();
    const rec = new VoiceRecorder({ env: h.env, maxMs: 1_000 });
    await rec.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(rec.state).toBe('idle');
    expect(h.tracks.every((t) => t.stop.mock.calls.length === 1)).toBe(true);
  });

  it('a recorder error mid-recording aborts and releases', async () => {
    const h = makeEnv();
    const rec = new VoiceRecorder({ env: h.env });
    await rec.start();
    h.created[0].onerror?.(new Error('boom'));
    expect(rec.state).toBe('idle');
    expect(h.tracks[0].stop).toHaveBeenCalled();
  });

  it('elapsedMs is 0 when idle; browserEnv is null without media APIs', async () => {
    expect(new VoiceRecorder({ env: makeEnv().env }).elapsedMs()).toBe(0);
    expect(browserEnv()).toBeNull();
  });
});

// ── queue ───────────────────────────────────────────────────────────────────
function recording(): import('../js/core/voice/voice-recorder.ts').VoiceRecording {
  return { blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2000, durationSec: 2, bars: [1, 2, 3] };
}

function makeQueue(opts: {
  outcomes?: SendOutcome[]; online?: boolean; user?: string | null; store?: VoiceStore; max?: number;
} = {}) {
  const store = opts.store ?? new MemoryVoiceStore();
  let clock = 10_000;
  let online = opts.online ?? true;
  let user = opts.user === undefined ? 'u1' : opts.user;
  const sent: PendingVoice[] = [];
  const outcomes = [...(opts.outcomes ?? [])];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  let n = 0;
  const q = new VoiceSendQueue({
    store, now: () => clock, newId: () => `id${++n}`, maxAutoAttempts: opts.max,
    currentUserId: () => user, isOnline: () => online,
    send: async (r) => { sent.push({ ...r }); return outcomes.shift() ?? { ok: true }; },
    schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; },
  });
  return { q, store, sent, timers, advance: (ms: number) => { clock += ms; }, setOnline: (v: boolean) => { online = v; }, setUser: (u: string | null) => { user = u; } };
}
const target = { channelId: 'c1', serverId: 's1' };

describe('VoiceSendQueue', () => {
  it('persists then sends, and removes the record on success', async () => {
    const h = makeQueue();
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ userId: 'u1', channelId: 'c1', ackId: 'vm-id1', attempts: 1 });
    expect(await h.store.list()).toEqual([]);
  });

  it('keeps the recording while offline and sends it when back online', async () => {
    const h = makeQueue({ online: false });
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    expect(h.sent).toHaveLength(0);
    expect((await h.q.list())[0]).toMatchObject({ state: 'queued' });
    h.setOnline(true);
    await h.q.flush();
    expect(h.sent).toHaveLength(1);
    expect(await h.q.list()).toEqual([]);
  });

  it('retries a retryable failure with exponential backoff and the same ackId', async () => {
    const h = makeQueue({ outcomes: [{ ok: false, retryable: true, reason: 'network' }, { ok: false, retryable: true, reason: 'http_503' }, { ok: true }] });
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    let [row] = await h.q.list();
    expect(row).toMatchObject({ state: 'queued', attempts: 1, lastError: 'network', nextAttemptAt: 10_000 + 2_000 });
    expect(h.timers.at(-1)!.ms).toBe(2_000);
    await h.q.flush();                       // not due yet
    expect(h.sent).toHaveLength(1);
    h.advance(2_000); await h.q.flush();
    [row] = await h.q.list();
    expect(row).toMatchObject({ attempts: 2, nextAttemptAt: 12_000 + 4_000 });
    h.advance(4_000); await h.q.flush();
    expect(h.sent.map((s) => s.ackId)).toEqual(['vm-id1', 'vm-id1', 'vm-id1']);
    expect(await h.q.list()).toEqual([]);
  });

  it('the scheduled timer flushes the queue', async () => {
    const h = makeQueue({ outcomes: [{ ok: false, retryable: true, reason: 'network' }] });
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    h.advance(2_000);
    h.timers.at(-1)!.fn();
    await h.q.flush();
    expect(h.sent).toHaveLength(2);
  });

  it('marks a permanent refusal failed, keeps the audio, and never auto-retries it', async () => {
    const h = makeQueue({ outcomes: [{ ok: false, retryable: false, status: 403, reason: 'http_403' }] });
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    expect((await h.q.list())[0]).toMatchObject({ state: 'failed', lastError: 'http_403' });
    await h.q.flush();
    expect(h.sent).toHaveLength(1);
  });

  it('turns retryable failures into failed after the attempt limit', async () => {
    const fail: SendOutcome = { ok: false, retryable: true, reason: 'network' };
    const h = makeQueue({ outcomes: [fail, fail, fail], max: 2 });
    await h.q.enqueue(recording(), target);
    await h.q.flush(); h.advance(60_000); await h.q.flush();
    expect((await h.q.list())[0]).toMatchObject({ state: 'failed', attempts: 2 });
  });

  it('a send function that throws is treated as a retryable failure', async () => {
    const store = new MemoryVoiceStore();
    const q = new VoiceSendQueue({ store, currentUserId: () => 'u1', isOnline: () => true, send: async () => { throw new Error('kaboom'); }, schedule: () => () => {} });
    await q.enqueue(recording(), target);
    await q.flush();
    expect((await q.list())[0]).toMatchObject({ state: 'queued', lastError: 'kaboom' });
  });

  it('retry() requeues a failed record immediately; discard() deletes it', async () => {
    const h = makeQueue({ outcomes: [{ ok: false, retryable: false, status: 413, reason: 'http_413' }] });
    await h.q.enqueue(recording(), target);
    await h.q.flush();
    const [row] = await h.q.list();
    await h.q.retry(row.id);
    await h.q.flush();
    expect(h.sent).toHaveLength(2);
    await h.q.retry('missing');
    const h2 = makeQueue({ online: false });
    const id = await h2.q.enqueue(recording(), target);
    await h2.q.discard(id);
    expect(await h2.store.list()).toEqual([]);
    await h2.q.discard('missing');
  });

  it("only ever lists, retries or discards the CURRENT user's recordings", async () => {
    const h = makeQueue({ online: false });
    const id = await h.q.enqueue(recording(), target);
    h.setUser('u2');
    expect(await h.q.list()).toEqual([]);
    await h.q.discard(id); await h.q.retry(id);
    expect((await h.store.list())).toHaveLength(1);
    h.setOnline(true); await h.q.flush();
    expect(h.sent).toHaveLength(0);          // u2 never uploads u1's audio
    h.setUser(null);
    expect(await h.q.list()).toEqual([]);
    await expect(h.q.enqueue(recording(), target)).rejects.toThrow('not signed in');
  });

  it('signing out of one account leaves what another one of this browser has not sent yet', async () => {
    const store = new MemoryVoiceStore();
    let me: string | null = 'u1';
    const q = new VoiceSendQueue({ store, currentUserId: () => me, isOnline: () => false, schedule: () => () => {}, send: async () => ({ ok: true }) });
    await q.enqueue(recording(), target);
    me = 'u2';
    await q.enqueue(recording(), target);
    await q.purgeAll('u2');
    expect((await store.list()).map((one) => one.userId)).toEqual(['u1']);
    await q.purgeAll(null);
    expect(await store.list()).toEqual([]);
  });

  it('purgeAll() deletes every record and an upload finishing afterwards cannot resurrect one', async () => {
    const store = new MemoryVoiceStore();
    let release!: (o: SendOutcome) => void;
    let seenSignal: AbortSignal | null = null;
    const q = new VoiceSendQueue({
      store, currentUserId: () => 'u1', isOnline: () => true, schedule: () => () => {},
      send: (_r, signal) => { seenSignal = signal; return new Promise<SendOutcome>((res) => { release = res; }); },
    });
    await q.enqueue(recording(), target);
    await vi.waitFor(() => expect(seenSignal).not.toBeNull());
    await q.purgeAll();
    expect(seenSignal!.aborted).toBe(true);
    release({ ok: false, retryable: true, reason: 'network' });
    await q.flush();
    expect(await store.list()).toEqual([]);
  });

  it('discard() while uploading aborts the upload and removes the record', async () => {
    const store = new MemoryVoiceStore();
    let seen: AbortSignal | null = null;
    let release!: (o: SendOutcome) => void;
    const q = new VoiceSendQueue({
      store, currentUserId: () => 'u1', isOnline: () => true, schedule: () => () => {},
      send: (_r, s) => { seen = s; return new Promise<SendOutcome>((res) => { release = res; }); },
    });
    const id = await q.enqueue(recording(), target);
    await vi.waitFor(() => expect(seen).not.toBeNull());
    await q.discard(id);
    expect(seen!.aborted).toBe(true);
    release({ ok: false, retryable: false, reason: 'aborted' });
    await q.flush();
    expect(await store.list()).toEqual([]);
  });

  it('concurrent flush() calls share one run (no double send)', async () => {
    const h = makeQueue({ online: false });
    await h.q.enqueue(recording(), target);
    h.setOnline(true);
    await Promise.all([h.q.flush(), h.q.flush(), h.q.flush()]);
    expect(h.sent).toHaveLength(1);
  });

  it('notifies on change and uses the default id/timer helpers', async () => {
    const onChange = vi.fn();
    const q = new VoiceSendQueue({ store: new MemoryVoiceStore(), currentUserId: () => 'u1', isOnline: () => false, send: async () => ({ ok: true }), onChange });
    const id = await q.enqueue(recording(), target);
    expect(id).toMatch(/\S+/);
    expect(onChange).toHaveBeenCalled();
    await q.purgeAll();
  });
});

describe('IndexedDbVoiceStore', () => {
  it('is unavailable without IndexedDB and rejects instead of hanging', async () => {
    await expect(new IndexedDbVoiceStore(undefined).list()).rejects.toThrow('IndexedDB unavailable');
  });

  it('stores, reads, lists, removes and clears through the IDB API', async () => {
    const data = new Map<string, unknown>();
    const mkReq = <T>(value: T) => {
      const req = { result: value } as { result: T; onsuccess?: () => void };
      return req;
    };
    const objectStore = {
      put: (v: { id: string }) => { data.set(v.id, v); return mkReq(undefined); },
      get: (id: string) => mkReq(data.get(id)),
      getAll: () => mkReq([...data.values()]),
      delete: (id: string) => { data.delete(id); return mkReq(undefined); },
      clear: () => { data.clear(); return mkReq(undefined); },
    };
    const db = {
      createObjectStore: vi.fn(),
      transaction: () => {
        const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error?: unknown; objectStore: () => typeof objectStore } = { objectStore: () => objectStore };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    };
    const factory = {
      open: () => {
        const req: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void; error?: unknown } = { result: db };
        queueMicrotask(() => { req.onupgradeneeded?.(); req.onsuccess?.(); });
        return req;
      },
    } as unknown as IDBFactory;
    const s = new IndexedDbVoiceStore(factory);
    const rec = { id: 'a', userId: 'u1' } as PendingVoice;
    await s.put(rec);
    expect(await s.get('a')).toBe(rec);
    expect(await s.get('zzz')).toBeNull();
    expect(await s.list()).toEqual([rec]);
    await s.remove('a');
    expect(await s.list()).toEqual([]);
    await s.put(rec); await s.clear();
    expect(await s.list()).toEqual([]);
    expect(db.createObjectStore).toHaveBeenCalledWith('pending', { keyPath: 'id' });
  });

  it('surfaces an open failure and allows a later retry', async () => {
    let attempts = 0;
    const factory = {
      open: () => {
        attempts += 1;
        const req: { onerror?: () => void; error?: unknown } = { error: new Error('blocked') };
        queueMicrotask(() => req.onerror?.());
        return req;
      },
    } as unknown as IDBFactory;
    const s = new IndexedDbVoiceStore(factory);
    await expect(s.list()).rejects.toThrow('blocked');
    await expect(s.list()).rejects.toThrow('blocked');
    expect(attempts).toBe(2);
  });
});

// ── sender ──────────────────────────────────────────────────────────────────
describe('voice sender', () => {
  const record = (over: Partial<PendingVoice> = {}): PendingVoice => ({
    id: 'i', ackId: 'vm-i', userId: 'u1', channelId: 'c1', serverId: 's1', mime: 'audio/webm', durationSec: 3,
    bars: [0, 128, 255], blob: new Blob(['a'], { type: 'audio/webm' }), createdAt: 1, attempts: 1, state: 'sending', nextAttemptAt: 0, ...over,
  });

  it('classifies statuses', () => {
    for (const s of [408, 425, 429, 500, 502, 503, 599]) expect(isRetryableStatus(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 409, 413, 415, 200]) expect(isRetryableStatus(s)).toBe(false);
  });

  it('builds the multipart form the route expects', () => {
    const fd = buildVoiceForm(record());
    expect(fd.get('channelId')).toBe('c1');
    expect(fd.get('serverId')).toBe('s1');
    expect(fd.get('duration')).toBe('3');
    expect(fd.get('ackId')).toBe('vm-i');
    expect(fd.get('waveform')).toBe('0,128,255');
    const file = fd.get('audio') as File;
    expect(file.type).toBe('audio/webm');
    expect(file.name).toBe('voice.webm');
    const ogg = buildVoiceForm(record({ mime: 'audio/ogg', bars: [], blob: new Blob(['a'], { type: 'audio/ogg' }) }));
    expect((ogg.get('audio') as File).name).toBe('voice.ogg');
    expect(ogg.has('waveform')).toBe(false);
  });

  it('maps responses and failures to outcomes, posting to the voice endpoint', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const mk = (res: Response | Error) => makeVoiceSender(async (u, i) => { calls.push([u, i]); if (res instanceof Error) throw res; return res; }, () => 'https://x');
    const sig = new AbortController().signal;
    expect(await mk(new Response('{}', { status: 200 }))(record(), sig)).toEqual({ ok: true });
    expect(calls[0][0]).toBe('https://x/api/voice-messages');
    expect(calls[0][1]?.method).toBe('POST');
    expect(await mk(new Response('', { status: 503 }))(record(), sig)).toEqual({ ok: false, retryable: true, status: 503, reason: 'http_503' });
    expect(await mk(new Response('', { status: 403 }))(record(), sig)).toEqual({ ok: false, retryable: false, status: 403, reason: 'http_403' });
    expect(await mk(new TypeError('Failed to fetch'))(record(), sig)).toEqual({ ok: false, retryable: true, reason: 'network' });
    expect(await mk(Object.assign(new Error('x'), { name: 'AbortError' }))(record(), sig)).toEqual({ ok: false, retryable: false, reason: 'aborted' });
  });
});
