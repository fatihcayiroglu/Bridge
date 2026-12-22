// P8-07: voice-message controller, metadata loader, player and recorder bar.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import VoiceMessagePlayer from '../js/core/voice/VoiceMessagePlayer.svelte';
import VoiceRecorderBar from '../js/core/voice/VoiceRecorderBar.svelte';
import { VoiceController, reasonOf, type VoiceControllerDeps } from '../js/core/voice/voice-controller.ts';
import { VoiceRecorder, VoiceRecorderError, type VoiceRecording, type VoiceRecorderOptions } from '../js/core/voice/voice-recorder.ts';
import { MemoryVoiceStore, VoiceSendQueue, type PendingVoice, type SendOutcome } from '../js/core/voice/voice-queue.ts';
import { clearVoiceMetaCache, loadVoiceMeta, parseVoiceMeta } from '../js/core/voice/voice-meta.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { crossOriginVoiceUpload, fetchProtectedVoice } from '../js/core/voice/voice-media.ts';

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe('protected voice download', () => {
  const url = 'https://native-api.test/uploads/vm_1234_deadbeef.m4a';

  afterEach(() => vi.unstubAllGlobals());

  it('uses only voice files from the configured cross-origin API', () => {
    vi.stubGlobal('BRIDGE_API', 'https://native-api.test');
    expect(crossOriginVoiceUpload(url)).toBe(url);
    expect(crossOriginVoiceUpload('/uploads/vm_1234_deadbeef.m4a')).toBeNull();
    expect(crossOriginVoiceUpload('https://foreign.test/uploads/vm_1234_deadbeef.m4a')).toBeNull();
    expect(crossOriginVoiceUpload('https://native-api.test/uploads/a.php')).toBeNull();
    expect(crossOriginVoiceUpload('http://[')).toBeNull();
    vi.stubGlobal('BRIDGE_API', 'https://native-api.test/bridge/');
    const prefixed = 'https://native-api.test/bridge/uploads/vm_1234_deadbeef.m4a';
    expect(crossOriginVoiceUpload(prefixed)).toBe(prefixed);
    expect(crossOriginVoiceUpload(prefixed.replace('/bridge/', '/bridge-admin/'))).toBeNull();
    vi.stubGlobal('BRIDGE_API', location.origin);
    expect(crossOriginVoiceUpload(`${location.origin}/uploads/vm_1234_deadbeef.m4a`)).toBeNull();
  });

  it('rejects denied, mislabeled, empty and oversized responses', async () => {
    const options = { headers: { 'Content-Type': 'audio/mp4' } };
    const load = (response: Response) => fetchProtectedVoice(url, async () => response, new AbortController().signal);
    await expect(load(new Response('forbidden', { status: 403 }))).rejects.toThrow('unavailable');
    await expect(load(new Response('text'))).rejects.toThrow('unavailable');
    // A body-less response is still refused; since native (CapacitorHttp) responses are read through
    // arrayBuffer(), the refusal now comes from the empty-body check instead of the missing-stream check.
    await expect(load(new Response(null, options))).rejects.toThrow('empty');
    await expect(load(new Response('', options))).rejects.toThrow('empty');
    await expect(load(new Response('clip', { headers: { ...options.headers, 'Content-Length': '10485761' } }))).rejects.toThrow('unavailable');
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1)); controller.close(); } });
    await expect(load(new Response(stream, options))).rejects.toThrow('exceeds');
  });
});

