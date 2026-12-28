// Bridge Continuity in the web client (D10-17): what is offered from here, what another device's offer does here and
// only on the person's word, and the panel that sends and hears the answer.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const confirm = vi.hoisted(() => vi.fn(async (_o: { message: string; title?: string; warning?: string }) => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));
const route = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/native-deeplink.ts', () => ({ routeNativeDeepLink: route, nativeDeepLinkRegistryDeps: { deps: true } }));
const persist = vi.hoisted(() => vi.fn());
const flush = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../js/core/local-first/draft-runtime.ts', () => ({ persistLocalFirstDraft: persist, flushLocalFirstDraft: flush }));

import * as handoff from '../js/core/continuity/handoff.ts';
import HandoffPanel from '../js/core/continuity/HandoffPanel.svelte';
import { _handoffListenForTests } from '../js/core/continuity/handoff-listen.ts';

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply)>;
let sent: Array<{ what: string; body: unknown }>;
const answer = (status: number, body: unknown) => ({ status, ok: status < 300, json: async () => body });
const install = () => apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
  const what = `${init?.method ?? 'GET'} ${url.replace('/api/account/handoff', '')}`;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  sent.push({ what, body });
  const reply = replies[what] ?? [500, {}];
  const [status, payload] = typeof reply === 'function' ? reply(body) : reply;
  return answer(status, payload);
});
const asked = (what: string) => sent.filter((s) => s.what === what);
const offerOf = (kind: handoff.HandoffKind, notice = {}) => ({ id: 'h1', kind, from: { id: 'other', client: 'firefox/linux' }, notice, expiresAt: Date.now() + 60_000 });

beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
beforeEach(() => {
  sent = []; replies = {};
  apiFetch.mockReset(); install();
  confirm.mockReset(); confirm.mockResolvedValue(true);
  route.mockClear(); persist.mockClear(); flush.mockClear();
  BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
  BridgeRegistry.register('toast', vi.fn());
});
afterEach(() => {
  cleanup();
  for (const k of ['getMe', 'toast', 'rtc', 'getActivityState', 'voicePanel:getControlState', 'voicePanel:leaveVoice', 'getCurrentChannel', 'getCurrentServer', 'getDraft', 'socket']) BridgeRegistry.unregister(k);
});

describe('words', () => {
  it('name each device and each kind of offer, never what it carries', () => {
    expect(handoff.deviceName('firefox/linux')).toBe('Firefox · Linux');
    expect(handoff.deviceName('mobile/android/tablet')).toBe('Bridge phone app · Android (tablet)');
    expect(handoff.deviceName('other/other')).toBe('Another device');
    expect(handoff.deviceName('newapp/plan9')).toBe('newapp');
    expect(handoff.deviceName(null)).toBe('Another device');
    expect(handoff.offerWords('conversation', { hasDraft: true })).toContain('writing');
    expect(handoff.offerWords('conversation')).toBe('a conversation');
    expect(handoff.offerWords('call', { camera: true })).toBe('a video call');
    expect(new Set((['message', 'link', 'call', 'game', 'clipboard'] as const).map((k) => handoff.offerWords(k))).size).toBe(5);
    const codes = ['NO_SUCH_DEVICE', 'CLIPBOARD_OFF', 'TOO_MANY_OFFERS', 'HANDOFF_GONE', 'SENDER_GONE', 'INVALID_LINK', 'NO_SESSION', 'X'];
    expect(new Set(codes.map(handoff.refusalWords)).size).toBe(codes.length);
  });
});

