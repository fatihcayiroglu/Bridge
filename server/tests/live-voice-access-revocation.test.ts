// server/tests/live-voice-access-revocation.test.ts
//
// P2 media lab (real browsers, real mediasoup, two nodes): revoking CONNECT or
// SPEAK on a voice channel, or timing a member out, while the member was in an
// established call left the media flowing — the SFU checks those permissions
// only when an operation starts, and the live re-check only knew VIEW. The
// re-check now also enforces voice access for sockets in a voice room.

const mockFindIdsByServer = jest.fn();
const mockFindMember = jest.fn();
jest.mock('../db/repositories', () => ({
  Channels: { findIdsByServer: (...args: unknown[]) => mockFindIdsByServer(...args) },
  Threads: { findById: jest.fn(async () => null) },
  Members: { findOne: (...args: unknown[]) => mockFindMember(...args) },
}));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
const mockCanView = jest.fn();
const mockResolve = jest.fn();
jest.mock('../lib/permissions', () => {
  const actual = jest.requireActual('../lib/permissions');
  return {
    ...actual,
    canViewChannel: (...args: unknown[]) => mockCanView(...args),
    resolvePermissions: (...args: unknown[]) => mockResolve(...args),
  };
});

import {
  bindVoiceEvictionClusterControl,
  evictSocketsWithoutChannelAccess,
  evictUserFromServerRooms,
  registerLocalVoiceEvictor,
  registerLocalVoicePublishRevoker,
  revokeVoicePublishingEverywhere,
} from '../lib/liveMembership';
import { recheckLiveAccess, registerLiveAccessRecheck } from '../lib/liveAccessRecheck';
import { PERMS } from '../lib/permissions';
import { sfuPeers } from '../socket/handlers/mediasoup/rooms';

const VOICE = PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.SPEAK;

function socket(id: string, rooms: string[]) {
  const s = {
    id,
    rooms: new Set(rooms),
    data: { userId: 'u1' },
    currentVoiceChannel: 'vc1' as string | undefined,
    currentVoiceServer: 's1' as string | undefined,
    leave: jest.fn(async (room: string) => { s.rooms.delete(room); }),
    emit: jest.fn(),
  };
  return s;
}

function io(sockets: unknown[]) {
  const cluster = new Map<string, (p: unknown) => unknown>();
  const serverSide: Array<{ event: string; payload: unknown }> = [];
  return {
    cluster, serverSide,
    on(event: string, fn: (p: unknown) => unknown) { cluster.set(event, fn); },
    serverSideEmit(event: string, payload: unknown) { serverSide.push({ event, payload }); },
    in: jest.fn(() => ({ fetchSockets: async () => sockets })),
  };
}

const evictor = jest.fn(async () => undefined);
const revoker = jest.fn(async () => undefined);

beforeEach(() => {
  jest.clearAllMocks();
  mockFindIdsByServer.mockResolvedValue(['vc1', 'tc1']);
  mockCanView.mockResolvedValue(true);
  mockFindMember.mockResolvedValue({ timeoutUntil: null });
  mockResolve.mockResolvedValue(VOICE);
  registerLocalVoiceEvictor(evictor);
  registerLocalVoicePublishRevoker(revoker);
});
afterEach(() => {
  registerLocalVoiceEvictor(null);
  registerLocalVoicePublishRevoker(null);
  delete process.env.REDIS_URL;
  sfuPeers.clear();
});

