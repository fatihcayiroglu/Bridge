import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';

const mocks = vi.hoisted(() => {
  const registry = new Map<string, unknown>();
  return {
    registry,
    register: vi.fn((name: string, value: unknown) => registry.set(name, value)),
    unregister: vi.fn((name: string) => registry.delete(name)),
    get: vi.fn((name: string) => registry.get(name) ?? null),
    call: vi.fn(),
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
  };
});

vi.mock('../js/core/bridge-registry.js', () => ({
  BridgeRegistry: {
    register: mocks.register,
    unregister: mocks.unregister,
    get: mocks.get,
    call: mocks.call,
  },
}));
vi.mock('../js/core/logger.js', () => ({
  createLogger: () => ({ info: mocks.info, warn: mocks.warn, error: mocks.error, debug: mocks.debug }),
}));
// KANONİK SÖZLÜĞE DEVRET (reaktif sarmalayıcı yalnızca Svelte reaktifliği
// ekler; metin sahibi `i18n/index.ts`tir). Elle yazılmış çiftler yedek metni
// olmayan anahtarlarda ham anahtar döndürüyor ve `vars` yerleştirmesini
// düşürüyordu.
vi.mock('../js/core/i18n/reactive.svelte.ts', async () => {
  const real = await vi.importActual<typeof import('../js/core/i18n/index.ts')>('../js/core/i18n/index.ts');
  return { t: real.t, $t: real.t, localeTag: () => 'tr', localeTick: () => 0 };
});

import DmCallPanel from '../js/core/DmCallPanel.svelte';

type Handler = (payload: unknown) => void;
class FakeSocket {
  handlers = new Map<string, Handler>();
  emit = vi.fn();
  on = vi.fn((event: string, handler: Handler) => { this.handlers.set(event, handler); });
  off = vi.fn((event: string, handler: Handler) => {
    if (this.handlers.get(event) === handler) this.handlers.delete(event);
  });
  fire(event: string, payload: unknown) { this.handlers.get(event)?.(payload); }
}

function track(kind: 'audio' | 'video') {
  return { kind, enabled: true, stop: vi.fn(), onended: null as null | (() => void) };
}
function stream(audio = true, video = false) {
  const tracks = [audio ? track('audio') : null, video ? track('video') : null].filter(Boolean) as ReturnType<typeof track>[];
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
  };
}

