// P8-06 / X-P8-D — spatial voice map component: opt-in, relay protocol, mixing and cleanup.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';
import SpatialVoiceMap from '../js/core/voice/SpatialVoiceMap.svelte';
import { RADIO_LEASE_MS, RADIO_REFRESH_MS, SPATIAL_PREF_KEY, initialPoint, mixFor, type VoiceMix } from '../js/core/voice/spatial-voice.ts';
import { VOICE_OUTPUT_DEVICE_CHANGED } from '../js/core/voice-actions.ts';

class FakeSocket {
  handlers = new Map<string, Set<(p: unknown) => void>>();
  emitted: Array<[string, unknown]> = [];
  emit(event: string, payload: unknown) { this.emitted.push([event, payload]); }
  on(event: string, h: (p: unknown) => void) { if (!this.handlers.has(event)) this.handlers.set(event, new Set()); this.handlers.get(event)!.add(h); }
  off(event: string, h: (p: unknown) => void) { this.handlers.get(event)?.delete(h); }
  deliver(event: string, payload: unknown) { for (const h of this.handlers.get(event) ?? []) h(payload); }
  count() { return [...this.handlers.values()].reduce((n, s) => n + s.size, 0); }
}

class FakeRouter {
  available = true;
  attach = true;
  prepare = true;
  mixes = new Map<string, { mix: VoiceMix; volume: number }>();
  output = false;
  sinks: Array<string | null> = [];
  closed = 0;
  set(key: string, _s: MediaStream, mix: VoiceMix, volume: number) {
    if (!this.attach) { this.close(); return false; }
    this.mixes.set(key, { mix, volume });
    return true;
  }
  remove(key: string) { this.mixes.delete(key); }
  keys() { return [...this.mixes.keys()]; }
  enableOutput(on: boolean) { this.output = on; }
  async preparePlayback(id: string | null) { this.sinks.push(id); return this.prepare; }
  close() { this.closed += 1; this.output = false; this.mixes.clear(); }
}

const flush = async () => { for (let i = 0; i < 4; i += 1) { await tick(); await Promise.resolve(); } };
const SELF = 'me';
const OTHER = 'u-2';

function setup(opts: { channel?: string | null; enabled?: boolean; available?: boolean; streams?: Map<string, MediaStream> } = {}) {
  if (opts.enabled) localStorage.setItem(SPATIAL_PREF_KEY, 'on'); else localStorage.removeItem(SPATIAL_PREF_KEY);
  const socket = new FakeSocket();
  const router = new FakeRouter();
  router.available = opts.available ?? true;
  const rtc = { mediaSocket: socket as FakeSocket | undefined, currentChannelId: opts.channel === undefined ? 'ch-1' : opts.channel, selectedSpeakerId: 'spk-1' as string | null };
  const streams = opts.streams ?? new Map([['sock-2', { id: 's2' } as unknown as MediaStream], ['sock-3', { id: 's3' } as unknown as MediaStream]]);
  const ui = render(SpatialVoiceMap, {
    props: {
      getRtc: () => rtc as never,
      selfId: SELF,
      streams,
      userIdFor: (key: string) => (key === 'sock-2' ? OTHER : undefined),
      nameFor: (uid: string) => (uid === OTHER ? 'Ada' : uid),
      volumeFor: (key: string) => (key === 'sock-2' ? 0.5 : 1),
      deafened: false,
      routerFactory: () => router as never,
      rebindIntervalMs: 20,
    },
  });
  const update = async (next: { deafened?: boolean; streams?: Map<string, MediaStream> }) => { await ui.rerender(next); };
  return { ui, socket, router, rtc, update };
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { cleanup(); localStorage.removeItem(SPATIAL_PREF_KEY); localStorage.removeItem('bridge:voice:spatial-range'); });

