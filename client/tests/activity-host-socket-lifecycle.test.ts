// client/tests/activity-host-socket-lifecycle.test.ts
//
// ActivityHostPanel socket lifecycle (X-P10-C scheduled activity start, browser failure on candidate 20261203d:
// the panel's activity response listeners stayed on the socket that the auth transition replaced).
// One test per rule; the ids match the AH-S comments in ActivityHostPanel.svelte.
//   AH-S1 listeners only on the current registry socket, obsolete socket detached
//   AH-S2 response handlers are bound before a request leaves (activity and game requests)
//   AH-S3 a handler firing for an obsolete socket (no off(), or late) is ignored
//   AH-S4 no duplicate listeners across ready/reconnected signals
//   AH-S5 reconnect of the same socket and replacement by a new one both resync and still start
//   AH-S6 in-flight requests are cancelled with their socket/connection; an answer about another channel never starts
//   AH-S7 nothing is sent between a socket's connect and its ready signal (the server drops it there)
//   AH-S8 destroy releases every listener and stops every request
//   AH-S9 a scheduled activity is created at most once; a running session is joined instead
//   AH-S11 activity traffic uses the admitted media socket (the SFU owner's `voice:` socket) when it exists
//   AH-S12 an SFU owner handover rebinds to the new media socket and rebuilds the frame to re-announce
// Authorization (launcher conditions: voice channel + rtc.isInVoice) is covered in activity-host-scheduled-start.test.ts
// and re-checked here for the replacement socket path.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/svelte';
import ActivityHostPanel from '../js/core/ActivityHostPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.js';
import { setLocale } from '../js/core/i18n/index.ts';

type Handler = (...args: unknown[]) => void;
interface Channel { _id: string; name: string; type?: string }

/** A Socket.IO stand-in that records listener and emit order and keeps every listener (duplicates included). */
function fakeSocket(name: string, opts: { off?: boolean; connected?: boolean } = {}) {
  const handlers = new Map<string, Handler[]>();
  const log: string[] = [];
  const sock = {
    name,
    connected: opts.connected ?? true,
    emit: vi.fn((event: string, _payload?: unknown) => { log.push(`emit:${event}`); }),
    on: vi.fn((event: string, handler: Handler) => {
      log.push(`on:${event}`);
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    }),
    off: undefined as undefined | ((event: string, handler: Handler) => void),
    handlers,
    log,
    count: (event: string) => handlers.get(event)?.length ?? 0,
    total: () => [...handlers.values()].reduce((n, list) => n + list.length, 0),
    /** Server push: every listener registered for the event receives it (as Socket.IO does). */
    push: (event: string, payload: unknown) => act(() => { for (const h of handlers.get(event) ?? []) h(payload); }),
    sent: (event: string) => sock.emit.mock.calls.filter(([e]) => e === event),
  };
  if (opts.off !== false) {
    sock.off = vi.fn((event: string, handler: Handler) => {
      handlers.set(event, (handlers.get(event) ?? []).filter(h => h !== handler));
    });
  }
  return sock;
}
type FakeSocket = ReturnType<typeof fakeSocket>;

let currentChannel: Channel | null = null;
let inVoice = false;
const rtc = {
  isInVoice: vi.fn(() => inVoice),
  currentChannelId: null as string | null,
  /** The admitted signaling socket when the SFU owner is another node; absent for P2P/in-node. */
  mediaSocket: undefined as FakeSocket | undefined,
};
const voice = (id = 'voice-1'): Channel => ({ _id: id, name: id, type: 'voice' });

const signal = (name: string, detail?: unknown) =>
  act(() => { document.dispatchEvent(new CustomEvent(name, { detail })); });
function select(channel: Channel | null) {
  currentChannel = channel;
  return signal('bridge:channel-selected', { channelId: channel?._id ?? null });
}
function joinVoice(channelId: string) { inVoice = true; return signal('bridge:voice-joined', { channelId }); }
const request = (channelId: string, activityId: string) =>
  BridgeRegistry.call<boolean>('requestScheduledActivity', channelId, activityId);