describe('what is here', () => {
  it('a call with the game in it, and the conversation open with its draft', () => {
    BridgeRegistry.register('rtc', { isInVoice: () => true, currentChannelId: 'v1', currentServerId: 's1' } as never);
    BridgeRegistry.register('voicePanel:getControlState', () => ({ videoOn: true }));
    BridgeRegistry.register('getActivityState', () => ({ activity: 'chess', channelId: 'v1' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c1', type: 'text' }));
    BridgeRegistry.register('getCurrentServer', () => ({ _id: 's1' }));
    BridgeRegistry.register('getDraft', () => 'x'.repeat(2500));
    const here = handoff.whatIsHere();
    expect(here.map((p) => p.kind)).toEqual(['game', 'call', 'conversation']);
    expect(here[1]).toEqual({ kind: 'call', serverId: 's1', channelId: 'v1', camera: true });
    expect((here[2] as { draft: string }).draft).toHaveLength(2000);
  });

  it('a call without the camera state, a game elsewhere, a channel known by its community, and no draft', () => {
    BridgeRegistry.register('rtc', { isInVoice: () => true, currentChannelId: 'v1', currentServerId: 's1' } as never);
    BridgeRegistry.register('getActivityState', () => ({ activity: 'chess', channelId: 'v9' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c1', serverId: 's2' }));
    BridgeRegistry.register('getDraft', () => undefined as never);
    expect(handoff.whatIsHere()).toEqual([
      { kind: 'call', serverId: 's1', channelId: 'v1', camera: false },
      { kind: 'conversation', place: 'channel', serverId: 's2', channelId: 'c1', draft: '' },
    ]);
    BridgeRegistry.register('rtc', { isInVoice: () => true, currentChannelId: null, currentServerId: 's1' } as never);
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c1' }));
    expect(handoff.whatIsHere()).toEqual([]);
    BridgeRegistry.register('rtc', {} as never);
    BridgeRegistry.unregister('getCurrentChannel');
    expect(handoff.whatIsHere()).toEqual([]);
  });

  it('devices come online first, then the most recently used; what the server refuses is said', async () => {
    replies['GET /devices'] = [200, { devices: [{ id: 'a', online: false, usedAt: 5 }, { id: 'b', online: true }, { id: 'c', online: false }], continuity: { clipboard: true } }];
    expect(await handoff.listDevices()).toEqual({ devices: [{ id: 'b', online: true }, { id: 'a', online: false, usedAt: 5 }, { id: 'c', online: false }], clipboard: true });
    replies['GET /devices'] = [200, {}];
    expect(await handoff.listDevices()).toEqual({ devices: [], clipboard: false });
    replies['GET /devices'] = [409, { code: 'NO_SESSION' }];
    expect(await handoff.listDevices()).toEqual({ error: handoff.refusalWords('NO_SESSION') });
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect('error' in await handoff.listDevices()).toBe(true);
    replies['PUT /settings'] = [400, { code: 'X' }];
    expect(await handoff.setClipboard(true)).toBe(handoff.refusalWords('X'));
    replies['POST '] = [409, { code: 'TOO_MANY_OFFERS' }];
    expect(await handoff.offer('b', { kind: 'link', url: 'https://x.example' })).toEqual({ error: handoff.refusalWords('TOO_MANY_OFFERS') });
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect('error' in await handoff.offer('b', { kind: 'link', url: 'https://x.example' })).toBe(true);
    replies['GET /pending'] = [200, {}];
    expect(await handoff.pending()).toEqual([]);
    replies['GET /pending'] = [500, {}];
    expect(await handoff.pending()).toEqual([]);
    apiFetch.mockResolvedValueOnce({ status: 200, ok: true, json: async () => { throw new Error('not json'); } });
    expect(await handoff.pending()).toEqual([]);
  });

  it('nothing to offer outside a call and a text channel', () => {
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'v1', type: 'voice', serverId: 's1' }));
    expect(handoff.whatIsHere()).toEqual([]);
  });
});

describe('an offer from another device', () => {
  it('a conversation opens here with its draft, only after a yes', async () => {
    replies['POST /h1/accept'] = [200, { payload: { kind: 'conversation', place: 'channel', serverId: 's1', channelId: 'c1', draft: 'half' } }];
    await handoff.receive(offerOf('conversation', { hasDraft: true }));
    expect(confirm.mock.calls[0]![0].message).toBe('Firefox · Linux is sending you a conversation and what you were writing.');
    expect(persist).toHaveBeenCalledWith({ userId: 'me', kind: 'channel', conversationId: 'c1', serverId: 's1' }, 'half', false);
    expect(route).toHaveBeenCalledWith({ kind: 'channel', channelId: 'c1', serverId: 's1' }, { deps: true });
  });

  it('a no declines it, and nothing is opened', async () => {
    confirm.mockResolvedValueOnce(false);
    replies['POST /h1/decline'] = [200, {}];
    await handoff.receive(offerOf('call'));
    expect(asked('POST /h1/decline')).toHaveLength(1);
    expect(asked('POST /h1/accept')).toHaveLength(0);
    expect(route).not.toHaveBeenCalled();
  });

  it('a link is shown before it opens, and opens only on a second yes', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    replies['POST /h1/accept'] = [200, { payload: { kind: 'link', url: 'https://a.example/x' } }];
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await handoff.receive(offerOf('link'));
    expect(confirm.mock.calls[0]![0].warning).toContain('new tab');
    expect(confirm.mock.calls[1]![0].message).toBe('https://a.example/x');
    expect(open).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await handoff.receive(offerOf('link'));
    expect(open).toHaveBeenCalledWith('https://a.example/x', '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });

  it('a call, a game, a message, another conversation and clipboard text each go their usual way', async () => {
    for (const payload of [
      { kind: 'call', serverId: 's1', channelId: 'v1', camera: false },
      { kind: 'game', channelId: 'v2', activity: 'chess' },
      { kind: 'message', channelId: 'c1', messageId: 'm1' },
      { kind: 'message', serverId: 's1', channelId: 'c1', messageId: 'm2' },
      { kind: 'conversation', place: 'dm', userId: 'u2', draft: '' },
      { kind: 'conversation', place: 'gdm', groupId: 'g1', draft: '' },
      { kind: 'conversation', place: 'channel', serverId: 's1', channelId: 'c9', draft: '' },
    ]) expect(await handoff.carryOut(payload as handoff.Payload)).toBe(true);
    expect(route.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      { kind: 'channel', channelId: 'v1', serverId: 's1' }, { kind: 'channel', channelId: 'v2' },
      { kind: 'channel', channelId: 'c1', messageId: 'm1' }, { kind: 'channel', channelId: 'c1', messageId: 'm2', serverId: 's1' },
      { kind: 'dm', userId: 'u2' }, { kind: 'gdm', groupId: 'g1' }, { kind: 'channel', channelId: 'c9', serverId: 's1' },
    ]);
    expect(persist).not.toHaveBeenCalled();
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    replies['POST /h1/accept'] = [200, { payload: { kind: 'clipboard', text: 'copied' } }];
    await handoff.receive(offerOf('clipboard'));
    expect(write).toHaveBeenCalledWith('copied');
    expect(BridgeRegistry.call).toBeDefined();
    write.mockRejectedValueOnce(new Error('denied'));
    expect(await handoff.carryOut({ kind: 'clipboard', text: 'x' })).toBe(false);
  });

  it('a refused acceptance is said, offline too', async () => {
    const toast = vi.fn();
    BridgeRegistry.register('toast', toast);
    replies['POST /h1/accept'] = [410, { code: 'SENDER_GONE' }];
    await handoff.receive(offerOf('message'));
    expect(toast).toHaveBeenCalledWith('The device that made the offer was signed out.', 'error');
    replies['POST /h1/accept'] = [0, {}];
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    await handoff.receive(offerOf('message'));
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('what waited is read when the device is connected again, and an offer is shown once', async () => {
    const socket = { on: vi.fn(), off: vi.fn() };
    BridgeRegistry.register('socket', socket as never);
    replies['GET /pending'] = [200, { offers: [offerOf('link')] }];
    replies['POST /h1/decline'] = [200, {}];
    confirm.mockResolvedValue(false);
    await _handoffListenForTests.onConnected();
    expect(socket.on).toHaveBeenCalledWith('handoff:offer', expect.any(Function));
    await _handoffListenForTests.onOffer(offerOf('link'));
    expect(confirm).toHaveBeenCalledTimes(1);
    await _handoffListenForTests.onOffer({ id: 'late', kind: 'link', from: {}, notice: {}, expiresAt: 1 });
    await _handoffListenForTests.onOffer('nonsense');
    expect(confirm).toHaveBeenCalledTimes(1);
    _handoffListenForTests.onSignedOut();
    expect(socket.off).toHaveBeenCalledWith('handoff:offer', expect.any(Function));
    replies['GET /pending'] = [500, {}];
    expect(await handoff.pending()).toEqual([]);
  });
});

describe('the panel', () => {
  const heard: Record<string, (p: unknown) => void> = {};
  const socket = { on: (e: string, fn: (p: unknown) => void) => { heard[e] = fn; }, off: vi.fn() };
  const open = async () => { render(HandoffPanel); await tick(); BridgeRegistry.call('openHandoff'); await waitFor(() => expect(asked('GET /devices')).toHaveLength(1)); await tick(); };
  beforeEach(() => {
    BridgeRegistry.register('socket', socket as never);
    replies['GET /devices'] = [200, { devices: [
      { id: 'old', client: 'chrome/windows', usedAt: 1, online: false },
      { id: 'laptop', client: 'firefox/linux', usedAt: 2, online: true },
    ], continuity: { clipboard: false } }];
  });

  it('offers the call to the connected device first, waits for its answer, and leaves the call here once it is taken', async () => {
    const leave = vi.fn();
    BridgeRegistry.register('rtc', { isInVoice: () => true, currentChannelId: 'v1', currentServerId: 's1' } as never);
    BridgeRegistry.register('voicePanel:leaveVoice', leave);
    replies['POST '] = [201, { id: 'h9', expiresAt: Date.now() + 60_000 }];
    await open();
    expect((screen.getByLabelText(/Firefox · Linux/) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(screen.getByRole('button', { name: 'Move the voice call' }));
    await waitFor(() => expect(asked('POST ')[0]?.body).toEqual({ to: 'laptop', kind: 'call', payload: { serverId: 's1', channelId: 'v1', camera: false } }));
    expect((await screen.findByText(/Waiting for Firefox · Linux to accept/)).textContent).toContain('a voice call');
    heard['handoff:accepted']!({ id: 'someone-else' });
    expect(leave).not.toHaveBeenCalled();
    heard['handoff:accepted']!({ id: 'h9' });
    await tick();
    expect(leave).toHaveBeenCalled();
    expect(screen.getByText('Going on on Firefox · Linux.')).toBeTruthy();
  });

  it('sends a link to the chosen device, and an offer can be taken back', async () => {
    replies['POST '] = [201, { id: 'h2', expiresAt: Date.now() + 60_000 }];
    replies['POST /h2/decline'] = [200, {}];
    await open();
    await fireEvent.click(screen.getByLabelText(/Chrome · Windows/));
    await fireEvent.input(screen.getByLabelText('Link to send'), { target: { value: ' https://a.example ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send the link' }));
    await waitFor(() => expect(asked('POST ')[0]?.body).toEqual({ to: 'old', kind: 'link', payload: { url: 'https://a.example' } }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Take back' }));
    await waitFor(() => expect(asked('POST /h2/decline')).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Send the link' })).toBeTruthy();
  });

  it('a decline there is said here', async () => {
    replies['POST '] = [201, { id: 'h3', expiresAt: Date.now() + 60_000 }];
    await open();
    await fireEvent.input(screen.getByLabelText('Link to send'), { target: { value: 'https://a.example' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send the link' }));
    await screen.findByRole('button', { name: 'Take back' });
    heard['handoff:declined']!({ id: 'other' });
    heard['handoff:declined']!({ id: 'h3' });
    expect((await screen.findByRole('alert')).textContent).toContain('not accepted');
  });

  it('clipboard text is offered only once it is allowed, and a refusal is said', async () => {
    replies['PUT /settings'] = [200, { continuity: { clipboard: true } }];
    replies['POST '] = [403, { code: 'CLIPBOARD_OFF' }];
    await open();
    expect(screen.queryByLabelText('Text to send')).toBeNull();
    await fireEvent.click(screen.getByLabelText('Allow sending text between my devices'));
    await waitFor(() => expect(asked('PUT /settings')[0]?.body).toEqual({ clipboard: true }));
    await fireEvent.input(await screen.findByLabelText('Text to send'), { target: { value: 'words' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send the text' }));
    expect((await screen.findByRole('alert')).textContent).toContain('turned off');
    replies['PUT /settings'] = [500, {}];
    await fireEvent.click(screen.getByLabelText('Allow sending text between my devices'));
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('says when no other device is signed in, or the list cannot be read, and closes', async () => {
    replies['GET /devices'] = [200, { devices: [], continuity: {} }];
    await open();
    expect(screen.getByText('No other device is signed in to this account.')).toBeTruthy();
    BridgeRegistry.call('closeHandoff');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    replies['GET /devices'] = [409, { code: 'NO_SESSION' }];
    BridgeRegistry.call('openHandoff');
    expect((await screen.findByRole('alert')).textContent).toContain('Sign in again');
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    BridgeRegistry.call('openHandoff');
    await screen.findByRole('dialog');
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a conversation goes with its draft, and closing takes a waiting offer back', async () => {
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c1', serverId: 's1' }));
    BridgeRegistry.register('getDraft', () => 'half');
    replies['POST '] = [201, { id: 'h5', expiresAt: Date.now() + 60_000 }];
    replies['POST /h5/decline'] = [200, {}];
    await open();
    await fireEvent.click(screen.getByRole('button', { name: 'Send this conversation and what you wrote' }));
    await screen.findByRole('button', { name: 'Take back' });
    await fireEvent.click(screen.getByRole('presentation'));
    await waitFor(() => expect(asked('POST /h5/decline')).toHaveLength(1));
  });

  it('a refused offer is said', async () => {
    replies['POST '] = [404, { code: 'NO_SUCH_DEVICE' }];
    await open();
    await fireEvent.input(screen.getByLabelText('Link to send'), { target: { value: 'https://a.example' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send the link' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no longer signed in');
  });
});