let nextOfferResult: Promise<{ type: 'offer'; sdp: string }> | null = null;
let nextAnswerResult: Promise<{ type: 'answer'; sdp: string }> | null = null;
class FakePeer {
  static instances: FakePeer[] = [];
  addTrack = vi.fn();
  createOffer = vi.fn(async () => {
    const pending = nextOfferResult; nextOfferResult = null;
    return pending ? await pending : { type: 'offer', sdp: 'offer-sdp' };
  });
  createAnswer = vi.fn(async () => {
    const pending = nextAnswerResult; nextAnswerResult = null;
    return pending ? await pending : { type: 'answer', sdp: 'answer-sdp' };
  });
  setLocalDescription = vi.fn(async (value: unknown) => { this.localDescription = value; });
  setRemoteDescription = vi.fn(async (value: unknown) => { this.remoteDescription = value; });
  addIceCandidate = vi.fn(async () => undefined);
  replaceVideo = vi.fn(async () => undefined);
  getSenders = vi.fn(() => [{ track: { kind: 'video' }, replaceTrack: this.replaceVideo }]);
  close = vi.fn();
  localDescription: unknown = null;
  remoteDescription: unknown = null;
  connectionState = 'new';
  ontrack: ((event: { streams: unknown[] }) => void) | null = null;
  onicecandidate: ((event: { candidate: null | { toJSON(): unknown } }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  constructor() { FakePeer.instances.push(this); }
}

let socket: FakeSocket;
let local: ReturnType<typeof stream>;
let screen: ReturnType<typeof stream>;
let getUserMedia: ReturnType<typeof vi.fn>;
let getDisplayMedia: ReturnType<typeof vi.fn>;

function action<T extends (...args: any[]) => any>(name: string): T {
  const value = mocks.registry.get(name);
  if (typeof value !== 'function') throw new Error(`missing registry action ${name}`);
  return value as T;
}

beforeEach(() => {
  nextOfferResult = null;
  nextAnswerResult = null;
  mocks.registry.clear();
  for (const fn of [mocks.register, mocks.unregister, mocks.get, mocks.call, mocks.info, mocks.warn, mocks.error, mocks.debug]) fn.mockClear();
  socket = new FakeSocket();
  mocks.registry.set('socket', socket);
  local = stream(true, true);
  screen = stream(false, true);
  getUserMedia = vi.fn(async () => local);
  getDisplayMedia = vi.fn(async () => screen);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, getDisplayMedia },
  });
  FakePeer.instances.length = 0;
  vi.stubGlobal('RTCPeerConnection', FakePeer as unknown as typeof RTCPeerConnection);
  vi.stubGlobal('RTCSessionDescription', class { constructor(value: unknown) { return value; } });
  vi.stubGlobal('RTCIceCandidate', class { constructor(value: unknown) { return value; } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// P7 session boundary — DM call across logout / account replacement.
// Harness copied verbatim from dm-call-deep-coverage.test.ts (fake socket, fake peer, fake media).
// Server side (server/socket/handlers/dm.ts 'disconnect') ends the call when the socket drops, and SocketManager tears
// the socket down on auth-transition/logout. Nothing released the CLIENT's resources: the peer connection and the
// local microphone/camera tracks stayed live and the call overlay (accept/decline/hang-up) stayed on screen over the
// login form and into the next account's session. Teardown must be local only: no signal carrying the previous
// account's callId may be emitted on a socket that is about to carry the next account.
describe('DmCallPanel across a session change', () => {
  async function activeCall(remote = true, type: 'voice' | 'video' = 'video') {
    const view = render(DmCallPanel);
    action<(uid: string, type?: 'voice' | 'video') => void>('startDmCall')('peer-2', type);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('dm:call:start', { toUserId: 'peer-2', type }));
    socket.fire('dm:call:outgoing', { callId: 'call-1', toUserId: 'peer-2', type });
    socket.fire('dm:call:accepted', { callId: 'call-1', calleeDisplayName: 'Peer Two' });
    socket.fire('dm:call:ready', { callId: 'call-1', role: 'caller', type });
    await waitFor(() => expect(FakePeer.instances).toHaveLength(1));
    const pc = FakePeer.instances[0];
    if (remote) pc.ontrack?.({ streams: [{ id: 'remote-stream' }] });
    await tick();
    expect(view.container.querySelector('.dm-call-overlay')).not.toBeNull();
    return { view, pc };
  }
  const signalsAfter = (n: number) => socket.emit.mock.calls.slice(n).map((c) => c[0]);

  it('attaches the remote stream to audio in a voice-only call and releases it on hangup', async () => {
    const { view, pc } = await activeCall(false, 'voice');
    const remote = { id: 'remote-audio-stream' };
    pc.ontrack?.({ streams: [remote] });
    await tick();

    const audio = view.container.querySelector('audio');
    expect(audio?.autoplay).toBe(true);
    expect(audio?.muted).toBe(false);
    expect(audio?.srcObject).toBe(remote);

    action<() => void>('hangUpDmCall')();
    await tick();
    expect(audio?.srcObject).toBeNull();
    expect(pc.close).toHaveBeenCalledOnce();
  });

  it('releases the display capture when the peer cannot switch to it', async () => {
    const { view, pc } = await activeCall();
    pc.replaceVideo.mockRejectedValueOnce(new Error('Cannot replace video track'));

    const button = view.getByRole('button', { name: 'Ekranı paylaş' });
    await fireEvent.click(button);

    await waitFor(() => expect(screen.getTracks()[0].stop).toHaveBeenCalledOnce());
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('SA-DMC-1: logout during an active call releases the microphone/camera and the peer connection and removes the overlay', async () => {
    const { view, pc } = await activeCall();
    const emitted = socket.emit.mock.calls.length;
    document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await tick();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(local.getTracks().every((t) => t.stop.mock.calls.length === 1)).toBe(true);
    expect(view.container.querySelector('.dm-call-overlay')).toBeNull();
    expect(signalsAfter(emitted)).toEqual([]);
  });

  it("SA-DMC-2: account replacement (transition only) ends the previous account's call locally", async () => {
    const { view, pc } = await activeCall();
    document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
    await tick();
    expect(pc.close).toHaveBeenCalled();
    expect(view.container.querySelector('.dm-call-overlay')).toBeNull();
    expect((action<() => { status: string }>('getDmCallStatus'))().status).toBe('idle');
  });

  it('SA-DMC-3: an incoming call still ringing at logout cannot be accepted by the next session', async () => {
    const view = render(DmCallPanel);
    socket.fire('dm:call:incoming', { callId: 'call-in', callerId: 'caller-1', type: 'voice', callerDisplayName: 'Caller' });
    await waitFor(() => expect(view.getByRole('button', { name: 'Aramayı kabul et' })).toBeTruthy());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await tick();
    expect(view.queryByRole('button', { name: 'Aramayı kabul et' })).toBeNull();
    const emitted = socket.emit.mock.calls.length;
    action<() => void>('acceptDmCall')();
    await tick();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(signalsAfter(emitted)).toEqual([]);
  });

  it('SA-DMC-4: media acquisition still pending at logout is released when it resolves and never signals', async () => {
    let resolveMedia!: (v: unknown) => void;
    getUserMedia.mockImplementationOnce(() => new Promise((r) => { resolveMedia = r; }));
    const view = render(DmCallPanel);
    action<(uid: string, type?: 'voice' | 'video') => void>('startDmCall')('peer-2', 'voice');
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    resolveMedia(local);
    await waitFor(() => expect(local.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true));
    expect(socket.emit).not.toHaveBeenCalledWith('dm:call:start', expect.anything());
    expect(view.container.querySelector('.dm-call-overlay')).toBeNull();
  });

  it('SA-DMC-5: a screen-share picker still open at logout never starts a capture', async () => {
    const { view, pc } = await activeCall();
    let resolveDisplay!: (v: unknown) => void;
    getDisplayMedia.mockImplementationOnce(() => new Promise((r) => { resolveDisplay = r; }));
    await fireEvent.click(view.getByRole('button', { name: 'Ekranı paylaş' }));
    await waitFor(() => expect(getDisplayMedia).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    resolveDisplay(screen);
    await waitFor(() => expect(screen.getVideoTracks()[0].stop).toHaveBeenCalled());
    expect(pc.replaceVideo).not.toHaveBeenCalledWith(screen.getVideoTracks()[0]);
  });

  it('SA-DMC-C1 (control): an unrelated document event leaves the active call untouched', async () => {
    const { view, pc } = await activeCall();
    document.dispatchEvent(new CustomEvent('bridge:load-channels'));
    await tick();
    expect(pc.close).not.toHaveBeenCalled();
    expect(view.container.querySelector('.dm-call-overlay')).not.toBeNull();
  });

  it('SA-DMC-6: unmount retires a pending microphone request without a later start signal', async () => {
    let resolveMedia!: (value: unknown) => void;
    getUserMedia.mockImplementationOnce(() => new Promise(r => { resolveMedia = r; }));
    const view = render(DmCallPanel);
    action<(id: string) => void>('startDmCall')('peer-2');
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await view.unmount(); resolveMedia(local);
    await waitFor(() => expect(local.getTracks().every(t => t.stop.mock.calls.length > 0)).toBe(true));
    expect(socket.emit).not.toHaveBeenCalledWith('dm:call:start', expect.anything());
    expect(socket.handlers.size).toBe(0);
  });

  async function nextCall() {
    const peerCount = FakePeer.instances.length;
    const nextLocal = stream(true, true); getUserMedia.mockResolvedValueOnce(nextLocal);
    action<(id: string, type: string) => void>('startDmCall')('peer-3', 'video');
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('dm:call:start', { toUserId: 'peer-3', type: 'video' }));
    socket.fire('dm:call:outgoing', { callId: 'call-2', toUserId: 'peer-3', type: 'video' });
    socket.fire('dm:call:accepted', { callId: 'call-2' });
    socket.fire('dm:call:ready', { callId: 'call-2', role: 'caller', type: 'video' });
    await waitFor(() => expect(FakePeer.instances).toHaveLength(peerCount + 1));
    await waitFor(() => expect(FakePeer.instances.at(-1)?.localDescription).not.toBeNull());
    return { pc: FakePeer.instances.at(-1)!, local: nextLocal };
  }

  it('SA-DMC-7: an old offer cannot be applied to or signalled for the replacement call', async () => {
    let resolveOffer!: (value: { type: 'offer'; sdp: string }) => void;
    nextOfferResult = new Promise(r => { resolveOffer = r; });
    await activeCall(false); document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
    const current = await nextCall(); socket.emit.mockClear();
    const stale = { type: 'offer' as const, sdp: 'synthetic-retired-offer' };
    resolveOffer(stale); await new Promise(r => setTimeout(r, 0)); await tick();
    expect(current.pc.setLocalDescription).not.toHaveBeenCalledWith(stale);
    expect(socket.emit).not.toHaveBeenCalledWith('dm:call:offer', expect.objectContaining({ offer: stale }));
    expect(current.pc.close).not.toHaveBeenCalled();
  });

  it('SA-DMC-8: a retired microphone rejection cannot clean up the replacement call', async () => {
    let rejectMedia!: (reason: Error) => void;
    getUserMedia.mockImplementationOnce(() => new Promise((_r, reject) => { rejectMedia = reject; }));
    render(DmCallPanel); action<(id: string) => void>('startDmCall')('peer-2');
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    const current = await nextCall(); socket.emit.mockClear();
    rejectMedia(new Error('synthetic retired permission rejection'));
    await new Promise(r => setTimeout(r, 0)); await tick();
    expect(current.pc.close).not.toHaveBeenCalled();
    expect(action<() => { status: string }>('getDmCallStatus')().status).toBe('connecting');
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('SA-DMC-9: a replacement call has fresh media controls matching its enabled tracks', async () => {
    const { view } = await activeCall();
    for (const button of view.container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')) await fireEvent.click(button);
    await waitFor(() => expect(view.container.querySelectorAll('button[aria-pressed="true"]')).toHaveLength(3));
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    const current = await nextCall(); await tick();
    expect(current.local.getTracks().every(t => t.enabled)).toBe(true);
    expect(view.container.querySelectorAll('button[aria-pressed="true"]')).toHaveLength(0);
  });

  it('SA-DMC-10: a retired screen-ended callback cannot stop the new capture', async () => {
    const { view } = await activeCall(); await fireEvent.click(view.getByRole('button', { name: 'Ekranı paylaş' }));
    await waitFor(() => expect(screen.getVideoTracks()[0].onended).not.toBeNull());
    const oldEnded = screen.getVideoTracks()[0].onended!;
    document.dispatchEvent(new CustomEvent('bridge:auth-logout')); await nextCall();
    const nextScreen = stream(false, true); getDisplayMedia.mockResolvedValueOnce(nextScreen);
    // The replacement call must start with screen sharing inactive.
    await fireEvent.click(view.getByRole('button', { name: 'Ekranı paylaş' }));
    await waitFor(() => expect(nextScreen.getVideoTracks()[0].onended).not.toBeNull());
    oldEnded(); await tick();
    expect(nextScreen.getVideoTracks()[0].stop).not.toHaveBeenCalled();
  });

  it('SA-DMC-11: logout stops an established screen capture as well as camera and microphone', async () => {
    const { view, pc } = await activeCall(); await fireEvent.click(view.getByRole('button', { name: 'Ekranı paylaş' }));
    await waitFor(() => expect(screen.getVideoTracks()[0].onended).not.toBeNull());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout')); await tick();
    expect([...local.getTracks(), ...screen.getTracks()].every(t => t.stop.mock.calls.length > 0)).toBe(true);
    expect(pc.close).toHaveBeenCalledTimes(1); expect(view.container.querySelector('.dm-call-overlay')).toBeNull();
  });

  it('SA-DMC-L1: repeated mount/unmount releases its document and socket listeners', async () => {
    const types = new Set(['bridge:auth-transition', 'bridge:auth-logout', 'bridge:socket-ready', 'bridge:socket-reconnected']);
    const listeners = new Map<string, Set<unknown>>();
    const add = document.addEventListener.bind(document), remove = document.removeEventListener.bind(document);
    const adding = vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (types.has(type)) { const set = listeners.get(type) ?? new Set(); set.add(listener); listeners.set(type, set); }
      add(type, listener, options);
    });
    const removing = vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      listeners.get(type)?.delete(listener); remove(type, listener, options);
    });
    try {
      for (let i = 0; i < 2; i++) {
        const view = render(DmCallPanel); expect([...listeners.values()].reduce((n, set) => n + set.size, 0)).toBe(4);
        await view.unmount(); expect([...listeners.values()].reduce((n, set) => n + set.size, 0)).toBe(0);
        expect(socket.handlers.size).toBe(0);
      }
    } finally { adding.mockRestore(); removing.mockRestore(); }
  });

  it('SA-DMC-12: queued callbacks from a closed peer cannot publish ICE or activate the new call', async () => {
    const { pc } = await activeCall();
    const oldIce = pc.onicecandidate!, oldTrack = pc.ontrack!;
    document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
    const current = await nextCall(); socket.emit.mockClear();
    oldIce({ candidate: { toJSON: () => ({ candidate: 'synthetic-retired-ice' }) } });
    oldTrack({ streams: [{ id: 'synthetic-retired-remote' }] }); await tick();
    expect(socket.emit).not.toHaveBeenCalled();
    expect(action<() => { status: string }>('getDmCallStatus')().status).toBe('connecting');
    expect(current.pc.close).not.toHaveBeenCalled();
  });

  it('SA-DMC-13: pending screen-track replacement cannot reactivate sharing after logout', async () => {
    const { view, pc } = await activeCall();
    let resolveReplace!: () => void;
    pc.replaceVideo.mockImplementationOnce(() => new Promise<void>(r => { resolveReplace = r; }));
    await fireEvent.click(view.getByRole('button', { name: 'Ekranı paylaş' }));
    await waitFor(() => expect(pc.replaceVideo).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout')); await nextCall();
    resolveReplace(); await new Promise(r => setTimeout(r, 0)); await tick();
    expect(view.getByRole('button', { name: 'Ekranı paylaş' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getTracks().every(t => t.stop.mock.calls.length > 0)).toBe(true);
  });

  it('SA-DMC-14: a retired callee answer cannot be installed on or signalled for the new peer', async () => {
    let resolveAnswer!: (value: { type: 'answer'; sdp: string }) => void;
    nextAnswerResult = new Promise(r => { resolveAnswer = r; });
    render(DmCallPanel);
    socket.fire('dm:call:incoming', { callId: 'call-in', callerId: 'caller-1', type: 'video' });
    action<() => void>('acceptDmCall')();
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('dm:call:accept', { callId: 'call-in' }));
    socket.fire('dm:call:ready', { callId: 'call-in', role: 'callee', type: 'video' });
    await waitFor(() => expect(FakePeer.instances).toHaveLength(1));
    socket.fire('dm:call:offer', { callId: 'call-in', offer: { type: 'offer', sdp: 'synthetic-incoming' } });
    await waitFor(() => expect(FakePeer.instances[0].createAnswer).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    const current = await nextCall(); socket.emit.mockClear();
    const stale = { type: 'answer' as const, sdp: 'synthetic-retired-answer' };
    resolveAnswer(stale); await new Promise(r => setTimeout(r, 0)); await tick();
    expect(current.pc.setLocalDescription).not.toHaveBeenCalledWith(stale);
    expect(socket.emit).not.toHaveBeenCalledWith('dm:call:answer', expect.anything());
    expect(current.pc.close).not.toHaveBeenCalled();
  });

  it('SA-DMC-C2 (control): a normal hang-up still signals dm:call:end for the current session', async () => {
    const { view } = await activeCall();
    await fireEvent.click(view.getByRole('button', { name: 'Aramayı sonlandır' }));
    expect(socket.emit).toHaveBeenCalledWith('dm:call:end', { callId: 'call-1' });
  });
});