describe('live voice access re-check (VIEW kept)', () => {
  it('CONNECT revoked: the voice session is evicted, the text channel room is kept', async () => {
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.SPEAK);
    const s = socket('sock-1', ['server:s1', 'channel:vc1', 'voice:vc1']);
    await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', 'vc1');
    expect(evictor).toHaveBeenCalledWith(expect.anything(), 'u1', ['vc1']);
    expect(s.rooms.has('voice:vc1')).toBe(false);
    expect(s.rooms.has('channel:vc1')).toBe(true);
    expect(s.currentVoiceChannel).toBeUndefined();
    expect(revoker).not.toHaveBeenCalled();
  });

  it('member timed out: the voice session is evicted', async () => {
    mockFindMember.mockResolvedValue({ timeoutUntil: Date.now() + 60_000 });
    const s = socket('sock-1', ['server:s1', 'voice:vc1']);
    await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', null);
    expect(evictor).toHaveBeenCalledWith(expect.anything(), 'u1', ['vc1']);
    expect(s.rooms.has('voice:vc1')).toBe(false);
  });

  it('SPEAK revoked: publishing is revoked everywhere, listening stays', async () => {
    process.env.REDIS_URL = 'redis://cluster.test:6379';
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.CONNECT);
    const s = socket('sock-1', ['server:s1', 'voice:vc1']);
    const bus = io([s]);
    await evictSocketsWithoutChannelAccess(bus as never, 's1', 'vc1');
    expect(revoker).toHaveBeenCalledWith(bus, 'u1', 'vc1');
    expect(bus.serverSide).toEqual([
      { event: 'membership:detached-voice-policy', payload: { serverId: 's1', channelIds: ['vc1'], channelGone: false } },
      { event: 'membership:voice-publish-revoke', payload: { userId: 'u1', channelId: 'vc1' } },
    ]);
    expect(evictor).not.toHaveBeenCalled();
    expect(s.rooms.has('voice:vc1')).toBe(true);
  });

  it('two sockets of one user (app + dedicated SFU socket) trigger one eviction', async () => {
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS);
    const a = socket('sock-app', ['server:s1', 'voice:vc1']);
    const b = socket('sock-sfu', ['server:s1', 'voice:vc1']);
    await evictSocketsWithoutChannelAccess(io([a, b]) as never, 's1', 'vc1');
    expect(evictor).toHaveBeenCalledTimes(1);
    expect(a.rooms.has('voice:vc1')).toBe(false);
    expect(b.rooms.has('voice:vc1')).toBe(false);
  });

  it('negative control: full voice access changes nothing', async () => {
    const s = socket('sock-1', ['server:s1', 'channel:vc1', 'voice:vc1']);
    const leaves = await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', 'vc1');
    expect(leaves).toBe(0);
    expect(evictor).not.toHaveBeenCalled();
    expect(revoker).not.toHaveBeenCalled();
    expect(s.rooms.has('voice:vc1')).toBe(true);
  });

  it('negative control: a socket that is not in the voice room is never checked for voice access', async () => {
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS);
    const s = socket('sock-1', ['server:s1', 'channel:vc1']);
    await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', 'vc1');
    expect(mockResolve).not.toHaveBeenCalled();
    expect(evictor).not.toHaveBeenCalled();
  });
});

describe('publish revocation reaches the room owner', () => {
  it('single-node deployments revoke locally and broadcast nothing', async () => {
    const bus = io([]);
    await revokeVoicePublishingEverywhere(bus as never, 'u1', 'vc1');
    expect(revoker).toHaveBeenCalledWith(bus, 'u1', 'vc1');
    expect(bus.serverSide).toEqual([]);
  });

  it('the cluster listener runs the local revoker only for well-formed payloads', async () => {
    const bus = io([]);
    bindVoiceEvictionClusterControl(bus as never);
    const listener = bus.cluster.get('membership:voice-publish-revoke')!;
    for (const bad of [null, [], 'x', { userId: 'u1' }, { channelId: 'vc1' }, { userId: 7, channelId: 'vc1' }, { userId: 'u1', channelId: '' }]) {
      listener(bad);
    }
    await new Promise(r => setImmediate(r));
    expect(revoker).not.toHaveBeenCalled();
    listener({ userId: 'u1', channelId: 'vc1' });
    await new Promise(r => setImmediate(r));
    expect(revoker).toHaveBeenCalledWith(bus, 'u1', 'vc1');
  });
});