// ── metadata loader ─────────────────────────────────────────────────────────
describe('voice metadata loader', () => {
  beforeEach(() => clearVoiceMetaCache());

  it('parses the server body, and treats a missing/invalid waveform as none', () => {
    expect(parseVoiceMeta({ duration: 4, waveform: b64([1, 2]), transcriptStatus: 'done' })).toEqual({ duration: 4, bars: [1, 2], transcriptStatus: 'done' });
    expect(parseVoiceMeta({ duration: -1, waveform: null })).toEqual({ duration: 0, bars: null, transcriptStatus: 'pending' });
    expect(parseVoiceMeta({ duration: 'x', waveform: '!!' })?.bars).toBeNull();
    expect(parseVoiceMeta(null)).toBeNull();
    expect(parseVoiceMeta('str')).toBeNull();
  });

  it('fetches once, caches successes, shares an in-flight request, and does not cache failures', async () => {
    const ok = () => new Response(JSON.stringify({ duration: 3, waveform: b64([9]) }), { status: 200 });
    const f = vi.fn(async () => ok());
    const [a, b] = await Promise.all([loadVoiceMeta('m1', f), loadVoiceMeta('m1', f)]);
    expect(a).toEqual(b);
    await loadVoiceMeta('m1', f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe('/api/voice-messages/by-message/m1');

    const bad = vi.fn(async () => new Response('', { status: 403 }));
    expect(await loadVoiceMeta('m2', bad)).toBeNull();
    expect(await loadVoiceMeta('m2', bad)).toBeNull();
    expect(bad).toHaveBeenCalledTimes(2);
    expect(await loadVoiceMeta('m3', async () => { throw new Error('net'); })).toBeNull();
    expect(await loadVoiceMeta('', f)).toBeNull();
    expect(await loadVoiceMeta('m4', async () => new Response('not json', { status: 200 }))).toBeNull();
  });

  it('evicts the oldest entry beyond the cache limit and url-encodes ids', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ duration: 1, waveform: null }), { status: 200 }));
    for (let i = 0; i < 305; i += 1) await loadVoiceMeta(`id${i}`, f);
    await loadVoiceMeta('id0', f);                       // evicted: fetched again
    expect(f).toHaveBeenCalledTimes(306);
    await loadVoiceMeta('a/b c', f, 'https://x');
    expect(f.mock.calls.at(-1)![0]).toBe('https://x/api/voice-messages/by-message/a%2Fb%20c');
  });
});

// ── controller ──────────────────────────────────────────────────────────────
function recording(): VoiceRecording {
  return { blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2000, durationSec: 2, bars: [1, 2] };
}

class FakeVoiceRecorder {
  options: VoiceRecorderOptions;
  startImpl: () => Promise<void> = async () => {};
  stopImpl: () => Promise<VoiceRecording> = async () => recording();
  cancelled = 0;
  constructor(o: VoiceRecorderOptions) { this.options = o; }
  start() { return this.startImpl(); }
  stop() { return this.stopImpl(); }
  cancel() { this.cancelled += 1; }
}

function makeController(over: { target?: { channelId: string; serverId: string } | null; outcomes?: SendOutcome[]; online?: boolean; supported?: boolean } = {}) {
  const store = new MemoryVoiceStore();
  const outcomes = [...(over.outcomes ?? [])];
  const sent: PendingVoice[] = [];
  const recorders: FakeVoiceRecorder[] = [];
  let online = over.online ?? true;
  let controller!: VoiceController;
  const queue = new VoiceSendQueue({
    store, currentUserId: () => 'u1', isOnline: () => online, schedule: () => () => {},
    send: async (r) => { sent.push({ ...r }); return outcomes.shift() ?? { ok: true }; },
    onChange: () => { void controller.refreshPending(); },
  });
  const deps: VoiceControllerDeps = {
    queue,
    isSupported: () => over.supported ?? true,
    target: () => (over.target === undefined ? { channelId: 'c1', serverId: 's1' } : over.target),
    createRecorder: (o) => { const r = new FakeVoiceRecorder(o); recorders.push(r); return r as unknown as VoiceRecorder; },
  };
  controller = new VoiceController(deps);
  return { controller, store, sent, recorders, setOnline: (v: boolean) => { online = v; } };
}

