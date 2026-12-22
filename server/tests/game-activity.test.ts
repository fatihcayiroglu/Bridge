// X-P8-D / P8-06 — game activity presence: validation, per-viewer visibility, blocking, no oracle, fail-closed.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const mockFindFriendship = jest.fn();
const mockFindByUser = jest.fn();
const mockIsDmBlocked = jest.fn();
const mockPresenceVisible = jest.fn();
jest.mock('../db/repositories', () => ({
  Social: { findFriendship: (...a: unknown[]) => mockFindFriendship(...a) },
  Members: { findByUser: (...a: unknown[]) => mockFindByUser(...a) },
  Users: { findById: jest.fn(async (id: string) => ({ _id: id, id, username: id, tokenVersion: 0 })) },
}));
jest.mock('../lib/dmAccessPolicy', () => ({ isDmBlocked: (...a: unknown[]) => mockIsDmBlocked(...a) }));
jest.mock('../lib/presenceCache', () => ({ isPresenceVisible: (...a: unknown[]) => mockPresenceVisible(...a) }));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_q: unknown, _s: unknown, n: () => void) => n() } }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import gameActivityRouter from '../routes/gameActivity';
import { cache } from '../lib/redisAdapter';
import {
  ACTIVITY_TTL_SECONDS, MAX_LOOKUP, _resetActivityThrottle_TEST_ONLY, activityForViewer, clearActivity, getOwnActivity,
  lookupActivities, relationOf, setActivity, type RelationSources,
} from '../lib/gameActivity';

