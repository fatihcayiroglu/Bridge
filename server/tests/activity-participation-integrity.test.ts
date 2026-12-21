// server/tests/activity-participation-integrity.test.ts
//
// Who may still act in (or receive from) a Draw / Watch / Chess activity, and who
// its host is, when voice membership and activity joins overlap.
// The real handlers run over an in-memory room router; no Redis, no network.

'use strict';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const mockFindChannel = jest.fn();
jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  canViewChannel: jest.fn().mockResolvedValue(true),
  resolvePermissions: jest.fn().mockResolvedValue(0xffffffff),
  hasPermission: jest.fn().mockReturnValue(true),
}));
jest.mock('../db/repositories', () => ({
  ...jest.requireActual('../db/repositories'),
  Channels: { findById: (...args: unknown[]) => mockFindChannel(...args) },
}));

import { registerActivityHandlers, getActivitySession } from '../socket/handlers/activities';
import { registerDrawTogetherHandlers, drawSessions } from '../socket/handlers/activities/draw-together';
import { registerWatchTogetherHandlers } from '../socket/handlers/activities/watch-together';
import { registerChessHandlers, getChessGame, _clearAllGames_TEST_ONLY } from '../socket/handlers/activities/chess-arbiter';
import { watchSessions } from '../socket/handlers/activities/watch-store';
import { activityStore } from '../socket/handlers/activity-store';

type Received = { event: string; data: Record<string, unknown> };
type Listener = (payload?: unknown) => unknown;

const CH = 'ch-integrity';
let sockets: FakeSocket[] = [];

function deliver(rooms: string | string[], event: string, data: unknown, except?: FakeSocket): void {
  const targets = ([] as string[]).concat(rooms);
  for (const s of sockets) {
    if (s !== except && targets.some(room => s.rooms.has(room))) s.received.push({ event, data: data as Received['data'] });
  }
}

const io = {
  to: (rooms: string | string[]) => ({ emit: (event: string, data: unknown) => { deliver(rooms, event, data); return true; } }),
  in: (room: string) => ({
    fetchSockets: async () => sockets.filter(s => s.rooms.has(room)),
    socketsLeave: (target: string) => { for (const s of sockets) if (s.rooms.has(room)) s.rooms.delete(target); },
  }),
};

class FakeSocket {
  rooms = new Set<string>([`voice:${CH}`, `channel:${CH}`]);
  received: Received[] = [];
  leaveActivitiesForChannel?: (channelId: string) => Promise<void>;
  private listeners = new Map<string, Listener[]>();
  constructor(public id: string, public userId: string) {
    sockets.push(this);
    const user = { _id: userId, displayName: userId, avatarColor: '#123456' };
    registerActivityHandlers(this as never, io as never, userId);
    registerDrawTogetherHandlers(this as never, io as never, user);
    registerWatchTogetherHandlers(this as never, io as never, user);
    registerChessHandlers(this as never, io as never, userId);
  }
  on(event: string, fn: Listener): void { this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]); }
  emit(event: string, data: unknown): void { this.received.push({ event, data: data as Received['data'] }); }
  join(room: string): void { this.rooms.add(room); }
  leave(room: string): void { this.rooms.delete(room); }
  to(room: string) { return { emit: (event: string, data: unknown) => deliver(room, event, data, this) }; }
  async send(event: string, payload?: unknown): Promise<void> {
    for (const fn of this.listeners.get(event) ?? []) await fn(payload);
  }
  got(event: string): Received['data'][] { return this.received.filter(r => r.event === event).map(r => r.data); }
  /** The order used by leaveVoice and by an eviction: room first, then the activity hook. */
  async leaveVoice(): Promise<void> {
    this.rooms.delete(`voice:${CH}`);
    await this.leaveActivitiesForChannel!(CH);
  }
  async disconnect(): Promise<void> { this.rooms.clear(); await this.send('disconnect'); }
}

async function startActivity(host: FakeSocket, activityId: string): Promise<string> {
  await host.send('activity:start', { activityId, channelId: CH, serverId: 'srv-1' });
  return getActivitySession(CH)!.sessionId;
}
const stroke = (id: string) => ({ channelId: CH, strokeId: id, tool: 'pen', color: '#000000', size: 2, opacity: 1, points: [{ x: 1, y: 1 }] });

/** Holds one channel lookup open so a test can change membership in the middle of a join. */
function holdChannelLookup(skip = 0): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { reach = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  for (let i = 0; i < skip; i++) mockFindChannel.mockResolvedValueOnce({ _id: CH, serverId: 'srv-1' });
  mockFindChannel.mockImplementationOnce(async () => { reach(); await gate; return { _id: CH, serverId: 'srv-1' }; });
  return { reached, release };
}

