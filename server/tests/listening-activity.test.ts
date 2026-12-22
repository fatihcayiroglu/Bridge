// P10-04 / X-P10-G — music presence: a separate activity kind under the game-activity rules; interface-only providers.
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
import { _resetActivityThrottle_TEST_ONLY, clearActivity, getOwnActivity, setActivity } from '../lib/gameActivity';
import {
  MANUAL_SOURCE, _resetListeningProviders_TEST_ONLY, isListeningSource, listeningSources, registerListeningProvider,
} from '../lib/listeningProviders';

const tok = (id: string) => jwt.sign({ id, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const app = () => { const a = express(); a.use(express.json()); a.use('/api/v1/game-activity', gameActivityRouter); return a; };
const as = (id: string) => ({ put: (body: unknown) => request(app()).put('/api/v1/game-activity/listening/me').set('Authorization', `Bearer ${tok(id)}`).send(body as object),
  get: () => request(app()).get('/api/v1/game-activity/listening/me').set('Authorization', `Bearer ${tok(id)}`),
  del: () => request(app()).delete('/api/v1/game-activity/listening/me').set('Authorization', `Bearer ${tok(id)}`),
  lookup: (ids: string[]) => request(app()).post('/api/v1/game-activity/lookup').set('Authorization', `Bearer ${tok(id)}`).send({ userIds: ids }) });

beforeEach(async () => {
  jest.restoreAllMocks(); // first: a failing-store spy from the previous test must not break the cleanup below
  _resetActivityThrottle_TEST_ONLY();
  _resetListeningProviders_TEST_ONLY();
  for (const u of ['alice', 'bob', 'dave', 'eve']) { await clearActivity(u); await clearActivity(u, 'listening'); }
  mockFindFriendship.mockReset(); mockFindByUser.mockReset(); mockIsDmBlocked.mockReset(); mockPresenceVisible.mockReset();
  mockPresenceVisible.mockResolvedValue(true);
  mockIsDmBlocked.mockImplementation(async (a: string, b: string) => [a, b].includes('eve') && [a, b].includes('alice'));
  mockFindFriendship.mockImplementation(async (a: string, b: string) => ([a, b].includes('bob') && [a, b].includes('alice') ? { status: 'accepted' } : null));
  mockFindByUser.mockImplementation(async (u: string) => ({ alice: [{ serverId: 's1' }], bob: [], dave: [{ serverId: 's7' }], eve: [{ serverId: 's1' }] } as Record<string, unknown[]>)[u] ?? []);
});

describe('listening presence routes', () => {
  test('set, read back with the available sources, and clear', async () => {
    const res = await as('alice').put({ listening: { track: 'Blue in Green', artist: 'Miles Davis' }, visibility: 'friends' });
    expect(res.status).toBe(200);
    expect(res.body.activity.presence).toMatchObject({ gameId: MANUAL_SOURCE, state: 'Blue in Green', detail: 'Miles Davis' });
    const own = await as('alice').get();
    expect(own.body).toMatchObject({ activity: { visibility: 'friends' }, sources: [MANUAL_SOURCE] });
    expect(own.headers['cache-control']).toBe('private, no-store');
    expect((await as('alice').del()).body).toEqual({ ok: true });
    expect((await as('alice').get()).body.activity).toBeNull();
  });

  test('is independent of game activity (each kind has its own record)', async () => {
    await setActivity('alice', { gameId: 'bridge.chess', state: 'In a match' }, 'everyone');
    await as('alice').put({ listening: { track: 'So What' }, visibility: 'everyone' });
    expect((await getOwnActivity('alice'))!.presence.state).toBe('In a match');
    expect((await getOwnActivity('alice', 'listening'))!.presence.state).toBe('So What');
    await as('alice').del();
    expect(await getOwnActivity('alice')).not.toBeNull();
  });

  test('lookup returns both kinds under the same per-viewer rules (friend sees, stranger/blocked do not)', async () => {
    await setActivity('alice', { gameId: 'bridge.chess', state: 'In a match' }, 'everyone');
    await as('alice').put({ listening: { track: 'So What', artist: 'Miles Davis' }, visibility: 'friends' });
    const bob = await as('bob').lookup(['alice']);
    expect(bob.body.activities.alice.state).toBe('In a match');
    expect(bob.body.listening.alice).toMatchObject({ gameId: 'manual', state: 'So What', detail: 'Miles Davis' });
    const dave = await as('dave').lookup(['alice']);
    expect(dave.body).toEqual({ activities: {}, listening: {} });
    const eve = await as('eve').lookup(['alice']); // shares a community but blocked
    expect(eve.body).toEqual({ activities: {}, listening: {} });
    mockPresenceVisible.mockResolvedValue(false); // appear offline hides both
    expect((await as('bob').lookup(['alice'])).body).toEqual({ activities: {}, listening: {} });
  });

  test('refuses links, control characters, missing track, bad visibility and unknown or unlicensed sources', async () => {
    for (const body of [
      { listening: { track: 'see https://x.example' }, visibility: 'everyone' },
      { listening: { track: 'a\u0007b' }, visibility: 'everyone' },
      { listening: { artist: 'no track' }, visibility: 'everyone' },
      { listening: { track: 'x'.repeat(65) }, visibility: 'everyone' },
      { listening: { track: 'ok' }, visibility: 'public' },
      { listening: 'text', visibility: 'everyone' },
      { listening: null, visibility: 'everyone' },
      { listening: [], visibility: 'everyone' },
      { visibility: 'everyone' },
    ]) expect((await as('alice').put(body)).status).toBe(400);
    const bad = await as('alice').put({ listening: { track: 'ok', source: 'spotify' }, visibility: 'everyone' });
    expect([bad.status, bad.body.error]).toEqual([400, 'Unknown or unlicensed listening source']);
    expect(await getOwnActivity('alice', 'listening')).toBeNull();
  });

  test('throttled like game activity, and fail-closed when the store is unavailable', async () => {
    for (let i = 0; i < 3; i += 1) expect((await as('alice').put({ listening: { track: `t${i}` }, visibility: 'everyone' })).status).toBe(200);
    expect((await as('alice').put({ listening: { track: 't3' }, visibility: 'everyone' })).status).toBe(429);
    const spies = [
      jest.spyOn(cache, 'getAuthoritative').mockRejectedValue(new Error('redis down')),
      jest.spyOn(cache, 'delAuthoritative').mockRejectedValue(new Error('redis down')),
      jest.spyOn(cache, 'setAuthoritative').mockRejectedValue(new Error('redis down')),
    ];
    try {
      expect((await as('alice').get()).status).toBe(503);
      expect((await as('alice').del()).status).toBe(503);
      _resetActivityThrottle_TEST_ONLY();
      expect((await as('bob').put({ listening: { track: 'x' }, visibility: 'everyone' })).status).toBe(503);
    } finally { for (const s of spies) s.mockRestore(); }
  });
});

describe('listening providers (interface only)', () => {
  test('only manual by default; a registered provider must be licensed, valid and unique', async () => {
    expect(listeningSources()).toEqual(['manual']);
    expect(isListeningSource('manual')).toBe(true);
    expect(isListeningSource('spotify')).toBe(false);
    expect(isListeningSource(3)).toBe(false);
    const provider = { id: 'licensed-demo', licensed: true, nowPlaying: async () => null };
    expect(() => registerListeningProvider({ ...provider, licensed: false })).toThrow(/not licensed/);
    expect(() => registerListeningProvider({ ...provider, id: 'BAD id' })).toThrow(RangeError);
    expect(() => registerListeningProvider({ ...provider, id: 'manual' })).toThrow(RangeError);
    registerListeningProvider(provider);
    expect(() => registerListeningProvider(provider)).toThrow(/already registered/);
    expect(listeningSources()).toEqual(['manual', 'licensed-demo']);
    const res = await as('alice').put({ listening: { track: 'ok', source: 'licensed-demo' }, visibility: 'everyone' });
    expect(res.body.activity.presence.gameId).toBe('licensed-demo');
    await expect(provider.nowPlaying()).resolves.toBeNull();
  });
});