describe('SpatialVoiceMap', () => {
  it('is off by default: nothing is sent, no map, remote voices keep the <audio> path', async () => {
    const { ui, socket, router } = setup();
    await flush();
    expect(ui.getByTestId('spatial-voice-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(ui.queryByTestId('spatial-voice-map')).toBeNull();
    expect(socket.emitted).toEqual([]);
    expect(router.mixes.size).toBe(0);
    expect(socket.count()).toBe(9); // still listening for the room lifecycle while opt-in is off
  });

  it('turning it on announces the position, asks others, mixes every stream, and remembers the choice', async () => {
    const { ui, socket, router } = setup();
    await flush();
    await fireEvent.click(ui.getByTestId('spatial-voice-toggle'));
    await flush();
    const start = initialPoint(SELF);
    expect(socket.emitted).toEqual([
      ['voice:position', { channelId: 'ch-1', x: start.x, y: start.y }],
      ['voice:position:request', { channelId: 'ch-1' }],
    ]);
    expect(localStorage.getItem(SPATIAL_PREF_KEY)).toBe('on');
    // Nobody else on the map yet: everyone centred at their own volume.
    expect(router.mixes.get('sock-2')).toEqual({ mix: { gain: 1, pan: 0 }, volume: 0.5 });
    expect(router.mixes.get('sock-3')).toEqual({ mix: { gain: 1, pan: 0 }, volume: 1 });
    expect(router.sinks).toEqual(['spk-1']);
    expect(router.output).toBe(true);

    socket.deliver('voice:position', { channelId: 'ch-1', userId: OTHER, x: start.x + 200, y: start.y });
    await flush();
    expect(router.mixes.get('sock-2')!.mix).toEqual(mixFor(start, { x: start.x + 200, y: start.y }));
    expect(router.mixes.get('sock-2')!.mix.pan).toBeGreaterThan(0);
    expect(ui.getAllByTestId('spatial-voice-peer').map((el) => el.getAttribute('title'))).toEqual(['Ada']);

    socket.deliver('voice:position:clear', { channelId: 'ch-1', userId: OTHER });
    await flush();
    expect(router.mixes.get('sock-2')!.mix).toEqual({ gain: 1, pan: 0 });
    expect(ui.queryAllByTestId('spatial-voice-peer')).toHaveLength(0);
  });

  it('ignores positions from another channel, its own echo and malformed ones; answers re-announce requests', async () => {
    const { ui, socket } = setup({ enabled: true });
    await flush();
    socket.emitted = [];
    for (const p of [
      { channelId: 'other', userId: OTHER, x: 1, y: 1 }, { channelId: 'ch-1', userId: SELF, x: 1, y: 1 },
      { channelId: 'ch-1', userId: OTHER, x: '1', y: 1 }, { channelId: 'ch-1', x: 1, y: 1 }, null,
    ]) socket.deliver('voice:position', p);
    for (const p of [null, { channelId: 'other', userId: OTHER }, { channelId: 'ch-1', userId: OTHER }]) socket.deliver('voice:position:clear', p);
    await flush();
    expect(ui.queryAllByTestId('spatial-voice-peer')).toHaveLength(0);
    socket.deliver('voice:position:request', { channelId: 'other' });
    socket.deliver('voice:position:request', null);
    expect(socket.emitted).toEqual([]);
    socket.deliver('voice:position:request', { channelId: 'ch-1' });
    expect(socket.emitted.map(([e]) => e)).toEqual(['voice:position']);
  });

  it('moves with the arrow keys (Shift for big steps), clamped to the map, throttled to the last position', async () => {
    const { ui, socket } = setup({ enabled: true });
    await flush();
    socket.emitted = [];
    const me = ui.getByTestId('spatial-voice-self');
    const start = initialPoint(SELF);
    await fireEvent.keyDown(me, { key: 'ArrowRight' });
    await fireEvent.keyDown(me, { key: 'ArrowDown', shiftKey: true });
    await fireEvent.keyDown(me, { key: 'Enter' }); // not a move
    await flush();
    expect(socket.emitted[0]).toEqual(['voice:position', { channelId: 'ch-1', x: start.x + 25, y: start.y }]);
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.emitted.at(-1)).toEqual(['voice:position', { channelId: 'ch-1', x: start.x + 25, y: start.y + 100 }]);
    for (let i = 0; i < 20; i += 1) await fireEvent.keyDown(me, { key: 'ArrowUp', shiftKey: true });
    await new Promise((r) => setTimeout(r, 300));
    expect((socket.emitted.at(-1)![1] as { y: number }).y).toBe(0);
    expect(me.getAttribute('aria-label')).toContain('0');
  });

  it('drags with the pointer across the map', async () => {
    const { ui, socket } = setup({ enabled: true });
    await flush();
    const map = ui.getByTestId('spatial-voice-map');
    map.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) });
    const me = ui.getByTestId('spatial-voice-self');
    await fireEvent.pointerMove(map, { clientX: 10, clientY: 10 }); // not dragging yet
    socket.emitted = [];
    await fireEvent.pointerDown(me, { pointerId: 1 });
    await fireEvent.pointerMove(map, { clientX: 50, clientY: 150 });
    await fireEvent.pointerUp(map);
    await fireEvent.pointerMove(map, { clientX: 190, clientY: 190 }); // released: ignored
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.emitted).toEqual([['voice:position', { channelId: 'ch-1', x: 250, y: 750 }]]);
    map.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) });
    await fireEvent.pointerDown(me, { pointerId: 1 });
    await fireEvent.pointerMove(map, { clientX: 5, clientY: 5 });
    await fireEvent.pointerCancel(map);
    expect(socket.emitted).toHaveLength(1);
  });

  it('turning it off tells the room, forgets positions and stops mixing; deafen silences output', async () => {
    const { ui, socket, router, update } = setup({ enabled: true });
    await flush();
    await update({ deafened: true });
    await flush();
    expect(router.output).toBe(false);
    socket.deliver('voice:position', { channelId: 'ch-1', userId: OTHER, x: 1, y: 1 });
    await fireEvent.click(ui.getByTestId('spatial-voice-toggle'));
    await flush();
    expect(socket.emitted.at(-1)).toEqual(['voice:position:clear', { channelId: 'ch-1' }]);
    expect(localStorage.getItem(SPATIAL_PREF_KEY)).toBeNull();
    expect(router.mixes.size).toBe(0);
    expect(router.closed).toBeGreaterThan(0);
    expect(ui.queryByTestId('spatial-voice-map')).toBeNull();
  });

  it('drops streams that left, rebinds to a replaced media connection and to a new channel, and cleans up on destroy', async () => {
    const { ui, socket, router, rtc, update } = setup({ enabled: true });
    await flush();
    await update({ streams: new Map([['sock-2', { id: 's2' } as unknown as MediaStream]]) });
    await flush();
    expect(router.keys()).toEqual(['sock-2']);

    const next = new FakeSocket();
    rtc.mediaSocket = next;
    await new Promise((r) => setTimeout(r, 60));
    expect(socket.count()).toBe(0);
    expect(next.count()).toBe(9);
    expect(next.emitted.map(([e]) => e)).toEqual(['voice:position', 'voice:position:request']);

    next.deliver('voice:position', { channelId: 'ch-1', userId: OTHER, x: 1, y: 1 });
    rtc.currentChannelId = 'ch-2';
    await new Promise((r) => setTimeout(r, 60));
    expect(ui.queryAllByTestId('spatial-voice-peer')).toHaveLength(0);
    expect(next.emitted.filter(([, p]) => (p as { channelId?: string }).channelId === 'ch-2').map(([e]) => e)).toEqual(['voice:position', 'voice:position:request']);

    rtc.mediaSocket = undefined;
    await new Promise((r) => setTimeout(r, 60));
    rtc.mediaSocket = next;
    await new Promise((r) => setTimeout(r, 60));
    ui.unmount();
    expect(next.emitted.at(-1)).toEqual(['voice:position:clear', { channelId: 'ch-2' }]);
    expect(next.count()).toBe(0);
  });

  it('cuts off voices beyond the selected range and forgets position on peer exit and reconnect', async () => {
    const { ui, socket, router } = setup({ enabled: true });
    await flush();
    const { x, y } = initialPoint(SELF);
    socket.deliver('voice:position', { channelId: 'ch-1', userId: OTHER, x: x + 300, y });
    await flush();
    expect(router.mixes.get('sock-2')!.mix.gain).toBeGreaterThan(0);
    await fireEvent.change(ui.getByTestId('spatial-voice-range'), { target: { value: '10' } });
    await flush();
    expect(router.mixes.get('sock-2')!.mix).toEqual({ gain: 0, pan: 1 });
    expect(localStorage.getItem('bridge:voice:spatial-range')).toBe('10');

    socket.deliver('sfu:peer-left', { userId: OTHER });
    await flush();
    expect(router.mixes.get('sock-2')!.mix).toEqual({ gain: 1, pan: 0 });
    socket.deliver('voice:position', { channelId: 'ch-1', userId: OTHER, x: x + 300, y });
    socket.deliver('disconnect', null);
    await flush();
    expect(ui.queryByTestId('spatial-voice-peer')).toBeNull();
    socket.emitted = [];
    socket.deliver('sfu:joined', { channelId: 'ch-1' });
    expect(socket.emitted.map(([event]) => event)).toEqual(['voice:position', 'voice:position:request']);
  });

  it('keeps Web Audio silent while the selected playback path is unavailable', async () => {
    const { ui, router } = setup();
    router.prepare = false;
    await fireEvent.click(ui.getByTestId('spatial-voice-toggle'));
    await flush();
    expect(router.sinks).toEqual(['spk-1']);
    expect(router.output).toBe(false);
    await fireEvent.click(ui.getByTestId('spatial-voice-toggle'));
    router.attach = false;
    await fireEvent.click(ui.getByTestId('spatial-voice-toggle'));
    await flush();
    expect(router.mixes.size).toBe(0);
    expect(router.output).toBe(false);
  });

  it('adds radio only for a transmitting teammate and releases the held state on blur', async () => {
    const { ui, socket, router } = setup({ enabled: true });
    const team = ui.getByTestId('spatial-voice-radio-team');
    await fireEvent.change(team, { target: { value: 'red' } });
    expect(socket.emitted.at(-1)).toEqual(['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: false }]);
    const hold = ui.getByTestId('spatial-voice-radio-ptt');
    await fireEvent.keyDown(hold, { key: ' ' });
    expect(socket.emitted.at(-1)).toEqual(['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: true }]);
    await fireEvent(window, new Event('blur'));
    expect(socket.emitted.at(-1)).toEqual(['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: false }]);

    socket.deliver('voice:radio', { channelId: 'other-channel', userId: OTHER, team: 'red', transmitting: true });
    socket.deliver('voice:radio', { channelId: 'ch-1', userId: OTHER, team: 'blue', transmitting: true });
    await flush();
    expect(router.mixes.get('sock-2')?.mix.radio).toBeUndefined();
    socket.deliver('voice:radio', { channelId: 'ch-1', userId: OTHER, team: 'red', transmitting: true });
    await flush();
    expect(router.mixes.get('sock-2')).toEqual({ mix: { gain: 0.9, pan: 0, radio: true }, volume: 0.5 });
    socket.deliver('voice:radio', { channelId: 'ch-1', userId: OTHER, team: null, transmitting: false });
    await flush();
    expect(router.mixes.get('sock-2')?.mix.radio).toBeUndefined();
  });

  it('expires a lost radio release and refreshes only while the button is held', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { ui, socket, router } = setup({ enabled: true });
      await fireEvent.change(ui.getByTestId('spatial-voice-radio-team'), { target: { value: 'red' } });
      const hold = ui.getByTestId('spatial-voice-radio-ptt');
      await fireEvent.keyDown(hold, { key: 'Enter' });
      socket.emitted = [];
      await vi.advanceTimersByTimeAsync(RADIO_REFRESH_MS);
      expect(socket.emitted).toEqual([['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: true }]]);
      await fireEvent.keyUp(hold, { key: 'Enter' });
      socket.emitted = [];

      const peerTransmit = { channelId: 'ch-1', userId: OTHER, team: 'red', transmitting: true };
      socket.deliver('voice:radio', peerTransmit);
      await vi.advanceTimersByTimeAsync(RADIO_LEASE_MS - 1);
      await flush();
      expect(router.mixes.get('sock-2')?.mix.radio).toBe(true);
      socket.deliver('voice:radio', peerTransmit);
      await vi.advanceTimersByTimeAsync(RADIO_LEASE_MS - 1);
      expect(router.mixes.get('sock-2')?.mix.radio).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(router.mixes.get('sock-2')?.mix.radio).toBeUndefined();
      expect(socket.emitted).toEqual([]);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('releases radio on the old socket when the connection changes within the same channel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { ui, socket, rtc } = setup({ enabled: true });
      await fireEvent.change(ui.getByTestId('spatial-voice-radio-team'), { target: { value: 'red' } });
      const hold = ui.getByTestId('spatial-voice-radio-ptt');
      await fireEvent.keyDown(hold, { key: 'Enter' });
      expect(socket.emitted.at(-1)).toEqual(['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: true }]);
      socket.emitted = [];

      const replacement = new FakeSocket();
      rtc.mediaSocket = replacement;
      await vi.advanceTimersByTimeAsync(20);
      expect(socket.emitted).toEqual([['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: false }]]);
      expect(replacement.emitted.filter(([event]) => event === 'voice:radio')).toEqual(socket.emitted);
      expect(hold.getAttribute('aria-pressed')).toBe('false');

      await vi.advanceTimersByTimeAsync(RADIO_LEASE_MS);
      expect(socket.emitted).toHaveLength(1);
      expect(replacement.emitted.filter(([event]) => event === 'voice:radio')).toHaveLength(1);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('requires a fresh key press to transmit again after losing focus', async () => {
    const { ui, socket } = setup({ enabled: true });
    await fireEvent.change(ui.getByTestId('spatial-voice-radio-team'), { target: { value: 'red' } });
    const hold = ui.getByTestId('spatial-voice-radio-ptt');
    await fireEvent.keyDown(hold, { key: 'Enter' });
    await fireEvent(window, new Event('blur'));
    socket.emitted = [];

    await fireEvent.keyDown(hold, { key: 'Enter', repeat: true });
    expect(hold.getAttribute('aria-pressed')).toBe('false');
    expect(socket.emitted).toEqual([]);

    await fireEvent.keyDown(hold, { key: 'Enter' });
    expect(hold.getAttribute('aria-pressed')).toBe('true');
    expect(socket.emitted).toEqual([['voice:radio', { channelId: 'ch-1', team: 'red', transmitting: true }]]);
  });

  it('re-routes the active graph on speaker changes and restores the system default', async () => {
    const { rtc, router } = setup({ enabled: true });
    await flush();
    rtc.selectedSpeakerId = 'spk-2';
    document.dispatchEvent(new Event(VOICE_OUTPUT_DEVICE_CHANGED));
    await flush();
    expect(router.sinks).toEqual(['spk-1', 'spk-2']);
    rtc.selectedSpeakerId = null;
    document.dispatchEvent(new Event(VOICE_OUTPUT_DEVICE_CHANGED));
    await flush();
    expect(router.sinks).toEqual(['spk-1', 'spk-2', null]);
    expect(router.output).toBe(true);
  });

  it('outside a voice channel it neither mixes nor sends; without Web Audio the toggle is disabled', async () => {
    const outside = setup({ enabled: true, channel: null });
    await flush();
    expect(outside.router.mixes.size).toBe(0);
    expect(outside.socket.emitted).toEqual([]);
    cleanup();
    const none = setup({ available: false });
    await flush();
    expect((none.ui.getByTestId('spatial-voice-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect(none.ui.getByText(/./, { selector: '.sv-help' })).toBeTruthy();
  });
});