beforeEach(() => {
  sockets = [];
  drawSessions.clear();
  watchSessions.clear();
  activityStore._localSessions_TEST_ONLY.clear();
  _clearAllGames_TEST_ONLY();
  mockFindChannel.mockReset();
  mockFindChannel.mockResolvedValue({ _id: CH, serverId: 'srv-1' });
});

describe('leaving voice ends access to the canvas and the watch room', () => {
  it('AP-1: a member who sent draw:join without activity:join loses the canvas with the voice room', async () => {
    const host = new FakeSocket('s-host', 'host');
    const kicked = new FakeSocket('s-kicked', 'kicked');
    const sessionId = await startActivity(host, 'draw-together');
    await host.send('draw:join', { channelId: CH, sessionId });
    await kicked.send('draw:join', { channelId: CH, sessionId });

    await kicked.leaveVoice();
    await host.send('draw:stroke', stroke('after-kick'));
    await kicked.send('draw:stroke', stroke('intruder'));

    expect(kicked.got('draw:stroke')).toEqual([]);
    expect(host.got('draw:stroke')).toEqual([]);
    expect(drawSessions.get(CH)!.participants.has(kicked.id)).toBe(false);
  });

  it('AP-1: the same holds for wt:join without activity:join', async () => {
    const host = new FakeSocket('s-host', 'host');
    const kicked = new FakeSocket('s-kicked', 'kicked');
    const sessionId = await startActivity(host, 'watch-together');
    await host.send('wt:join', { channelId: CH, sessionId });
    await kicked.send('wt:join', { channelId: CH, sessionId });

    await kicked.leaveVoice();
    await host.send('wt:load', { channelId: CH, videoId: 'dQw4w9WgXcQ' });

    expect(kicked.got('wt:load')).toEqual([]);
    expect(watchSessions.get(CH)!.participants.has(kicked.id)).toBe(false);
  });

  it('AP-1: the rooms are dropped even when the shared state cannot be updated', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'draw-together');
    await guest.send('activity:join', { channelId: CH, sessionId });
    await guest.send('draw:join', { channelId: CH, sessionId });
    const lock = jest.spyOn(activityStore, 'withLock').mockRejectedValueOnce(new Error('lock timeout'));
    try {
      await expect(guest.leaveVoice()).rejects.toThrow('lock timeout');
    } finally {
      lock.mockRestore();
    }
    expect(guest.rooms.has(`draw:${CH}`)).toBe(false);
  });
});

describe('a join that overlaps a voice departure', () => {
  /** Leaves voice while the session write of the pending request is in progress. */
  async function leaveDuringWrite(socket: FakeSocket, request: () => Promise<void>): Promise<void> {
    const realSet = activityStore.set.bind(activityStore);
    const set = jest.spyOn(activityStore, 'set').mockImplementationOnce(async (channelId, session) => {
      await socket.leaveVoice();
      await realSet(channelId, session);
    });
    try { await request(); } finally { set.mockRestore(); }
  }

  it('AP-2: activity:join does not leave a ghost participant', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'chess');
    await leaveDuringWrite(guest, () => guest.send('activity:join', { channelId: CH, sessionId }));
    expect([...getActivitySession(CH)!.participants]).toEqual(['host']);
    expect(guest.got('activity:join_ok')).toEqual([]);
  });

  it('AP-2: activity:start does not leave a session whose host is gone', async () => {
    const host = new FakeSocket('s-host', 'host');
    const peer = new FakeSocket('s-peer', 'peer');
    await leaveDuringWrite(host, () => host.send('activity:start', { activityId: 'chess', channelId: CH, serverId: 'srv-1' }));
    expect(getActivitySession(CH)).toBeUndefined();
    expect(peer.got('activity:started')).toEqual([]);
  });

  it('AP-3: chess:join does not give a seat to a member who left during authorization', async () => {
    const white = new FakeSocket('s-white', 'white');
    const leaver = new FakeSocket('s-leaver', 'leaver');
    await white.send('chess:join', { channelId: CH });
    const lookup = holdChannelLookup();
    const join = leaver.send('chess:join', { channelId: CH });
    await lookup.reached;
    await leaver.leaveVoice();
    lookup.release();
    await join;
    expect((await getChessGame(CH))!.blackUserId).toBeNull();
  });
});