describe('P7 D2 channelGone: an expired channel evicts every live room member', () => {
  function detached(id: string, channelId: string) {
    const close = jest.fn();
    sfuPeers.set(id, { userId: 'u1', channelId, serverId: 's1', sendTransport: { close },
      producers: new Map(), consumers: new Map() } as never);
    return close;
  }

  it('evicts a detached SFU peer locally when its last socket has already left the adapter', async () => {
    const close = detached('detached', 'vc1');
    const unaffected = detached('unaffected', 'vc2');
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS);

    await evictSocketsWithoutChannelAccess(io([]) as never, 's1', 'vc1');

    expect(close).toHaveBeenCalledTimes(1);
    expect(sfuPeers.has('detached')).toBe(false);
    expect(sfuPeers.has('unaffected')).toBe(true);
    expect(unaffected).not.toHaveBeenCalled();
  });

  it('honors channel expiry on the SFU owner when the revoking node has no socket to enumerate', async () => {
    const close = detached('remote-detached', 'vc1');
    const bus = io([]);
    bindVoiceEvictionClusterControl(bus as never);
    const listener = bus.cluster.get('membership:detached-voice-policy')!;
    listener({ serverId: 's1', channelIds: [null], channelGone: true });
    expect(close).not.toHaveBeenCalled();

    listener({ serverId: 's1', channelIds: ['vc1'], channelGone: true });
    await new Promise(resolve => setImmediate(resolve));

    expect(close).toHaveBeenCalledTimes(1);
    expect(sfuPeers.has('remote-detached')).toBe(false);
    expect(mockCanView).not.toHaveBeenCalled();
  });

  it('evicts text and voice rooms although permissions still resolve (the claimed row is draining)', async () => {
    const s = socket('sock-1', ['server:s1', 'channel:vc1', 'voice:vc1', 'channel:tc1']);
    await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', 'vc1', { channelGone: true });
    expect(mockCanView).not.toHaveBeenCalled();
    expect(evictor).toHaveBeenCalledWith(expect.anything(), 'u1', ['vc1']);
    expect(s.rooms.has('voice:vc1')).toBe(false);
    expect(s.rooms.has('channel:vc1')).toBe(false);
    expect(s.rooms.has('channel:tc1')).toBe(true);  // other channels untouched
    expect(s.currentVoiceChannel).toBeUndefined();
    expect(s.emit).toHaveBeenCalledWith('channel:access-revoked', { serverId: 's1', channelId: 'vc1' });
  });

  it('without channelGone the same socket keeps rooms it may still view (control)', async () => {
    const s = socket('sock-1', ['server:s1', 'channel:vc1']);
    await evictSocketsWithoutChannelAccess(io([s]) as never, 's1', 'vc1');
    expect(s.rooms.has('channel:vc1')).toBe(true);
  });
});