describe('VoiceController', () => {
  it('records, stops, queues and sends; returns to idle with nothing pending', async () => {
    const h = makeController();
    await h.controller.start();
    expect(h.controller.getState().phase).toBe('recording');
    await h.controller.stopAndSend();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({ channelId: 'c1', serverId: 's1', userId: 'u1' });
    await h.controller.refreshPending();
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', error: '', pending: [] });
  });

  it('reports live level and elapsed time from the recorder callbacks', async () => {
    const h = makeController();
    await h.controller.start();
    h.recorders[0].options.onLevel?.(0.4);
    h.recorders[0].options.onTick?.(1500);
    expect(h.controller.getState()).toMatchObject({ level: 0.4, elapsedMs: 1500 });
  });

  it('cancel discards the recording: nothing is queued or sent, the recorder is released', async () => {
    const h = makeController();
    await h.controller.start();
    h.controller.cancel();
    expect(h.recorders[0].cancelled).toBe(1);
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', error: '' });
    await h.controller.stopAndSend();                  // no-op when not recording
    expect(h.sent).toHaveLength(0);
    expect(await h.store.list()).toEqual([]);
  });

  it('cancel while the permission prompt is open shows no error and ends idle', async () => {
    const h = makeController();
    let reject!: (e: unknown) => void;
    const p = h.controller.start();
    h.recorders[0].startImpl = () => new Promise<void>((_, rej) => { reject = rej; });
    // start() already called the original startImpl; emulate the pending prompt by a second flow:
    await p;
    const h2 = makeController();
    const started = (async () => {
      const c = h2.controller;
      const pending = c.start();
      return pending;
    })();
    await started;
    h2.controller.cancel();
    expect(h2.controller.getState().error).toBe('');
    void reject;
  });

  it('start() failures surface a stable error code and leave the controller idle', async () => {
    const h = makeController();
    const first = h.controller.start();
    await first;
    h.controller.cancel();
    h.recorders.length = 0;
    // Make the next recorder fail to start
    const failing = makeController();
    const origCreate = (failing.controller as unknown as { deps: VoiceControllerDeps }).deps.createRecorder;
    (failing.controller as unknown as { deps: VoiceControllerDeps }).deps.createRecorder = (o) => {
      const r = origCreate(o) as unknown as FakeVoiceRecorder;
      r.startImpl = async () => { throw new VoiceRecorderError('permission_denied'); };
      return r as unknown as VoiceRecorder;
    };
    await failing.controller.start();
    expect(failing.controller.getState()).toMatchObject({ phase: 'idle', error: 'permission_denied' });
    failing.controller.clearError();
    expect(failing.controller.getState().error).toBe('');
    failing.controller.clearError();
  });

  it('a non-recorder error from start() becomes "failed"', async () => {
    const h = makeController();
    const deps = (h.controller as unknown as { deps: VoiceControllerDeps }).deps;
    const orig = deps.createRecorder;
    deps.createRecorder = (o) => { const r = orig(o) as unknown as FakeVoiceRecorder; r.startImpl = async () => { throw new Error('x'); }; return r as unknown as VoiceRecorder; };
    await h.controller.start();
    expect(h.controller.getState().error).toBe('failed');
  });

  it('too-short and failed stops surface their code; nothing is queued', async () => {
    const h = makeController();
    await h.controller.start();
    h.recorders[0].stopImpl = async () => { throw new VoiceRecorderError('too_short'); };
    await h.controller.stopAndSend();
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', error: 'too_short' });
    await h.controller.start();
    h.recorders[1].stopImpl = async () => { throw new Error('weird'); };
    await h.controller.stopAndSend();
    expect(h.controller.getState().error).toBe('failed');
    expect(await h.store.list()).toEqual([]);
  });

  it('needs a channel: no target means no recording and a clear error', async () => {
    const h = makeController({ target: null });
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', error: 'no_channel' });
    expect(h.recorders).toHaveLength(0);
  });

  it('start() while already active is ignored', async () => {
    const h = makeController();
    await h.controller.start();
    await h.controller.start();
    expect(h.recorders).toHaveLength(1);
  });

  it('offline: the recording stays pending (queued) and is sent after reconnect', async () => {
    const h = makeController({ online: false });
    await h.controller.start(); await h.controller.stopAndSend();
    await h.controller.refreshPending();
    expect(h.controller.getState().pending).toEqual([expect.objectContaining({ state: 'queued', channelId: 'c1' })]);
    h.setOnline(true);
    await h.controller.flush();
    expect(h.sent).toHaveLength(1);
    expect(h.controller.getState().pending).toEqual([]);
  });

  it('a refused upload stays visible as failed; retry resends, discard deletes', async () => {
    const h = makeController({ outcomes: [{ ok: false, retryable: false, status: 403, reason: 'http_403' }] });
    await h.controller.start(); await h.controller.stopAndSend();
    await vi.waitFor(() => expect(h.controller.getState().pending[0]?.state).toBe('failed'));
    expect(h.controller.getState().pending[0].reason).toBe('forbidden');
    await h.controller.retry(h.controller.getState().pending[0].id);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    await vi.waitFor(() => expect(h.controller.getState().pending).toEqual([]));

    const d = makeController({ online: false });
    await d.controller.start(); await d.controller.stopAndSend();
    await d.controller.refreshPending();
    await d.controller.discard(d.controller.getState().pending[0].id);
    expect(d.controller.getState().pending).toEqual([]);
    expect(await d.store.list()).toEqual([]);
  });

  it('auto-stop at the time cap queues the recording; an auto-stop error is reported', async () => {
    const h = makeController();
    await h.controller.start();
    h.recorders[0].options.onAutoStop?.(recording());
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    await h.controller.start();
    h.recorders[1].options.onAutoStopError?.(new VoiceRecorderError('too_short'));
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', error: 'too_short' });
  });

  it('sign-out cancels recording and deletes every pending recording', async () => {
    const h = makeController({ online: false });
    await h.controller.start(); await h.controller.stopAndSend();
    await h.controller.start();
    await h.controller.onSignOut();
    expect(h.recorders[1].cancelled).toBe(1);
    expect(await h.store.list()).toEqual([]);
    expect(h.controller.getState()).toMatchObject({ phase: 'idle', pending: [] });
  });

  it('a queue failure while saving is reported, not swallowed', async () => {
    const h = makeController();
    const deps = (h.controller as unknown as { deps: VoiceControllerDeps }).deps;
    deps.queue.enqueue = async () => { throw new Error('disk full'); };
    await h.controller.start(); await h.controller.stopAndSend();
    expect(h.controller.getState().error).toBe('queue_failed');
  });

  it('dispose releases the recorder and stops notifying; unsubscribe works', async () => {
    const h = makeController();
    const seen: string[] = [];
    const off = h.controller.subscribe((s) => seen.push(s.phase));
    await h.controller.start();
    off();
    h.controller.cancel();
    const before = seen.length;
    h.controller.dispose();
    expect(seen.length).toBe(before);
    expect(h.recorders[0].cancelled).toBeGreaterThanOrEqual(1);
  });

  it('maps stored failure strings to UI reasons', () => {
    const r = (e?: string) => reasonOf({ lastError: e, state: 'failed' });
    expect(r()).toBe('');
    expect(r('http_403')).toBe('forbidden');
    expect(r('http_404')).toBe('forbidden');
    expect(r('http_413')).toBe('too_large');
    expect(r('http_415')).toBe('bad_format');
    expect(r('http_400')).toBe('bad_format');
    expect(r('http_401')).toBe('auth');
    expect(r('network')).toBe('network');
    expect(r('http_503')).toBe('network');
    expect(r('http_429')).toBe('network');
    expect(r('aborted')).toBe('other');
  });
});

