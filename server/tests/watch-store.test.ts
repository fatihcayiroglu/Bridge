process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const get = jest.fn(), set = jest.fn(), del = jest.fn(), withKeyLock = jest.fn();
let available = false;

jest.mock('../lib/redisAdapter', () => ({
  isRedisAvailable: () => available,
  cache: {
    getAuthoritative: get,
    setAuthoritative: set,
    delAuthoritative: del,
    withKeyLock,
  },
}));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { warn: jest.fn() } }));

import { watchStore, watchSessions } from '../socket/handlers/activities/watch-store';
import type { WatchSession } from '../socket/handlers/activities/watch-together';

function session(): WatchSession {
  return {
    sessionId: 'sess-1',
    channelId: 'ch-1',
    videoId: 'dQw4w9WgXcQ',
    playing: true,
    positionMs: 42_000,
    updatedAt: 1_000,
    revision: 3,
    participants: new Map([['sock-a', { userId: 'u1', displayName: 'A' }]]),
    hostSocketId: 'sock-a',
    createdAt: 500,
    queue: [{ id: 'q1', videoId: 'aaaaaaaaaaa', addedBy: 'u1', addedByName: 'A' }],
    handedOver: true,
  };
}

describe('watchStore authoritative session contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    available = false;
    watchSessions.clear();
    withKeyLock.mockImplementation(async (_key: string, fn: () => Promise<unknown>) => fn());
  });

  it('single-node mode preserves playback state locally', async () => {
    const s = session();
    await watchStore.set('ch-1', s);
    expect(await watchStore.get('ch-1')).toBe(s);
    await watchStore.del('ch-1');
    expect(await watchStore.get('ch-1')).toBeNull();
  });

  it('rejects a session written under a different channel id', async () => {
    await expect(watchStore.set('ch-2', session())).rejects.toThrow(/channel mismatch/);
  });

  it('Redis mode serializes participants and rebuilds the Map on read', async () => {
    available = true;
    await watchStore.set('ch-1', session());
    const persisted = set.mock.calls[0][1];
    expect(persisted.participants).toEqual([['sock-a', { userId: 'u1', displayName: 'A' }]]);

    get.mockResolvedValueOnce(persisted);
    const restored = await watchStore.get('ch-1');
    expect(restored).toMatchObject({
      sessionId: 'sess-1', channelId: 'ch-1', videoId: 'dQw4w9WgXcQ',
      playing: true, positionMs: 42_000, revision: 3, hostSocketId: 'sock-a',
    });
    expect(restored?.participants).toBeInstanceOf(Map);
    expect(restored?.participants.get('sock-a')?.userId).toBe('u1');
    expect(restored).toMatchObject({ queue: [{ id: 'q1', videoId: 'aaaaaaaaaaa', addedBy: 'u1', addedByName: 'A' }], handedOver: true });
  });

  it('a session kept before the queue existed has none; a broken queue is refused', async () => {
    available = true;
    const old = { sessionId: 'sess-1', channelId: 'ch-1', videoId: null, playing: false, positionMs: 0, updatedAt: 1, revision: 0, participants: [], hostSocketId: 's', createdAt: 1 };
    get.mockResolvedValueOnce(old);
    expect(await watchStore.get('ch-1')).toMatchObject({ queue: [], handedOver: false });
    get.mockResolvedValueOnce({ ...old, queue: 'x' });
    await expect(watchStore.get('ch-1')).rejects.toThrow(/Invalid persisted watch queue/);
    get.mockResolvedValueOnce({ ...old, queue: [{ id: 'q', videoId: 1 }] });
    await expect(watchStore.get('ch-1')).rejects.toThrow(/Invalid persisted watch queue item/);
    get.mockResolvedValueOnce({ ...old, queue: [null] });
    await expect(watchStore.get('ch-1')).rejects.toThrow(/Invalid persisted watch queue item/);
  });

  it('corrupt shared state is rejected instead of falling back to an empty session', async () => {
    available = true;
    get.mockResolvedValueOnce({
      sessionId: 'sess-1', channelId: 'ch-1', videoId: null,
      playing: false, positionMs: 0, updatedAt: 1, revision: 0,
      participants: [{ not: 'a tuple' }], hostSocketId: 'sock-a', createdAt: 1,
    });
    await expect(watchStore.get('ch-1')).rejects.toThrow(/Invalid persisted watch participant/);
    expect(watchSessions.size).toBe(0);
  });

  it('rejects a persisted session for the wrong channel', async () => {
    available = true;
    const s = session();
    get.mockResolvedValueOnce({
      sessionId: s.sessionId, channelId: 'other',
      videoId: s.videoId, playing: s.playing, positionMs: s.positionMs,
      updatedAt: s.updatedAt, revision: s.revision,
      participants: [['sock-a', { userId: 'u1', displayName: 'A' }]],
      hostSocketId: s.hostSocketId, createdAt: s.createdAt,
    });
    await expect(watchStore.get('ch-1')).rejects.toThrow(/Invalid persisted watch session/);
  });

  it('returns null when the authoritative store has no session', async () => {
    available = true;
    get.mockResolvedValueOnce(null);
    await expect(watchStore.get('ch-1')).resolves.toBeNull();
  });

  it('Redis read failure without configured Redis falls back to the local mirror', async () => {
    available = true;
    const s = session();
    watchSessions.set('ch-1', s);
    get.mockRejectedValueOnce(new Error('redis down'));
    await expect(watchStore.get('ch-1')).resolves.toBe(s);
  });

  it('Redis write failure without configured Redis falls back to the local mirror', async () => {
    available = true;
    const s = session();
    set.mockRejectedValueOnce(new Error('redis down'));
    await watchStore.set('ch-1', s);
    expect(watchSessions.get('ch-1')).toBe(s);
  });

  it('Redis delete removes the authoritative session', async () => {
    available = true;
    watchSessions.set('ch-1', session());
    await watchStore.del('ch-1');
    expect(del).toHaveBeenCalledWith('wt:session:ch-1');
  });

  it('Redis delete failure without configured Redis deletes the local mirror', async () => {
    available = true;
    watchSessions.set('ch-1', session());
    del.mockRejectedValueOnce(new Error('redis down'));
    await watchStore.del('ch-1');
    expect(watchSessions.has('ch-1')).toBe(false);
  });

  it('mutations use the shared distributed lock owner', async () => {
    await watchStore.withLock('ch-1', async () => 7);
    expect(withKeyLock).toHaveBeenCalledWith(
      'watch-session:ch-1',
      expect.any(Function),
      expect.objectContaining({ leaseSeconds: 5, waitMs: 2_000, retryMs: 10 }),
    );
  });

  it('rejects invalid lock channel ids', async () => {
    await expect(watchStore.withLock('', async () => 1)).rejects.toThrow(/Invalid watch channel id/);
    await expect(watchStore.withLock('x'.repeat(257), async () => 1)).rejects.toThrow(/Invalid watch channel id/);
  });
});

describe('watchStore fail-closed when Redis is configured but unavailable', () => {
  let configuredStore: typeof watchStore;

  beforeAll(() => {
    jest.resetModules();
    process.env.REDIS_URL = 'redis://localhost:6379';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../socket/handlers/activities/watch-store') as { watchStore: typeof watchStore };
    configuredStore = mod.watchStore;
    delete process.env.REDIS_URL;
  });

  beforeEach(() => {
    available = false;
  });

  it('get/set/del reject instead of silently mutating a non-authoritative local map', async () => {
    await expect(configuredStore.get('ch-1')).rejects.toThrow(/coordination unavailable during get/);
    await expect(configuredStore.set('ch-1', session())).rejects.toThrow(/coordination unavailable during set/);
    await expect(configuredStore.del('ch-1')).rejects.toThrow(/coordination unavailable during delete/);
  });
});