const tok = (id: string) => jwt.sign({ id, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const app = () => { const a = express(); a.use(express.json()); a.use('/api/v1/game-activity', gameActivityRouter); return a; };
const P = { gameId: 'bridge.chess', state: 'In a match', detail: 'Blitz', partyId: 'p1', partySize: 2, partyMax: 4 };

/** alice (target) and the viewers: bob = friend, carol = shares a community, dave = stranger, eve = blocked. */
const servers: Record<string, string[]> = { alice: ['s1'], bob: ['s9'], carol: ['s1'], dave: ['s7'], eve: ['s1'] };
const src = (over: Partial<RelationSources> = {}): RelationSources => ({
  isBlocked: async (a, b) => [a, b].includes('eve') && [a, b].includes('alice'),
  isFriend: async (a, b) => [a, b].includes('bob') && [a, b].includes('alice'),
  serverIds: async (u) => servers[u] ?? [],
  presenceVisible: async () => true,
  ...over,
});

beforeEach(async () => {
  _resetActivityThrottle_TEST_ONLY();
  for (const u of ['alice', 'bob', 'carol', 'dave', 'eve']) await clearActivity(u);
  jest.restoreAllMocks();
  mockFindFriendship.mockReset(); mockFindByUser.mockReset(); mockIsDmBlocked.mockReset(); mockPresenceVisible.mockReset();
});

describe('setActivity', () => {
  test('stores a validated activity with the visibility and the TTL', async () => {
    const spy = jest.spyOn(cache, 'setAuthoritative');
    const r = await setActivity('alice', P, 'everyone', 1_000_000);
    expect(r.ok).toBe(true);
    expect(spy).toHaveBeenCalledWith('gameact:alice', expect.objectContaining({ visibility: 'everyone' }), ACTIVITY_TTL_SECONDS);
    expect((await getOwnActivity('alice'))!.presence.state).toBe('In a match');
  });

  test('refuses invalid presence (links, control chars, bad ids) and unknown visibilities', async () => {
    expect(await setActivity('alice', { ...P, state: 'go to www.evil.com' }, 'everyone')).toMatchObject({ ok: false, code: 'invalid' });
    expect(await setActivity('alice', { ...P, state: 'a‮b' }, 'everyone')).toMatchObject({ ok: false, code: 'invalid' });
    expect(await setActivity('alice', { ...P, gameId: 'X' }, 'everyone')).toMatchObject({ ok: false, code: 'invalid', reason: 'bad_game_id' });
    expect(await setActivity('alice', P, 'party')).toEqual({ ok: false, code: 'bad_visibility' });
    expect(await setActivity('alice', P, undefined)).toEqual({ ok: false, code: 'bad_visibility' });
    expect(await getOwnActivity('alice')).toBeNull();
  });

  test('updates are throttled per user', async () => {
    const now = 5_000_000;
    for (let i = 0; i < 3; i += 1) expect((await setActivity('alice', P, 'everyone', now)).ok).toBe(true);
    expect(await setActivity('alice', P, 'everyone', now)).toEqual({ ok: false, code: 'rate_limited' });
    expect((await setActivity('bob', P, 'everyone', now)).ok).toBe(true);
  });

  test('a corrupt stored value is treated as no activity', async () => {
    await cache.setAuthoritative('gameact:alice', { presence: P, visibility: 'party' }, 60);
    expect(await getOwnActivity('alice')).toBeNull();
  });
});

describe('who sees what', () => {
  test('relations: self, blocked (either way), friend, shared community, stranger', async () => {
    expect(await relationOf('alice', 'alice', src())).toBe('self');
    expect(await relationOf('eve', 'alice', src())).toBe('blocked');
    expect(await relationOf('alice', 'eve', src())).toBe('blocked');
    expect(await relationOf('bob', 'alice', src())).toBe('friend');
    expect(await relationOf('carol', 'alice', src())).toBe('member');
    expect(await relationOf('dave', 'alice', src())).toBe('stranger');
  });

  test.each([
    ['everyone', { alice: true, bob: true, carol: true, dave: false, eve: false }],
    ['friends', { alice: true, bob: true, carol: false, dave: false, eve: false }],
    ['hidden', { alice: true, bob: false, carol: false, dave: false, eve: false }],
  ] as const)('visibility %s', async (visibility, expected) => {
    await setActivity('alice', P, visibility);
    for (const [viewer, sees] of Object.entries(expected)) {
      const v = await activityForViewer(viewer, 'alice', src());
      expect([viewer, Boolean(v)]).toEqual([viewer, sees]);
    }
  });

  test('party details reach only the owner; others get the public fields only', async () => {
    await setActivity('alice', P, 'everyone');
    expect(await activityForViewer('alice', 'alice', src())).toMatchObject({ party: { size: 2, max: 4 } });
    const other = await activityForViewer('carol', 'alice', src());
    expect(other).toEqual({ gameId: 'bridge.chess', state: 'In a match', detail: 'Blitz', startedAt: expect.any(Number) });
    expect(JSON.stringify(other)).not.toContain('p1');
  });

  test('"appear offline" hides the activity from everyone but the owner', async () => {
    await setActivity('alice', P, 'everyone');
    const s = src({ presenceVisible: async () => false });
    expect(await activityForViewer('bob', 'alice', s)).toBeNull();
    expect(await activityForViewer('alice', 'alice', s)).not.toBeNull();
  });

  test('a store failure shows nothing (fail closed)', async () => {
    await setActivity('alice', P, 'everyone');
    jest.spyOn(cache, 'getAuthoritative').mockRejectedValueOnce(new Error('redis down'));
    expect(await activityForViewer('bob', 'alice', src())).toBeNull();
  });

  test('batch lookup returns only visible entries, deduplicated and bounded', async () => {
    await setActivity('alice', P, 'friends');
    await setActivity('carol', { ...P, gameId: 'bridge.golf' }, 'everyone');
    const out = await lookupActivities('bob', ['alice', 'carol', 'alice', 'nobody'], src());
    expect(Object.keys(out).sort()).toEqual(['alice']);
    const reads = jest.spyOn(cache, 'getAuthoritative');
    const serverIds = jest.fn(async (u: string) => servers[u] ?? []);
    reads.mockClear();
    await lookupActivities('dave', Array.from({ length: MAX_LOOKUP + 20 }, (_, i) => `u${i}`), src({ serverIds }));
    expect(reads).toHaveBeenCalledTimes(MAX_LOOKUP);            // at most MAX_LOOKUP targets are read
    expect(serverIds).toHaveBeenCalledTimes(1);                  // targets without an activity cost no relation lookup
  });
});

describe('HTTP /api/v1/game-activity', () => {
  beforeEach(() => {
    mockIsDmBlocked.mockResolvedValue(false);
    mockPresenceVisible.mockResolvedValue(true);
    mockFindFriendship.mockResolvedValue(null);
    mockFindByUser.mockImplementation(async (u: string) => (servers[u] ?? []).map((serverId) => ({ serverId })));
  });

  test('set, read, look up and clear through the real routes and relation sources', async () => {
    const put = await request(app()).put('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`).send({ presence: P, visibility: 'everyone' });
    expect(put.status).toBe(200);
    const me = await request(app()).get('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`);
    expect(me.body.activity.visibility).toBe('everyone');
    expect(me.headers['cache-control']).toBe('private, no-store');
    const look = await request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok('carol')}`).send({ userIds: ['alice'] });
    expect(look.body.activities.alice.state).toBe('In a match');
    const stranger = await request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok('dave')}`).send({ userIds: ['alice'] });
    expect(stranger.body.activities).toEqual({});
    mockFindFriendship.mockResolvedValue({ status: 'accepted' });
    expect((await request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok('dave')}`).send({ userIds: ['alice'] })).body.activities.alice).toBeDefined();
    mockIsDmBlocked.mockResolvedValue(true);
    expect((await request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok('carol')}`).send({ userIds: ['alice'] })).body.activities).toEqual({});
    expect((await request(app()).delete('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`)).status).toBe(200);
    expect((await request(app()).get('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`)).body.activity).toBeNull();
  });

  test('bad input, throttling, unavailable store and missing auth', async () => {
    const put = (body: unknown) => request(app()).put('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`).send(body as object);
    expect((await put({ presence: { ...P, state: 'see evil.com' }, visibility: 'everyone' })).status).toBe(400);
    expect((await put({ presence: P, visibility: 'public' })).body.error).toMatch(/visibility/);
    for (let i = 0; i < 3; i += 1) await put({ presence: P, visibility: 'everyone' });
    expect((await put({ presence: P, visibility: 'everyone' })).status).toBe(429);
    for (const bad of [{}, { userIds: [] }, { userIds: 'x' }, { userIds: ['a b'] }, { userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) }]) {
      expect((await request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok('bob')}`).send(bad)).status).toBe(400);
    }
    jest.spyOn(cache, 'getAuthoritative').mockRejectedValueOnce(new Error('down'));
    expect((await request(app()).get('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`)).status).toBe(503);
    jest.spyOn(cache, 'delAuthoritative').mockRejectedValueOnce(new Error('down'));
    expect((await request(app()).delete('/api/v1/game-activity/me').set('Authorization', `Bearer ${tok('alice')}`)).status).toBe(503);
    _resetActivityThrottle_TEST_ONLY();
    jest.spyOn(cache, 'setAuthoritative').mockRejectedValueOnce(new Error('down'));
    expect((await put({ presence: P, visibility: 'everyone' })).status).toBe(503);
    expect((await request(app()).get('/api/v1/game-activity/me')).status).toBe(401);
  });
});