describe('eviction reaches sockets that are easy to miss', () => {
  /** Rooms behave as in Socket.IO; `hung` makes every cluster-wide lookup fail. */
  function roomIo(sockets: Array<ReturnType<typeof socket>>, hung = false) {
    const bus = io([]);
    const matching = (rooms: string | string[]) => sockets.filter(s => ([] as string[]).concat(rooms).some(r => s.rooms.has(r)));
    const disconnected: string[] = [];
    return Object.assign(bus, {
      disconnected,
      in: jest.fn((rooms: string | string[]) => ({
        fetchSockets: async () => { if (hung) throw new Error('timeout reached: no response from a node'); return matching(rooms); },
        local: { fetchSockets: async () => matching(rooms) },
      })),
    });
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));

  it('a member in voice without the server room is evicted too', async () => {
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS);
    const s = socket('sock-1', ['user:u1', 'voice:vc1', 'draw:vc1']);
    await evictSocketsWithoutChannelAccess(roomIo([s]) as never, 's1', null);
    expect([...s.rooms]).toEqual(['user:u1']);
  });

  it('CONNECT loss leaves the activity rooms even when the voice leave path fails', async () => {
    mockResolve.mockResolvedValue(PERMS.VIEW_CHANNELS);
    evictor.mockRejectedValueOnce(new Error('roster lock timeout') as never);
    const s = socket('sock-1', ['server:s1', 'channel:vc1', 'voice:vc1', 'draw:vc1', 'wt:vc1']);
    await evictSocketsWithoutChannelAccess(roomIo([s]) as never, 's1', 'vc1');
    expect([...s.rooms]).toEqual(['server:s1', 'channel:vc1']);
  });

  it('an unresponsive node does not stop a permission eviction on the others', async () => {
    process.env.REDIS_URL = 'redis://cluster.test:6379';
    mockCanView.mockResolvedValue(false);
    const here = socket('here', ['server:s1', 'voice:vc1']);
    const bus = roomIo([here], true);
    await expect(evictSocketsWithoutChannelAccess(bus as never, 's1', 'vc1')).rejects.toThrow('no response');
    expect(here.rooms.has('voice:vc1')).toBe(false);

    const request = bus.serverSide.find(e => (e.payload as { recheckSockets?: boolean }).recheckSockets)!;
    const there = socket('there', ['server:s1', 'voice:vc1']);
    const other = roomIo([there], true);
    bindVoiceEvictionClusterControl(other as never);
    other.cluster.get(request.event)!(request.payload);
    await settle();
    expect(there.rooms.has('voice:vc1')).toBe(false);
  });

  it('an unresponsive node does not stop a kick on the others', async () => {
    process.env.REDIS_URL = 'redis://cluster.test:6379';
    const rooms = ['user:u1', 'server:s1', 'voice:vc1', 'draw:vc1'];
    const here = socket('here', rooms);
    const bus = roomIo([here], true);
    await expect(evictUserFromServerRooms(bus as never, 'u1', 's1')).rejects.toThrow('no response');
    expect([...here.rooms]).toEqual(['user:u1']);

    const request = bus.serverSide.find(e => e.event === 'membership:member-evict')!;
    const there = socket('there', rooms);
    const other = roomIo([there], true);
    bindVoiceEvictionClusterControl(other as never);
    for (const bad of [null, [], {}, { userId: 'u1' }, { userId: '', serverId: 's1' }]) other.cluster.get(request.event)!(bad);
    await settle();
    expect(there.rooms.size).toBe(4);
    other.cluster.get(request.event)!(request.payload);
    await settle();
    expect([...there.rooms]).toEqual(['user:u1']);
  });

  it('recheckLiveAccess: deleted channels evict everyone, a member change only that member', async () => {
    const a = socket('a', ['user:u1', 'voice:vc1', 'draw:vc1']);
    const b = socket('b', ['user:u2', 'voice:vc1']);
    const bus = roomIo([a, b]);
    bindVoiceEvictionClusterControl(bus as never);
    mockFindMember.mockResolvedValue({ timeoutUntil: Date.now() + 60_000 });
    recheckLiveAccess('s1', { userId: 'u1' });
    await settle();
    expect([...a.rooms]).toEqual(['user:u1']);
    expect(b.rooms.has('voice:vc1')).toBe(true);

    recheckLiveAccess('s1', { deletedChannelIds: [] });
    await settle();
    expect(b.rooms.has('voice:vc1')).toBe(true);
    recheckLiveAccess('s1', { deletedChannelIds: ['vc1'] });
    await settle();
    expect(b.rooms.has('voice:vc1')).toBe(false);
  });

  it('recheckLiveAccess never throws into the write that triggered it', async () => {
    registerLiveAccessRecheck(async () => { throw new Error('adapter down'); });
    expect(() => recheckLiveAccess('s1')).not.toThrow();
    await settle();
    registerLiveAccessRecheck(null);
    expect(() => recheckLiveAccess('s1')).not.toThrow();
  });
});