describe('the activity host controls the canvas and the player', () => {
  it('AP-4: the activity host can clear even when a guest joined the canvas first', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'draw-together');
    await guest.send('draw:join', { channelId: CH, sessionId });
    await host.send('draw:join', { channelId: CH, sessionId });

    await host.send('draw:clear', { channelId: CH });
    expect(host.got('draw:error')).toEqual([]);
    expect(guest.got('draw:clear')).toHaveLength(1);
    await guest.send('draw:clear', { channelId: CH });
    expect(guest.got('draw:error')).toHaveLength(1);
    expect(guest.got('draw:clear')).toHaveLength(1);
  });

  it('AP-4: the activity host controls playback even when a guest joined first', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'watch-together');
    await guest.send('wt:join', { channelId: CH, sessionId });
    await host.send('wt:join', { channelId: CH, sessionId });

    expect(host.got('wt:state')[0]).toMatchObject({ hostUserId: 'host' });
    expect(guest.got('wt:host-changed')).toEqual([{ newHostUserId: 'host' }]);
    await host.send('wt:load', { channelId: CH, videoId: 'dQw4w9WgXcQ' });
    expect(guest.got('wt:load')).toHaveLength(1);
  });

  it.each([['draw-together', 'draw'], ['watch-together', 'wt']])(
    'AP-4: when the host moves to a new socket, %s keeps the host user', async (activityId, prefix) => {
      const oldSocket = new FakeSocket('s-host-old', 'host');
      const guest = new FakeSocket('s-guest', 'guest');
      const sessionId = await startActivity(oldSocket, activityId);
      await oldSocket.send(`${prefix}:join`, { channelId: CH, sessionId });
      await guest.send(`${prefix}:join`, { channelId: CH, sessionId });
      // Owner handover: the new socket is admitted before the server notices the old one is gone.
      const newSocket = new FakeSocket('s-host-new', 'host');
      await newSocket.send('activity:join', { channelId: CH, sessionId });
      await newSocket.send(`${prefix}:join`, { channelId: CH, sessionId });
      await oldSocket.disconnect();

      const session = prefix === 'draw' ? drawSessions.get(CH)! : watchSessions.get(CH)!;
      expect(session.hostSocketId).toBe('s-host-new');
      expect(guest.got(`${prefix}:host-changed`).filter(d => d.newHostUserId !== 'host')).toEqual([]);
    });
});

describe('canvas state seen by the remaining participants', () => {
  it('AP-5: a stroke dropped by a disconnect is removed from the peers too', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'draw-together');
    await host.send('draw:join', { channelId: CH, sessionId });
    await guest.send('draw:join', { channelId: CH, sessionId });
    await guest.send('draw:stroke', stroke('unfinished'));
    expect(host.got('draw:stroke')).toHaveLength(1);

    await guest.disconnect();
    expect(host.got('draw:undo')).toEqual([expect.objectContaining({ strokeId: 'unfinished', byUserId: 'guest' })]);
  });

  it('AP-6: participant-left says when the user is still present on another socket', async () => {
    const host = new FakeSocket('s-host', 'host');
    const oldSocket = new FakeSocket('s-guest-old', 'guest');
    const sessionId = await startActivity(host, 'draw-together');
    await host.send('draw:join', { channelId: CH, sessionId });
    await oldSocket.send('draw:join', { channelId: CH, sessionId });
    const newSocket = new FakeSocket('s-guest-new', 'guest');
    await newSocket.send('draw:join', { channelId: CH, sessionId });

    await oldSocket.disconnect();
    expect(host.got('draw:participant-left')).toEqual([expect.objectContaining({ userId: 'guest', stillPresent: true })]);
    await newSocket.disconnect();
    expect(host.got('draw:participant-left')[1]).toMatchObject({ userId: 'guest', stillPresent: false });
  });
});