/** SocketManager's auth transition: teardown (removeAllListeners + disconnected), new socket registered on connect. */
async function replaceSocket(old: FakeSocket, next: FakeSocket): Promise<void> {
  old.connected = false;
  await signal('bridge:socket-disconnected');
  BridgeRegistry.register('socket', next as never);
}
const started = (sessionId: string, channelId = 'voice-1', activityId = 'chess') =>
  ({ activityId, channelId, serverId: 'server-1', hostUserId: 'user-1', participants: ['user-1'], sessionId });

let first: FakeSocket;

beforeEach(async () => {
  currentChannel = null;
  inVoice = false;
  rtc.mediaSocket = undefined;
  rtc.currentChannelId = null;
  vi.clearAllMocks();
  await setLocale('tr');
  first = fakeSocket('first');
  BridgeRegistry.register('getCurrentChannel', () => currentChannel);
  BridgeRegistry.register('getCurrentServer', () => ({ _id: 'server-1' }));
  BridgeRegistry.register('getMe', () => ({ _id: 'user-1', displayName: 'Ali' }));
  BridgeRegistry.register('rtc', rtc as never);
  BridgeRegistry.register('socket', first as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ActivityHostPanel — socket lifecycle', () => {
  it('AH-S1: replacement moves every listener to the new socket and leaves none on the old one', async () => {
    render(ActivityHostPanel);
    await act(() => {});
    const perEvent = [...first.handlers.keys()];
    expect(perEvent.length).toBeGreaterThan(10);
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    await signal('bridge:socket-ready');
    expect(first.total()).toBe(0);
    for (const event of perEvent) expect(next.count(event), event).toBe(1);
  });

  it('AH-S2/AH-S7: a request triggered before the replacement is ready waits, then leaves after its handlers', async () => {
    render(ActivityHostPanel);
    await act(() => {});
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    first.emit.mockClear();
    // The navigation happens while the new socket is connected but not yet authenticated.
    await select(voice());
    await joinVoice('voice-1');
    expect(request('voice-1', 'chess')).toBe(true);
    expect(next.emit).not.toHaveBeenCalled();
    expect(first.emit).not.toHaveBeenCalled();

    await signal('bridge:socket-ready');
    const firstList = next.log.indexOf('emit:activity:list');
    expect(firstList).toBeGreaterThan(-1);
    expect(next.log.indexOf('on:activity:list_result')).toBeGreaterThan(-1);
    expect(next.log.indexOf('on:activity:list_result')).toBeLessThan(firstList);
    expect(next.sent('activity:list')).toEqual([['activity:list', { channelId: 'voice-1' }]]);
    await next.push('activity:list_result', null);
    expect(next.sent('activity:start')).toEqual([['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }]]);
  });

  it('AH-S2: game requests from the activity bridge go to the socket that carries the forwarding handlers', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await first.push('activity:started', started('s-1'));
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    await signal('bridge:socket-ready');
    // The page announces itself; the bridge joins the session through the panel's request path.
    await act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'chess:ready', channelId: 'voice-1', sessionId: 's-1' },
        source: frame!.contentWindow,
        origin: 'null',
      }));
    });
    expect(next.sent('activity:join')).toEqual([['activity:join', { channelId: 'voice-1', sessionId: 's-1' }]]);
    expect(next.sent('chess:join')).toEqual([['chess:join', { channelId: 'voice-1' }]]);
    expect(next.log.indexOf('on:chess:joined')).toBeGreaterThan(-1);
    expect(next.log.indexOf('on:chess:joined')).toBeLessThan(next.log.indexOf('emit:chess:join'));
    expect(next.count('chess:joined')).toBe(1);
    expect(first.sent('activity:join')).toEqual([]);
    expect(first.sent('chess:join')).toEqual([]);
  });

  it('AH-S3: a socket without off() cannot drive the panel after it was replaced', async () => {
    first = fakeSocket('first', { off: false });
    BridgeRegistry.register('socket', first as never);
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    await signal('bridge:socket-ready');
    expect(request('voice-1', 'chess')).toBe(true);
    // Late answers and broadcasts still arrive on the obsolete socket's surviving listeners.
    await first.push('activity:list_result', null);
    await first.push('activity:started', started('ghost'));
    expect(next.sent('activity:start')).toEqual([]);
    expect(container.querySelector('iframe')).toBeNull();
    // The real answers on the current socket still work.
    await next.push('activity:list_result', null);
    await next.push('activity:list_result', null);
    expect(next.sent('activity:start')).toHaveLength(1);
  });

  it('AH-S4: ready and reconnected signals on the same socket never duplicate listeners', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    await signal('bridge:socket-ready');
    await signal('bridge:socket-reconnected');
    await signal('bridge:socket-ready');
    await signal('bridge:socket-disconnected');
    await signal('bridge:socket-reconnected');
    for (const event of first.handlers.keys()) expect(first.count(event), event).toBe(1);
  });

  it('AH-S5: a reconnect of the same socket resyncs and the pending scheduled start still happens once', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    await first.push('activity:list_result', null); // mount resync
    first.connected = false;
    await signal('bridge:socket-disconnected');
    expect(request('voice-1', 'draw-together')).toBe(true);
    expect(first.sent('activity:list')).toHaveLength(1); // nothing is buffered while disconnected (AH-S6/S7)
    first.connected = true;
    await signal('bridge:socket-reconnected');
    expect(first.sent('activity:list')).toHaveLength(2);
    await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toEqual([['activity:start', { activityId: 'draw-together', channelId: 'voice-1', serverId: 'server-1' }]]);
  });

  it('AH-S6: a null answer for the channel left behind does not start the activity in the new channel', async () => {
    currentChannel = voice('voice-0'); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});                       // list voice-0 in flight
    await select(voice());                     // list voice-1 in flight
    await joinVoice('voice-1');                // list voice-1 in flight
    expect(request('voice-1', 'chess')).toBe(true); // list voice-1 in flight
    await first.push('activity:list_result', null); // the answer about voice-0
    expect(first.sent('activity:start')).toEqual([]);
    await first.push('activity:list_result', null); // voice-1
    await first.push('activity:list_result', null); // voice-1 again
    expect(first.sent('activity:start')).toHaveLength(1);
  });

  it('AH-S6: requests in flight on a disconnected connection are abandoned, not matched to new answers', async () => {
    currentChannel = voice('voice-0'); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});                       // list voice-0, never answered: the connection drops
    first.connected = false;
    await signal('bridge:socket-disconnected');
    currentChannel = voice();
    await joinVoice('voice-1');                // nothing sent while disconnected
    expect(first.sent('activity:list')).toHaveLength(1);
    first.connected = true;
    await signal('bridge:socket-reconnected'); // list voice-1
    expect(request('voice-1', 'chess')).toBe(true); // list voice-1
    await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toHaveLength(1);
  });

  it('AH-S6: a list the server refuses (rate limit or failure) does not shift the answers that follow', async () => {
    currentChannel = voice('voice-0'); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});                       // list voice-0
    await select(voice());                     // list voice-1
    await joinVoice('voice-1');                // list voice-1
    expect(request('voice-1', 'chess')).toBe(true); // list voice-1
    await first.push('error:ratelimit', { event: 'activity:list', message: 'Çok hızlı! Yavaşla.' }); // voice-0 refused
    await first.push('error:message', { event: 'activity:list', message: 'İşlem tamamlanamadı. Lütfen tekrar dene.' }); // voice-1 failed
    await first.push('error:message', { event: 'message:send', message: 'unrelated' });
    await first.push('activity:list_result', null); // voice-1
    expect(first.sent('activity:start')).toEqual([['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }]]);
  });

  it('AH-S7: a socket that is still connecting at the time of a channel change gets nothing until ready', async () => {
    render(ActivityHostPanel);
    await act(() => {});
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    await select(voice());
    await joinVoice('voice-1');
    expect(next.emit).not.toHaveBeenCalled();
    await signal('bridge:socket-ready');
    expect(next.sent('activity:list')).toEqual([['activity:list', { channelId: 'voice-1' }]]);
  });

  it('AH-S8: destroy releases every listener, request entry point and signal', async () => {
    currentChannel = voice(); inVoice = true;
    const { unmount } = render(ActivityHostPanel);
    await act(() => {});
    const captured = [...(first.handlers.get('activity:list_result') ?? [])];
    expect(request('voice-1', 'chess')).toBe(true);
    unmount();
    expect(first.total()).toBe(0);
    expect(BridgeRegistry.has('requestScheduledActivity')).toBe(false);
    first.emit.mockClear();
    const next = fakeSocket('next');
    BridgeRegistry.register('socket', next as never);
    await signal('bridge:socket-ready');
    await signal('bridge:socket-reconnected');
    await select(voice());
    await joinVoice('voice-1');
    await act(() => { for (const h of captured) h(null); });
    expect(first.emit).not.toHaveBeenCalled();
    expect(next.emit).not.toHaveBeenCalled();
    expect(next.total()).toBe(0);
  });

  it('AH-S9: a repeated request while the scheduled start is unanswered does not create a second session', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await first.push('activity:list_result', null); // mount resync
    expect(request('voice-1', 'chess')).toBe(true);
    await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toHaveLength(1);
    expect(request('voice-1', 'chess')).toBe(true); // the user presses "Join activity" again
    await first.push('activity:list_result', null);   // the server has not created it yet
    expect(first.sent('activity:start')).toHaveLength(1);
    await first.push('activity:started', started('s-9'));
    expect(container.querySelector('[data-activity-host="chess"] iframe')).toBeTruthy();
  });

  it('AH-S9: a start refused because a session already runs joins that session instead', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await first.push('activity:list_result', null);
    expect(request('voice-1', 'draw-together')).toBe(true);
    await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toHaveLength(1);
    // Someone else won the race.
    await first.push('activity:error', { message: 'Bu kanalda zaten bir aktivite aktif.' });
    expect(first.sent('activity:list').length).toBeGreaterThanOrEqual(3);
    await first.push('activity:list_result', { ...started('s-other', 'voice-1', 'draw-together'), hostUserId: 'user-2', participants: ['user-2'] });
    expect(container.querySelector('[data-activity-host="draw-together"] iframe')).toBeTruthy();
    expect(first.sent('activity:start')).toHaveLength(1);
  });

  it('AH-S10: the scheduled start waits for the voice-joined confirmation, not the optimistic rtc state', async () => {
    currentChannel = { _id: 'text-1', name: 'genel', type: 'text' };
    render(ActivityHostPanel);
    await act(() => {});
    await select(voice());
    // The voice stage has started joinVoice: rtc reports the channel, the server has not admitted the socket yet.
    inVoice = true;
    expect(request('voice-1', 'chess')).toBe(true);
    for (let i = first.sent('activity:list').length; i > 0; i -= 1) await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toEqual([]);

    await joinVoice('voice-1'); // ChannelStagePanel: joinVoice resolved and rtc agrees
    await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toEqual([['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }]]);
  });

  it('AH-S10: leaving voice withdraws the confirmation', async () => {
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    await joinVoice('voice-1');
    await signal('bridge:voice-left', { reason: 'evicted' });
    expect(request('voice-1', 'chess')).toBe(true);
    for (let i = first.sent('activity:list').length; i > 0; i -= 1) await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toEqual([]);
  });

  it('AH-S10: a confirmation for another voice channel does not authorize this one', async () => {
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    inVoice = true;
    await signal('bridge:voice-joined', { channelId: 'voice-2' });
    expect(request('voice-1', 'chess')).toBe(true);
    for (let i = first.sent('activity:list').length; i > 0; i -= 1) await first.push('activity:list_result', null);
    expect(first.sent('activity:start')).toEqual([]);
  });

  it('authorization: on the replacement socket the start still needs the voice connection', async () => {
    render(ActivityHostPanel);
    await act(() => {});
    const next = fakeSocket('next');
    await replaceSocket(first, next);
    await signal('bridge:socket-ready');
    await select(voice());          // selected, not connected to voice
    expect(request('voice-1', 'chess')).toBe(true);
    await next.push('activity:list_result', null);
    expect(next.sent('activity:start')).toEqual([]);
  });

  // AH-S11–S12: on a pinned SFU node the app socket is in `channel:<id>` but the
  // admitted voice socket (`voice:<id>` room) is the dedicated owner socket. The
  // server authorises activity:* by voice-room membership, so the panel MUST use
  // the media socket. The Azure pinned-node journey failed exactly here: the app
  // socket sent the guest join and received activity:error with no snapshot.
  it('AH-S11: activity traffic uses the admitted media socket, not the app socket', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const owner = fakeSocket('owner');
    await select(voice());
    // The voice stage completed the SFU owner handover before announcing the join.
    rtc.mediaSocket = owner;
    rtc.currentChannelId = 'voice-1';
    await joinVoice('voice-1');

    // The panel moved its listeners and its resync onto the owner socket.
    expect(owner.count('activity:list_result')).toBe(1);
    expect(owner.sent('activity:list')).toEqual([['activity:list', { channelId: 'voice-1' }]]);
    expect(first.count('activity:list_result')).toBe(0);

    await owner.push('activity:list_result', null);
    expect(request('voice-1', 'chess')).toBe(true);
    await owner.push('activity:list_result', null);
    expect(owner.sent('activity:start')).toEqual([['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }]]);
    expect(first.sent('activity:start')).toEqual([]);

    await owner.push('activity:started', started('s-owner'));
    const frame = container.querySelector('[data-activity-host="chess"] iframe');
    expect(frame).toBeTruthy();
    // The page re-announces; the guest join and chess handshake go over the owner socket.
    await act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'chess:ready', channelId: 'voice-1', sessionId: 's-owner' },
        source: frame!.contentWindow,
        origin: 'null',
      }));
    });
    expect(owner.sent('activity:join')).toEqual([['activity:join', { channelId: 'voice-1', sessionId: 's-owner' }]]);
    expect(owner.sent('chess:join')).toEqual([['chess:join', { channelId: 'voice-1' }]]);
    expect(first.sent('activity:join')).toEqual([]);
    expect(first.sent('chess:join')).toEqual([]);
  });

  it('AH-S12: an owner handover rebinds to the new media socket and rebuilds the frame', async () => {
    currentChannel = voice(); inVoice = true;
    const owner1 = fakeSocket('owner1');
    rtc.mediaSocket = owner1;
    rtc.currentChannelId = 'voice-1';
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await joinVoice('voice-1');
    await owner1.push('activity:list_result', null);
    await owner1.push('activity:started', started('s-owner', 'voice-1', 'chess'));
    const firstFrame = container.querySelector('[data-activity-host="chess"] iframe');
    expect(firstFrame).toBeTruthy();

    // The SFU owner changes (recovery redirect). The old owner socket must stop
    // driving the panel and the page must re-announce on the new one so the guest
    // receives a fresh snapshot instead of keeping the stale room membership.
    const owner2 = fakeSocket('owner2');
    rtc.mediaSocket = owner2;
    await signal('bridge:voice-reconnected', { attempt: 1 });

    const secondFrame = container.querySelector('[data-activity-host="chess"] iframe');
    expect(secondFrame).toBeTruthy();
    expect(secondFrame).not.toBe(firstFrame);           // rebuilt
    expect(owner1.total()).toBe(0);                     // no handlers left on the old owner
    expect(owner2.sent('activity:list')).toEqual([['activity:list', { channelId: 'voice-1' }]]);

    await act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'chess:ready', channelId: 'voice-1', sessionId: 's-owner' },
        source: secondFrame!.contentWindow,
        origin: 'null',
      }));
    });
    expect(owner2.sent('activity:join')).toEqual([['activity:join', { channelId: 'voice-1', sessionId: 's-owner' }]]);
    expect(owner2.sent('chess:join')).toEqual([['chess:join', { channelId: 'voice-1' }]]);
    expect(owner1.sent('activity:join')).toEqual([]);
  });

  // AH-S13: the server authorises activity:* by voice-room membership. When the user
  // leaves voice (hang-up, eviction, media loss) the panel must close the running
  // activity and stop using the released SFU owner socket. The Dec 6 Azure pinned-node
  // Draw journey hung here: the guest left voice but its draw panel stayed on screen.
  it('AH-S13: leaving voice closes the active activity and returns to the app socket', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const owner = fakeSocket('owner');
    await select(voice());
    rtc.mediaSocket = owner;
    rtc.currentChannelId = 'voice-1';
    await joinVoice('voice-1');
    await owner.push('activity:list_result', null);
    await owner.push('activity:started', started('s-owner'));
    expect(container.querySelector('[data-activity-host="chess"]')).toBeTruthy();

    inVoice = false;
    rtc.mediaSocket = undefined;   // the SFU owner released the media socket on leave
    await signal('bridge:voice-left', { reason: 'evicted' });

    expect(container.querySelector('[data-activity-host="chess"]')).toBeFalsy();
    expect(owner.total()).toBe(0);                            // detached from the released media socket
    expect(first.count('activity:list_result')).toBe(1);     // listeners are back on the app socket
    expect(first.sent('activity:list').at(-1)).toEqual(['activity:list', { channelId: 'voice-1' }]);
  });

  const announce = (frame: Element | null, sessionId: string) => act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'chess:ready', channelId: 'voice-1', sessionId },
      source: (frame as HTMLIFrameElement).contentWindow,
      origin: 'null',
    }));
  });
  /** In voice on `sock`, with every mount/join lookup answered and the session `s-1` open. */
  async function openSession(sock: FakeSocket) {
    currentChannel = voice(); inVoice = true;
    rtc.mediaSocket = sock;
    rtc.currentChannelId = 'voice-1';
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    for (let i = sock.sent('activity:list').length; i > 0; i -= 1) await sock.push('activity:list_result', null);
    await sock.push('activity:started', started('s-1'));
    return () => container.querySelector('[data-activity-host="chess"] iframe');
  }

  // AH-S14: SFU recovery normally keeps the Socket.IO object and changes its id. The server
  // dropped the old connection's activity and game membership, so the page has to join again.
  it('AH-S14: a voice recovery on the same socket object with a new connection rejoins the session', async () => {
    const sock = Object.assign(first, { id: 'conn-1' });
    const frame = await openSession(sock);
    const before = frame();
    sock.id = 'conn-2';
    await signal('bridge:voice-reconnected', { attempt: 1 });
    expect(frame()).toBeTruthy();
    expect(frame()).not.toBe(before);
    await announce(frame(), 's-1');
    expect(sock.sent('activity:join')).toHaveLength(1);
    expect(sock.sent('chess:join')).toHaveLength(1);
  });

  it('AH-S14: a media-only recovery on the same connection keeps the page', async () => {
    const sock = Object.assign(first, { id: 'conn-1' });
    const frame = await openSession(sock);
    const before = frame();
    await signal('bridge:voice-reconnected', { attempt: 1 });
    expect(frame()).toBe(before);
  });

  // AH-S15: activity:ended / activity:started can be missed while disconnected.
  it('AH-S15: a lookup made for the open session that finds none closes the panel', async () => {
    const frame = await openSession(first);
    await signal('bridge:voice-reconnected', { attempt: 1 });
    await first.push('activity:list_result', null);
    expect(frame()).toBeNull();
  });

  it('AH-S15: a lookup made for the open session that finds a newer one switches to it', async () => {
    const frame = await openSession(first);
    await signal('bridge:voice-reconnected', { attempt: 1 });
    await first.push('activity:list_result', started('s-2'));
    expect(frame()?.getAttribute('src')).toContain('session=s-2');
  });

  it('AH-S15: a null answer to a lookup sent before the session opened does not close it', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {}); // lookup in flight
    await first.push('activity:started', started('s-1'));
    await first.push('activity:list_result', null);
    expect(container.querySelector('iframe')).toBeTruthy();
  });

  // AH-S16: the server stores a session before it clears old game state and broadcasts
  // activity:started, so a lookup can open the session first.
  it('AH-S16: activity:started for the session a lookup already opened leaves a working page', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await first.push('activity:list_result', started('s-1'));
    await first.push('activity:started', started('s-1'));
    await announce(container.querySelector('iframe'), 's-1');
    expect(first.sent('activity:join')).toHaveLength(1);
    expect(first.sent('chess:join')).toHaveLength(1);
  });

  it('AH-S17: losing the app socket does not block a live dedicated media socket', async () => {
    const owner = fakeSocket('owner');
    const frame = await openSession(owner);
    first.connected = false;
    await signal('bridge:socket-disconnected');
    await announce(frame(), 's-1');
    expect(owner.sent('activity:join')).toHaveLength(1);
  });

  it('AH-S18: chess:state after a rejoin reaches the page as the authoritative board', async () => {
    const frame = await openSession(first);
    const post = vi.spyOn((frame() as HTMLIFrameElement).contentWindow!, 'postMessage').mockImplementation(() => {});
    const state = { board: [], turn: 'b', whiteUserId: 'user-1', blackUserId: 'user-2', moveHistory: [] };
    await first.push('chess:state', { color: 'w', state });
    expect(post.mock.calls.map(([message]) => message))
      .toContainEqual(expect.objectContaining({ type: 'chess:move_applied', sessionId: 's-1', state }));
  });
});
