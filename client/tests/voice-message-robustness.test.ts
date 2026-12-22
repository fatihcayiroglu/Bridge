// P8-07: failure paths found in review — a page that died mid-upload, a failing local store, and a recorder
// that fails on its own while recording.
import { describe, it, expect, vi } from 'vitest';
import { MemoryVoiceStore, VoiceSendQueue, type PendingVoice, type SendOutcome, type VoiceStore } from '../js/core/voice/voice-queue.ts';
import { VoiceRecorder, VoiceRecorderError, type RecorderEnv } from '../js/core/voice/voice-recorder.ts';
import { VoiceController, type VoiceControllerDeps } from '../js/core/voice/voice-controller.ts';

const recording = () => ({ blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm' as const, durationMs: 2000, durationSec: 2, bars: [1] });
const target = { channelId: 'c1', serverId: 's1' };

describe('queue: a record left `sending` by a dead page is sent again', () => {
  it('requeues it at the next flush and uploads it with the same ackId', async () => {
    const store = new MemoryVoiceStore();
    const stale: PendingVoice = {
      id: 'old', ackId: 'vm-old', userId: 'u1', channelId: 'c1', serverId: 's1', mime: 'audio/webm', durationSec: 2, bars: [1],
      blob: new Blob(['x']), createdAt: 1, attempts: 1, state: 'sending', nextAttemptAt: 0,
    };
    await store.put(stale);
    const sent: string[] = [];
    const q = new VoiceSendQueue({
      store, currentUserId: () => 'u1', isOnline: () => true, schedule: () => () => {},
      send: async (r) => { sent.push(r.ackId); return { ok: true } as SendOutcome; },
    });
    await q.flush();
    expect(sent).toEqual(['vm-old']);
    expect(await store.list()).toEqual([]);
  });

  it("never touches another user's stale record, and does nothing when signed out", async () => {
    const store = new MemoryVoiceStore();
    await store.put({ id: 'o', ackId: 'vm-o', userId: 'other', channelId: 'c', serverId: 's', mime: 'audio/webm', durationSec: 1, bars: [], blob: new Blob(['x']), createdAt: 1, attempts: 1, state: 'sending', nextAttemptAt: 0 });
    let user: string | null = 'u1';
    const send = vi.fn(async () => ({ ok: true }) as SendOutcome);
    const q = new VoiceSendQueue({ store, currentUserId: () => user, isOnline: () => true, schedule: () => () => {}, send });
    await q.flush();
    user = null;
    await q.flush();
    expect(send).not.toHaveBeenCalled();
    expect((await store.get('o'))!.state).toBe('sending');
  });
});

describe('queue: a failing local store is reported, not thrown into the page', () => {
  it('flush resolves and reports through onError; the next flush works once the store recovers', async () => {
    const inner = new MemoryVoiceStore();
    let broken = true;
    const store: VoiceStore = {
      put: (r) => inner.put(r), get: (id) => inner.get(id), remove: (id) => inner.remove(id), clear: () => inner.clear(),
      list: async () => { if (broken) throw new Error('IDB blocked'); return inner.list(); },
    };
    const onError = vi.fn();
    const send = vi.fn(async () => ({ ok: true }) as SendOutcome);
    const q = new VoiceSendQueue({ store, currentUserId: () => 'u1', isOnline: () => true, schedule: () => () => {}, send, onError });
    await inner.put({ id: 'a', ackId: 'vm-a', userId: 'u1', channelId: 'c', serverId: 's', mime: 'audio/webm', durationSec: 1, bars: [], blob: new Blob(['x']), createdAt: 1, attempts: 0, state: 'queued', nextAttemptAt: 0 });
    await expect(q.flush()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    broken = false;
    await q.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('works without an onError handler', async () => {
    const store: VoiceStore = { put: async () => {}, get: async () => null, remove: async () => {}, clear: async () => {}, list: async () => { throw new Error('x'); } };
    const q = new VoiceSendQueue({ store, currentUserId: () => 'u1', isOnline: () => true, schedule: () => () => {}, send: async () => ({ ok: true }) });
    await expect(q.flush()).resolves.toBeUndefined();
  });
});

describe('recorder: an error raised by the recording device', () => {
  function env() {
    const tracks = [{ stop: vi.fn() }];
    const made: Array<{ onerror: ((e: unknown) => void) | null; state: string }> = [];
    const e: RecorderEnv = {
      isTypeSupported: (m) => m === 'audio/webm;codecs=opus',
      getUserMedia: async () => ({ getTracks: () => tracks }),
      createRecorder: () => {
        const r = { state: 'inactive', ondataavailable: null, onstop: null as (() => void) | null, onerror: null as ((e: unknown) => void) | null, start() { this.state = 'recording'; }, stop() { this.state = 'inactive'; this.onstop?.(); } };
        made.push(r);
        return r;
      },
      createMeter: () => null,
      now: () => 1000,
    };
    return { e, tracks, made };
  }

  it('releases the microphone and tells the owner (once), and a late error after cancel is ignored', async () => {
    const h = env();
    const onAbort = vi.fn();
    const rec = new VoiceRecorder({ env: h.e, onAbort });
    await rec.start();
    h.made[0].onerror?.(new Error('device lost'));
    expect(rec.state).toBe('idle');
    expect(h.tracks[0].stop).toHaveBeenCalled();
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onAbort.mock.calls[0][0]).toBeInstanceOf(VoiceRecorderError);

    const h2 = env();
    const onAbort2 = vi.fn();
    const rec2 = new VoiceRecorder({ env: h2.e, onAbort: onAbort2 });
    await rec2.start();
    rec2.cancel();
    h2.made[0].onerror?.(new Error('late'));
    expect(onAbort2).not.toHaveBeenCalled();
  });

  it('works without an onAbort handler', async () => {
    const h = env();
    const rec = new VoiceRecorder({ env: h.e });
    await rec.start();
    expect(() => h.made[0].onerror?.(new Error('x'))).not.toThrow();
    expect(rec.state).toBe('idle');
  });
});

describe('controller: a recorder that fails by itself is shown, not left "recording"', () => {
  it('moves to idle with an error the UI can word', async () => {
    let options!: { onAbort?: (e: VoiceRecorderError) => void };
    const store = new MemoryVoiceStore();
    const queue = new VoiceSendQueue({ store, currentUserId: () => 'u1', isOnline: () => false, schedule: () => () => {}, send: async () => ({ ok: true }) });
    const deps: VoiceControllerDeps = {
      queue, isSupported: () => true, target: () => target,
      createRecorder: (o) => { options = o; return { start: async () => {}, stop: async () => recording(), cancel: () => {} } as unknown as VoiceRecorder; },
    };
    const c = new VoiceController(deps);
    await c.start();
    expect(c.getState().phase).toBe('recording');
    options.onAbort?.(new VoiceRecorderError('failed'));
    expect(c.getState()).toMatchObject({ phase: 'idle', error: 'failed' });
  });
});
