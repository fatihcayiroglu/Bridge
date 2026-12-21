// P8-07: DM voice notes and Safari (audio/mp4) on the client.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { bareMime, pickMime, VoiceRecorder, type RecorderEnv } from '../js/core/voice/voice-recorder.ts';
import { MemoryVoiceStore, VoiceSendQueue, type PendingVoice } from '../js/core/voice/voice-queue.ts';
import { buildVoiceForm, makeVoiceSender } from '../js/core/voice/voice-send.ts';
import VoiceMessagePlayer from '../js/core/voice/VoiceMessagePlayer.svelte';

vi.mock('../js/core/logger.ts', () => ({
  createLogger: () => ({ debug: vi.fn(), log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('Safari: audio/mp4', () => {
  it('maps recorder MIME types to the bare container the server accepts', () => {
    expect(bareMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(bareMime('audio/ogg;codecs=opus')).toBe('audio/ogg');
    expect(bareMime('audio/mp4')).toBe('audio/mp4');
    expect(bareMime('audio/mp4;codecs=mp4a.40.2')).toBe('audio/mp4');
    expect(bareMime('something/else')).toBe('audio/webm');
  });

  it('picks mp4 only when nothing else is supported (Safari)', () => {
    expect(pickMime((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(pickMime((m) => m === 'audio/mp4' || m === 'audio/webm')).toBe('audio/webm');
  });

  it('records an mp4 blob typed exactly audio/mp4', async () => {
    let clock = 0;
    const env: RecorderEnv = {
      isTypeSupported: (m) => m === 'audio/mp4',
      getUserMedia: async () => ({ getTracks: () => [{ stop: () => {} }] }),
      createRecorder: (_s, mime) => ({
        state: 'inactive', ondataavailable: null as ((e: { data: Blob }) => void) | null, onstop: null as (() => void) | null, onerror: null,
        start() { this.state = 'recording'; },
        stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['aac'], { type: mime }) }); this.onstop?.(); },
      }),
      createMeter: () => null,
      now: () => clock,
    };
    const rec = new VoiceRecorder({ env });
    await rec.start(); clock = 2000;
    const out = await rec.stop();
    expect(out.mime).toBe('audio/mp4');
    expect(out.blob.type).toBe('audio/mp4');
  });
});

const recording = (mime: 'audio/webm' | 'audio/mp4' = 'audio/webm') => ({ blob: new Blob(['x'], { type: mime }), mime, durationMs: 3000, durationSec: 3, bars: [1, 2] });

describe('queue + sender: DM target', () => {
  it('stores a DM record with kind and recipient, and no channel', async () => {
    const store = new MemoryVoiceStore();
    const q = new VoiceSendQueue({ store, currentUserId: () => 'me', isOnline: () => false, schedule: () => () => {}, send: async () => ({ ok: true }) });
    await q.enqueue(recording(), { dmUserId: 'bob' });
    const [r] = await store.list();
    expect(r).toMatchObject({ kind: 'dm', toUserId: 'bob', channelId: '', serverId: '' });
    await q.enqueue(recording(), { channelId: 'c', serverId: 's' });
    expect((await store.list()).find((x) => x.kind === 'channel')).toMatchObject({ channelId: 'c', serverId: 's' });
  });

  const base: PendingVoice = {
    id: 'i', ackId: 'vm-abcdef12', userId: 'me', channelId: '', serverId: '', mime: 'audio/webm', durationSec: 3, bars: [9],
    blob: new Blob(['a'], { type: 'audio/webm' }), createdAt: 1, attempts: 0, state: 'sending', nextAttemptAt: 0,
  };

  it('posts a DM note to /dm/:userId with clientNonce and without channel fields', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const send = makeVoiceSender(async (u, i) => { calls.push([u, i]); return new Response('{}', { status: 200 }); }, () => 'https://x');
    expect(await send({ ...base, kind: 'dm', toUserId: 'bob/../x' }, new AbortController().signal)).toEqual({ ok: true });
    expect(calls[0][0]).toBe('https://x/api/voice-messages/dm/bob%2F..%2Fx');
    const fd = calls[0][1]!.body as FormData;
    expect(fd.get('clientNonce')).toBe('vm-abcdef12');
    expect(fd.has('ackId')).toBe(false);
    expect(fd.has('channelId')).toBe(false);
    expect(fd.get('duration')).toBe('3');
  });

  it('a channel record (or an old record without kind) keeps the channel route and fields', async () => {
    const fd = buildVoiceForm({ ...base, channelId: 'c', serverId: 's' });
    expect(fd.get('ackId')).toBe('vm-abcdef12');
    expect(fd.get('channelId')).toBe('c');
    const calls: string[] = [];
    const send = makeVoiceSender(async (u) => { calls.push(u); return new Response('{}', { status: 200 }); }, () => '');
    await send({ ...base, kind: 'dm' }, new AbortController().signal);       // dm without recipient falls back safely
    expect(calls[0]).toBe('/api/voice-messages');
  });

  it('names an mp4 upload voice.m4a', () => {
    const fd = buildVoiceForm({ ...base, mime: 'audio/mp4', blob: new Blob(['a'], { type: 'audio/mp4' }) });
    expect((fd.get('audio') as File).name).toBe('voice.m4a');
  });
});

describe('player with metadata carried by the message (DM)', () => {
  afterEach(() => cleanup());

  it('uses the given waveform and duration and makes no lookup', async () => {
    const loadMeta = vi.fn();
    const { container } = render(VoiceMessagePlayer, { src: '/uploads/a.webm', messageId: 'm', waveform: btoa(String.fromCharCode(5, 6, 7)), duration: 12, loadMeta });
    await waitFor(() => expect(container.querySelectorAll('.vm-bar')).toHaveLength(3));
    expect(container.querySelector('[role="slider"]')!.getAttribute('aria-valuemax')).toBe('12');
    expect(loadMeta).not.toHaveBeenCalled();
  });

  it('a DM note without a waveform shows the flat placeholder; a bad duration reads as unknown', async () => {
    const { container } = render(VoiceMessagePlayer, { src: '/uploads/a.webm', waveform: null, duration: -4 });
    await waitFor(() => expect(container.querySelector('[role="slider"]')!.getAttribute('data-has-waveform')).toBe('false'));
    expect(container.querySelector('[role="slider"]')!.getAttribute('aria-valuemax')).toBe('0');
  });
});