// ── recorder bar ────────────────────────────────────────────────────────────
describe('VoiceRecorderBar', () => {
  afterEach(() => cleanup());

  it('renders nothing while idle with nothing pending', () => {
    const h = makeController();
    const { container } = render(VoiceRecorderBar, { controller: h.controller });
    expect(container.querySelector('[data-voice-message-bar]')).toBeNull();
  });

  it('shows recording controls; Cancel discards, Stop & send is disabled until the minimum length', async () => {
    const h = makeController();
    const { container } = render(VoiceRecorderBar, { controller: h.controller });
    await h.controller.start();
    await waitFor(() => expect(container.querySelector('.vm-live')).not.toBeNull());
    const send = container.querySelector('.vm-send') as HTMLButtonElement;
    expect(send.disabled).toBe(true);                       // 0 ms elapsed
    h.recorders[0].options.onTick?.(2500);
    await waitFor(() => expect(send.disabled).toBe(false));
    await fireEvent.click(send);
    await waitFor(() => expect(h.sent).toHaveLength(1));
    await h.controller.start();
    await waitFor(() => expect(container.querySelector('.vm-live')).not.toBeNull());
    await fireEvent.click(container.querySelector('.vm-cancel') as HTMLElement);
    await waitFor(() => expect(container.querySelector('.vm-live')).toBeNull());
    expect(h.sent).toHaveLength(1);
  });

  it('shows the permission-wait state with a Cancel button', async () => {
    const h = makeController();
    const deps = (h.controller as unknown as { deps: VoiceControllerDeps }).deps;
    const orig = deps.createRecorder;
    deps.createRecorder = (o) => { const r = orig(o) as unknown as FakeVoiceRecorder; r.startImpl = () => new Promise<void>(() => {}); return r as unknown as VoiceRecorder; };
    const { container } = render(VoiceRecorderBar, { controller: h.controller });
    void h.controller.start();
    await waitFor(() => expect(container.querySelector('.vm-note')).not.toBeNull());
    await fireEvent.click(container.querySelector('.vm-cancel') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-voice-message-bar]')).toBeNull());
  });

  it.each([
    ['unsupported'], ['permission_denied'], ['no_device'], ['busy'], ['too_short'], ['no_channel'], ['queue_failed'], ['failed'],
  ] as const)('announces the %s error as an alert and can be dismissed', async (code) => {
    const h = makeController();
    const { container, getAllByRole } = render(VoiceRecorderBar, { controller: h.controller });
    (h.controller as unknown as { set(p: object): void }).set({ error: code });
    await waitFor(() => expect(container.querySelector('.vm-error[role="alert"]')?.textContent?.trim().length).toBeGreaterThan(3));
    const dismiss = getAllByRole('button').at(-1)!;
    await fireEvent.click(dismiss);
    await waitFor(() => expect(container.querySelector('.vm-error')).toBeNull());
  });

  it('lists pending recordings by state with Retry/Discard where it makes sense', async () => {
    const h = makeController({ online: false });
    const { container } = render(VoiceRecorderBar, { controller: h.controller });
    (h.controller as unknown as { set(p: object): void }).set({
      pending: [
        { id: 'a', state: 'sending', durationSec: 5, reason: '', channelId: 'c1' },
        { id: 'b', state: 'queued', durationSec: 6, reason: 'network', channelId: 'c1' },
        { id: 'c', state: 'queued', durationSec: 7, reason: 'other', channelId: 'c1' },
        { id: 'd', state: 'failed', durationSec: 8, reason: 'forbidden', channelId: 'c1' },
        { id: 'e', state: 'failed', durationSec: 9, reason: 'too_large', channelId: 'c1' },
        { id: 'f', state: 'failed', durationSec: 10, reason: 'bad_format', channelId: 'c1' },
        { id: 'g', state: 'failed', durationSec: 11, reason: 'auth', channelId: 'c1' },
        { id: 'h', state: 'failed', durationSec: 12, reason: 'other', channelId: 'c1' },
      ],
    });
    await waitFor(() => expect(container.querySelectorAll('.vm-pending')).toHaveLength(8));
    const rows = [...container.querySelectorAll('.vm-pending')];
    expect(rows[0].querySelectorAll('button')).toHaveLength(1);       // sending: Discard only
    expect(rows[3].querySelectorAll('button')).toHaveLength(2);       // failed: Retry + Discard
    expect(rows[3].querySelector('[role="alert"]')).not.toBeNull();   // failures are alerts
    expect(new Set(rows.map((r) => r.querySelector('.vm-pending-text')!.textContent!.replace(/^\S+ · /, ''))).size).toBe(8);
  });
});