describe('watch late join', () => {
  it('AP-7: the snapshot includes a host action made while the join was being authorized', async () => {
    const host = new FakeSocket('s-host', 'host');
    const late = new FakeSocket('s-late', 'late');
    const sessionId = await startActivity(host, 'watch-together');
    await host.send('wt:join', { channelId: CH, sessionId });
    await host.send('wt:load', { channelId: CH, videoId: 'dQw4w9WgXcQ' });

    const lookup = holdChannelLookup(1); // the second lookup is the check after the room join
    const join = late.send('wt:join', { channelId: CH, sessionId });
    await lookup.reached;
    await host.send('wt:play', { channelId: CH, positionMs: 5_000 });
    lookup.release();
    await join;

    expect(late.got('wt:state')).toEqual([expect.objectContaining({ playing: true, positionMs: 5_000, revision: 2 })]);
  });

  it('AP-7: a join still being authorized when the session ends is undone', async () => {
    const host = new FakeSocket('s-host', 'host');
    const late = new FakeSocket('s-late', 'late');
    const sessionId = await startActivity(host, 'watch-together');
    await host.send('wt:join', { channelId: CH, sessionId });

    const lookup = holdChannelLookup(1);
    const join = late.send('wt:join', { channelId: CH, sessionId });
    await lookup.reached;
    expect(late.rooms.has(`wt:${CH}`)).toBe(true);
    watchSessions.delete(CH); // the member is still in voice; only the watch session is gone
    lookup.release();
    await join;

    expect(late.got('wt:state')).toEqual([]);
    expect(late.rooms.has(`wt:${CH}`)).toBe(false);
    expect(host.got('wt:participant-joined')).toEqual([]);
  });

  it('AP-4: an unreadable activity store never makes a joining member the playback host', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    const sessionId = await startActivity(host, 'watch-together');
    await guest.send('wt:join', { channelId: CH, sessionId });
    const get = jest.spyOn(activityStore, 'get').mockRejectedValueOnce(new Error('store unavailable'));
    try { await host.send('wt:join', { channelId: CH, sessionId }); } finally { get.mockRestore(); }

    expect(host.got('wt:state')).toEqual([expect.objectContaining({ hostUserId: 'guest' })]);
    expect(guest.got('wt:host-changed')).toEqual([]);
    expect(guest.got('wt:participant-joined')).toHaveLength(1);
  });
});

describe('only the running activity can create its canvas or watch state', () => {
  it.each([
    ['draw-together', 'draw:join', drawSessions],
    ['watch-together', 'wt:join', watchSessions],
  ] as const)('AP-8: %s refuses an invented session id and stays usable', async (activityId, event, store) => {
    const host = new FakeSocket('s-host', 'host');
    const intruder = new FakeSocket('s-intruder', 'intruder');
    const sessionId = await startActivity(host, activityId);
    await intruder.send(event, { channelId: CH, sessionId: 'invented' }).catch(() => undefined);
    expect(store.get(CH)).toBeUndefined();
    await host.send(event, { channelId: CH, sessionId });
    expect(store.get(CH)!.sessionId).toBe(sessionId);
    expect(store.get(CH)!.participants.has(host.id)).toBe(true);
  });
});

describe('one activity ending while the next one starts', () => {
  it('AP-9: late cleanup leaves the new canvas alone, and activity:ended names the old session', async () => {
    const first = new FakeSocket('s-first', 'first');
    const second = new FakeSocket('s-second', 'second');
    const oldId = await startActivity(first, 'draw-together');
    const realDel = activityStore.del.bind(activityStore);
    let newId = '';
    // The next activity starts right after the old one leaves the store, before its cleanup.
    const del = jest.spyOn(activityStore, 'del').mockImplementationOnce(async (channelId: string) => {
      await realDel(channelId);
      const { withLock } = activityStore;
      activityStore.withLock = (_id, fn) => fn();
      try { newId = await startActivity(second, 'draw-together'); } finally { activityStore.withLock = withLock; }
      await second.send('draw:join', { channelId: CH, sessionId: newId });
    });
    await first.send('activity:leave', { channelId: CH });
    del.mockRestore();

    expect(drawSessions.get(CH)!.sessionId).toBe(newId);
    expect(second.rooms.has(`draw:${CH}`)).toBe(true);
    expect(second.got('activity:ended')).toEqual([{ channelId: CH, sessionId: oldId }]);
  });

  it('AP-10: the cluster-wide liveness question is never asked while the activity lock is held', async () => {
    const host = new FakeSocket('s-host', 'host');
    const guest = new FakeSocket('s-guest', 'guest');
    let locked = 0;
    const askedWhileLocked: boolean[] = [];
    const realLock = activityStore.withLock;
    const realIn = io.in;
    activityStore.withLock = (id, fn) => realLock.call(activityStore, id, async () => { locked++; try { return await fn(); } finally { locked--; } }) as never;
    io.in = (room: string) => { askedWhileLocked.push(locked > 0); return realIn(room); };
    try {
      const sessionId = await startActivity(host, 'draw-together');
      askedWhileLocked.length = 0;
      await guest.send('activity:join', { channelId: CH, sessionId });
      expect(guest.got('activity:join_ok')).toHaveLength(1);
      await guest.send('activity:start', { activityId: 'draw-together', channelId: CH, serverId: 'srv-1' });
      expect(guest.got('activity:error')).toHaveLength(1);
    } finally { activityStore.withLock = realLock; io.in = realIn; }
    expect(askedWhileLocked).toEqual([false, false]);
  });
});