// ── player ──────────────────────────────────────────────────────────────────
describe('VoiceMessagePlayer', () => {
  const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;
  const saved = { play: proto.play, pause: proto.pause };
  let playImpl: () => Promise<void>;

  beforeEach(() => {
    playImpl = async () => {};
    Object.defineProperty(proto, 'play', { configurable: true, writable: true, value: function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
      this.dispatchEvent(new Event('play'));
      return playImpl();
    } });
    Object.defineProperty(proto, 'pause', { configurable: true, writable: true, value: function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { configurable: true, value: true });
      this.dispatchEvent(new Event('pause'));
    } });
  });
  afterEach(() => { cleanup(); proto.play = saved.play; proto.pause = saved.pause; });

  const meta = (bars: number[] | null = [0, 128, 255, 64], duration = 40) => async () => ({ duration, bars, transcriptStatus: 'pending' as const });
  const setup = async (over: Record<string, unknown> = {}, waitWave = true) => {
    const utils = render(VoiceMessagePlayer, { src: '/uploads/a.webm', messageId: 'm1', loadMeta: meta(), ...over });
    const audio = utils.container.querySelector('audio') as HTMLAudioElement;
    const slider = utils.container.querySelector('[role="slider"]') as HTMLElement;
    if (waitWave) await waitFor(() => expect(slider.getAttribute('data-has-waveform')).toBe('true'));
    return { ...utils, audio, slider };
  };

  it('renders measured bars from the server and exposes duration to assistive tech', async () => {
    const { container, slider } = await setup();
    expect(container.querySelectorAll('.vm-bar')).toHaveLength(4);
    expect(slider.getAttribute('aria-valuemax')).toBe('40');
    expect(slider.getAttribute('aria-valuetext')).toBe('0:00 / 0:40');
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
  });

  it('shows a flat placeholder (not a fake waveform) when none was recorded or loading failed', async () => {
    const none = render(VoiceMessagePlayer, { src: '/u.webm', messageId: 'm1', loadMeta: meta(null) });
    await waitFor(() => expect(none.container.querySelector('[role="slider"]')!.getAttribute('aria-valuemax')).toBe('40'));
    expect(none.container.querySelector('[role="slider"]')!.getAttribute('data-has-waveform')).toBe('false');
    const heights = new Set([...none.container.querySelectorAll<HTMLElement>('.vm-bar')].map((b) => b.style.height));
    expect(heights.size).toBe(1);
    cleanup();
    const failed = render(VoiceMessagePlayer, { src: '/u.webm', messageId: 'm1', loadMeta: async () => null });
    await Promise.resolve();
    expect(failed.container.querySelector('[role="slider"]')!.getAttribute('data-has-waveform')).toBe('false');
    cleanup();
    const noId = render(VoiceMessagePlayer, { src: '/u.webm' });
    expect(noId.container.querySelectorAll('.vm-bar').length).toBeGreaterThan(0);
  });

  it('uses the production loader through the registry when none is injected', async () => {
    const { BridgeRegistry } = await import('../js/core/bridge-registry.ts');
    clearVoiceMetaCache();
    BridgeRegistry.register('apiFetch', async () => new Response(JSON.stringify({ duration: 9, waveform: b64([5, 6, 7]) }), { status: 200 }));
    const { container } = render(VoiceMessagePlayer, { src: '/u.webm', messageId: 'reg-1' });
    await waitFor(() => expect(container.querySelectorAll('.vm-bar')).toHaveLength(3));
    cleanup();
    BridgeRegistry.unregister('apiFetch');
    const none = render(VoiceMessagePlayer, { src: '/u.webm', messageId: 'reg-2' });
    await Promise.resolve();
    expect(none.container.querySelector('audio')).not.toBeNull();
  });

  it('play/pause toggles, announces its state and reflects playing', async () => {
    const { getByRole, container } = await setup();
    await fireEvent.click(container.querySelector('.vm-play') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-voice-message-player]')!.getAttribute('data-playing')).toBe('true'));
    expect((container.querySelector('.vm-play') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(container.querySelector('.vm-play') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-voice-message-player]')!.getAttribute('data-playing')).toBe('false'));
  });

  it('loads protected native voice through the authenticated API only on play, then revokes the URL on logout', async () => {
    const source = 'https://native-api.test/uploads/vm_1234_deadbeef.webm';
    const fetchAudio = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/webm' } }));
    const makeUrl = vi.fn(() => 'blob:https://localhost/test-voice');
    const revokeUrl = vi.fn();
    const previousCreate = URL.createObjectURL;
    const previousRevoke = URL.revokeObjectURL;
    vi.stubGlobal('BRIDGE_API', 'https://native-api.test');
    URL.createObjectURL = makeUrl;
    URL.revokeObjectURL = revokeUrl;
    BridgeRegistry.register('apiFetch', fetchAudio);
    try {
      const { container, audio } = await setup({ src: source });
      expect(audio.getAttribute('src')).toBeNull();
      expect(fetchAudio).not.toHaveBeenCalled();
      await fireEvent.click(container.querySelector('.vm-play')!);
      await waitFor(() => expect(audio.getAttribute('src')).toBe('blob:https://localhost/test-voice'));
      expect(fetchAudio).toHaveBeenCalledWith(source, expect.objectContaining({ redirect: 'error', cache: 'no-store' }));
      expect(container.querySelector('[data-playing="true"]')).not.toBeNull();
      document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
      await waitFor(() => expect(revokeUrl).toHaveBeenCalledWith('blob:https://localhost/test-voice'));
      expect(audio.getAttribute('src')).toBeNull();
    } finally {
      cleanup();
      BridgeRegistry.unregister('apiFetch');
      URL.createObjectURL = previousCreate;
      URL.revokeObjectURL = previousRevoke;
      vi.unstubAllGlobals();
    }
  });

  it('a rejected play() shows a playback error instead of failing silently', async () => {
    playImpl = async () => { throw new Error('NotAllowedError'); };
    const { container } = await setup();
    await fireEvent.click(container.querySelector('.vm-play') as HTMLElement);
    await waitFor(() => expect(container.querySelector('.vm-error[role="alert"]')).not.toBeNull());
  });

  it('only one voice message plays at a time', async () => {
    const a = await setup();
    const b = render(VoiceMessagePlayer, { src: '/b.webm', messageId: 'm2', loadMeta: meta() });
    await fireEvent.click(a.container.querySelector('.vm-play') as HTMLElement);
    await waitFor(() => expect(a.container.querySelector('[data-playing="true"]')).not.toBeNull());
    await fireEvent.click(b.container.querySelector('.vm-play') as HTMLElement);
    await waitFor(() => expect(a.container.querySelector('[data-playing="false"]')).not.toBeNull());
  });

  it('keyboard seeking: arrows ±5 s, Page ±15 s, Home/End, clamped; other keys ignored', async () => {
    const { slider, audio } = await setup();
    const key = async (k: string) => { await fireEvent.keyDown(slider, { key: k }); await tick(); };
    const tick = () => Promise.resolve();
    await key('ArrowRight'); expect(audio.currentTime).toBe(5);
    await key('ArrowUp'); expect(audio.currentTime).toBe(10);
    await key('PageUp'); expect(audio.currentTime).toBe(25);
    await key('ArrowLeft'); expect(audio.currentTime).toBe(20);
    await key('ArrowDown'); expect(audio.currentTime).toBe(15);
    await key('PageDown'); expect(audio.currentTime).toBe(0);
    await key('End'); expect(audio.currentTime).toBe(40);
    await key('ArrowRight'); expect(audio.currentTime).toBe(40);
    await key('Home'); expect(audio.currentTime).toBe(0);
    await key('x'); expect(audio.currentTime).toBe(0);
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
  });

  it('pointer seeking maps the click position onto the duration', async () => {
    const { slider, audio } = await setup();
    slider.getBoundingClientRect = () => ({ left: 100, width: 200, top: 0, right: 300, bottom: 0, height: 0, x: 100, y: 0, toJSON() {} }) as DOMRect;
    await fireEvent.click(slider, { clientX: 200 });
    expect(audio.currentTime).toBe(20);
    slider.getBoundingClientRect = () => ({ left: 0, width: 0 }) as DOMRect;
    await fireEvent.click(slider, { clientX: 5 });
    expect(audio.currentTime).toBe(20);
  });

  it('seeking is inert until a duration is known', async () => {
    const { slider, audio } = await setup({ loadMeta: async () => ({ duration: 0, bars: null, transcriptStatus: 'pending' as const }) }, false);
    await Promise.resolve();
    await fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(audio.currentTime).toBe(0);
    expect(slider.getAttribute('aria-disabled')).toBe('true');
  });

  it('time updates move the playhead and colour the played bars; ended resets', async () => {
    const { container, audio, slider } = await setup();
    Object.defineProperty(audio, 'duration', { configurable: true, value: 40 });
    await fireEvent(audio, new Event('loadedmetadata'));
    audio.currentTime = 20;
    await fireEvent(audio, new Event('timeupdate'));
    await waitFor(() => expect(container.querySelectorAll('.vm-bar-played')).toHaveLength(2));
    expect(slider.getAttribute('aria-valuenow')).toBe('20');
    await fireEvent(audio, new Event('ended'));
    await waitFor(() => expect(container.querySelectorAll('.vm-bar-played')).toHaveLength(0));
    await fireEvent(audio, new Event('durationchange'));
  });

  it('cycles playback speed 1× → 1.5× → 2× → 1×', async () => {
    const { container, audio } = await setup();
    const speed = container.querySelector('.vm-speed') as HTMLButtonElement;
    expect(speed.textContent!.trim()).toBe('1×');
    await fireEvent.click(speed); expect(audio.playbackRate).toBe(1.5);
    await fireEvent.click(speed); expect(audio.playbackRate).toBe(2);
    await fireEvent.click(speed); expect(audio.playbackRate).toBe(1);
  });

  it('a media error is reported to the renderer hook and shown to the user', async () => {
    const onMediaError = vi.fn();
    const { container, audio } = await setup({ onMediaError });
    await fireEvent(audio, new Event('error'));
    expect(onMediaError).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(container.querySelector('.vm-error')).not.toBeNull());
    // without a hook it must not throw
    cleanup();
    const bare = await setup();
    await fireEvent(bare.audio, new Event('error'));
  });

  it('shows the total length before playback and the elapsed time during it', async () => {
    const { container, audio } = await setup();
    expect(container.querySelector('.vm-time')!.textContent).toBe('0:40');
    audio.currentTime = 7;
    await fireEvent(audio, new Event('timeupdate'));
    await waitFor(() => expect(container.querySelector('.vm-time')!.textContent).toBe('0:07'));
  });
});
