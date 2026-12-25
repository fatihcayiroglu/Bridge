// P8-06 — game SDK: user-created grants and the API a game calls with them.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';
process.env.BRIDGE_GAME_SDK = '1';
delete process.env.REDIS_URL;

const users = new Map<string, { _id: string; username: string; tokenVersion: number }>();
const mockStepUp = jest.fn((_action: string) => (_req: unknown, _res: unknown, next: () => void) => next());
jest.mock('../lib/stepUp', () => ({ requireStepUp: (a: string) => (req: unknown, res: unknown, next: () => void) => mockStepUp(a)(req, res, next) }));
jest.mock('../db/repositories', () => ({
  Users: { findById: jest.fn(async (id: string) => users.get(id) ?? null) },
  Social: { findFriendship: jest.fn(async () => null) },
  Members: { findByUser: jest.fn(async () => []) },
}));
jest.mock('../lib/dmAccessPolicy', () => ({ isDmBlocked: jest.fn(async () => false) }));
jest.mock('../lib/presenceCache', () => ({ isPresenceVisible: jest.fn(async () => true) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

type Row = import('../db/repositories/GameSdkGrantRepository').GameSdkGrantRow;
const grants = new Map<string, Row & { hash: string }>();
const mockRepo = {
  create: jest.fn(async (row: Row, hash: string) => { if ([...grants.values()].filter((g) => g.userId === row.userId).length >= 10) return false; grants.set(row._id, { ...row, hash }); return true; }),
  listByUser: jest.fn(async (userId: string, now: number) => [...grants.values()].filter((g) => g.userId === userId && g.expiresAt > now && g.tokenVersion === users.get(userId)?.tokenVersion)),
  isPresenceGrantActive: jest.fn(async (userId: string, id: string, now: number) => {
    const grant = grants.get(id);
    return !!grant && grant.userId === userId && grant.expiresAt > now && grant.tokenVersion === users.get(userId)?.tokenVersion && grant.scopes.includes('presence:write');
  }),
  withActivePresenceGrant: jest.fn(async (authorized: Row, publish: (current: Row, now: number) => Promise<unknown>) => {
    const current = grants.get(authorized._id);
    const now = Date.now();
    if (!current || current.userId !== authorized.userId || current.tokenVersion !== authorized.tokenVersion
      || current.tokenVersion !== users.get(current.userId)?.tokenVersion || current.expiresAt <= now
      || !current.scopes.includes('presence:write')) return null;
    return publish(current, now);
  }),
  findByTokenHash: jest.fn(async (hash: string) => [...grants.values()].find((g) => g.hash === hash) ?? null),
  revoke: jest.fn(async (userId: string, id: string) => { const g = grants.get(id); if (!g || g.userId !== userId) return null; grants.delete(id); return g; }),
  touch: jest.fn(async () => {}),
};
const mockStopped = jest.fn(async (_id: string) => false);
jest.mock('../db/repositories/MarketplaceRepository', () => ({ Marketplace: { stopped: (id: string) => mockStopped(id) } }));
jest.mock('../db/repositories/GameSdkGrantRepository', () => ({ GameSdkGrants: mockRepo, MAX_ACTIVE_GRANTS: 10 }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { gameSdkGrantsRouter, sdkRouter, voiceStateFor } from '../routes/gameSdk';
import { authenticateSdkToken, createGrant, gameSdkEnabled, hashSdkToken } from '../lib/gameSdk';
import { _resetActivityThrottle_TEST_ONLY, activityForViewer, clearActivity, getOwnActivity, setActivity } from '../lib/gameActivity';
import { _resetRateLimitStoreForTest } from '../middleware/rateLimit';
import { _invalidateTokenCache } from '../middleware/auth';
import { enforceApiCsrf } from '../middleware/csrf';
import { generateCsrfToken } from '../lib/security';

const jwtFor = (id: string) => jwt.sign({ id, v: users.get(id)!.tokenVersion }, process.env.JWT_SECRET!, { expiresIn: '1h' });
let sockets: Record<string, Array<{ rooms: Set<string> }>> = {};
const io = { in: (room: string) => ({ fetchSockets: async () => sockets[room] ?? [] }) };
const app = () => {
  const a = express(); a.use(express.json()); a.set('io', io);
  a.use('/api', enforceApiCsrf);
  a.use('/api/v1/game-sdk', gameSdkGrantsRouter); a.use('/api/v1/sdk', sdkRouter);
  return a;
};
const asUser = (id: string) => ({
  list: () => request(app()).get('/api/v1/game-sdk/grants').set('Authorization', `Bearer ${jwtFor(id)}`),
  create: async (body: object) => request(app()).post('/api/v1/game-sdk/grants').set('Authorization', `Bearer ${jwtFor(id)}`).set('X-CSRF-Token', await generateCsrfToken(id)).send(body),
  revoke: async (gid: string) => request(app()).delete(`/api/v1/game-sdk/grants/${gid}`).set('Authorization', `Bearer ${jwtFor(id)}`).set('X-CSRF-Token', await generateCsrfToken(id)),
});
const sdk = (token: string) => ({
  me: () => request(app()).get('/api/v1/sdk/me').set('Authorization', `Bearer ${token}`),
  put: (body: object) => request(app()).put('/api/v1/sdk/presence').set('Authorization', `Bearer ${token}`).send(body),
  del: () => request(app()).delete('/api/v1/sdk/presence').set('Authorization', `Bearer ${token}`),
  voice: () => request(app()).get('/api/v1/sdk/voice').set('Authorization', `Bearer ${token}`),
});
const GOOD = { gameId: 'my-game', scopes: ['presence:write', 'voice:party'], visibility: 'friends', days: 7 };
async function grantFor(userId: string, over: object = {}) {
  const res = await asUser(userId).create({ ...GOOD, ...over });
  expect(res.status).toBe(201);
  return res.body as { token: string; grant: { id: string } };
}

beforeEach(async () => {
  jest.clearAllMocks();
  _resetRateLimitStoreForTest();
  grants.clear(); sockets = {};
  users.clear();
  for (const id of ['alice', 'bob']) {
    _invalidateTokenCache(id);
    users.set(id, { _id: id, username: id, tokenVersion: 0 });
  }
  _resetActivityThrottle_TEST_ONLY();
  for (const id of ['alice', 'bob']) await clearActivity(id);
  process.env.BRIDGE_GAME_SDK = '1';
});

describe('flag', () => {
  test('both APIs answer 404 unless BRIDGE_GAME_SDK is on', async () => {
    delete process.env.BRIDGE_GAME_SDK;
    expect(gameSdkEnabled()).toBe(false);
    expect(gameSdkEnabled({ BRIDGE_GAME_SDK: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect((await asUser('alice').list()).status).toBe(404);
    expect((await sdk('bsdk_x').me()).status).toBe(404);
  });
});

describe('the user\'s grants', () => {
  test('create returns the token once, stores only its hash, requires a fresh proof, and lists without secrets', async () => {
    const { token, grant } = await grantFor('alice');
    expect(token).toMatch(/^bsdk_[A-Za-z0-9_-]{43}$/);
    expect(mockStepUp).toHaveBeenCalledWith('sdk.grant');
    const stored = grants.get(grant.id)!;
    expect(stored.hash).toBe(hashSdkToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    const list = await asUser('alice').list();
    expect(list.headers['cache-control']).toBe('private, no-store');
    expect(list.body.grants).toEqual([expect.objectContaining({ id: grant.id, gameId: 'my-game', visibility: 'friends' })]);
    expect(JSON.stringify(list.body)).not.toMatch(/tokenHash|tokenVersion|bsdk_/);
    expect((await asUser('bob').list()).body.grants).toEqual([]);
  });

  test('a refused step-up creates nothing', async () => {
    mockStepUp.mockImplementationOnce(() => ((_r: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) => res.status(403).json({ error: 'STEP_UP_REQUIRED' })) as never);
    expect((await asUser('alice').create(GOOD)).status).toBe(403);
    expect(mockRepo.create).not.toHaveBeenCalled();
  });

  test.each([
    [{ gameId: 'A B' }, 'invalid_game_id'], [{ gameId: 5 }, 'invalid_game_id'],
    [{ scopes: [] }, 'invalid_scopes'], [{ scopes: 'presence:write' }, 'invalid_scopes'], [{ scopes: ['overlay:show'] }, 'invalid_scopes'],
    [{ scopes: ['voice:party', 'voice:party'] }, 'invalid_scopes'], [{ visibility: 'public' }, 'invalid_visibility'],
    [{ days: 0 }, 'invalid_days'], [{ days: 31 }, 'invalid_days'], [{ days: 1.5 }, 'invalid_days'], [{ days: '7' }, 'invalid_days'],
  ])('refuses %p', async (over, code) => {
    const res = await asUser('alice').create({ ...GOOD, ...over });
    expect([res.status, res.body.code]).toEqual([400, code]);
  });

  test('a game that was stopped in the marketplace gets no grant', async () => {
    mockStopped.mockResolvedValueOnce(true);
    const res = await asUser('alice').create(GOOD);
    expect([res.status, res.body.code, grants.size]).toEqual([409, 'game_stopped', 0]);
    expect(mockStopped).toHaveBeenLastCalledWith('my-game');
  });

  test('at most ten grants; unknown account refused', async () => {
    for (let i = 0; i < 10; i += 1) await grantFor('alice', { gameId: `game-${i}` });
    const res = await asUser('alice').create(GOOD);
    expect([res.status, res.body.code]).toEqual([409, 'too_many']);
    expect(await createGrant('ghost', GOOD, 0)).toEqual({ ok: false, code: 'no_user' });
  });

  test('requires CSRF for account writes and rejects stale issuance', async () => {
    const { grant } = await grantFor('alice');
    const session = `Bearer ${jwtFor('alice')}`;
    expect((await request(app()).post('/api/v1/game-sdk/grants').set('Authorization', session).send(GOOD)).status).toBe(403);
    expect((await request(app()).delete(`/api/v1/game-sdk/grants/${grant.id}`).set('Authorization', session)).status).toBe(403);
    expect((await request(app()).post('/api/v1/game-sdk/grants').send(GOOD)).status).toBe(401);
    expect(grants.size).toBe(1);
    users.get('alice')!.tokenVersion = 1;
    _invalidateTokenCache('alice');
    expect(await createGrant('alice', GOOD, 0)).toEqual({ ok: false, code: 'stale_session' });
    expect((await asUser('alice').list()).body.grants).toEqual([]);
  });

  test('revoke only your own; it clears the presence that game wrote, but not another game\'s', async () => {
    const { token, grant } = await grantFor('alice');
    expect((await asUser('bob').revoke(grant.id)).status).toBe(404);
    expect((await sdk(token).put({ state: 'In a match' })).status).toBe(200);
    expect((await asUser('alice').revoke(grant.id)).body).toEqual({ ok: true });
    expect(await getOwnActivity('alice')).toBeNull();
    expect((await sdk(token).me()).status).toBe(401);

    const other = await grantFor('alice', { gameId: 'second' });
    await setActivity('alice', { gameId: 'hand-typed', state: 'Chess' }, 'everyone');
    await asUser('alice').revoke(other.grant.id);
    expect((await getOwnActivity('alice'))!.presence.state).toBe('Chess');
  });

  test('a dependency failure is 503, never a silent success', async () => {
    mockRepo.listByUser.mockRejectedValueOnce(new Error('db down'));
    expect((await asUser('alice').list()).status).toBe(503);
    mockRepo.create.mockRejectedValueOnce(new Error('db down'));
    expect((await asUser('alice').create(GOOD)).status).toBe(503);
    mockRepo.revoke.mockRejectedValueOnce(new Error('db down'));
    expect((await asUser('alice').revoke('x')).status).toBe(503);
  });
});

describe('SDK token authentication', () => {
  test('accepts a live grant; rejects malformed, unknown, expired, logged-out-everywhere and deleted accounts', async () => {
    const { token, grant } = await grantFor('alice');
    expect((await sdk(token).me()).body.grant.id).toBe(grant.id);
    expect(mockRepo.touch).toHaveBeenCalled();
    expect(await authenticateSdkToken('not-a-token')).toBeNull();
    expect(await authenticateSdkToken(`bsdk_${'A'.repeat(43)}`)).toBeNull();
    expect(await authenticateSdkToken(token, Date.now() + 8 * 86_400_000)).toBeNull();
    users.get('alice')!.tokenVersion = 1;
    expect((await sdk(token).me()).status).toBe(401);
    users.delete('alice');
    expect(await authenticateSdkToken(token)).toBeNull();
    expect((await request(app()).get('/api/v1/sdk/me')).status).toBe(401);
  });

  test('a user session token is not a game token, and a game token is not a session', async () => {
    const res = await sdk(jwtFor('alice')).me();
    expect(res.status).toBe(401);
    const { token } = await grantFor('alice');
    const asSession = await request(app()).get('/api/v1/game-sdk/grants').set('Authorization', `Bearer ${token}`);
    expect(asSession.status).toBe(401);
  });

  test('a failing store is 503, not an accept', async () => {
    mockRepo.findByTokenHash.mockRejectedValueOnce(new Error('db down'));
    expect((await sdk(`bsdk_${'B'.repeat(43)}`).me()).status).toBe(503);
  });

  test('a failed last-used write does not fail the request', async () => {
    const { token } = await grantFor('alice');
    mockRepo.touch.mockRejectedValueOnce(new Error('db down'));
    expect((await sdk(token).me()).status).toBe(200);
  });
});

describe('SDK presence and voice', () => {
  test('presence uses the grant\'s game and the USER\'s visibility, ignores any the game sends, and clears', async () => {
    const { token } = await grantFor('alice', { visibility: 'hidden' });
    const res = await sdk(token).put({ state: 'Ranked', detail: 'Map 1', gameId: 'spoofed', visibility: 'everyone' });
    expect(res.status).toBe(200);
    const stored = (await getOwnActivity('alice'))!;
    expect([stored.presence.gameId, stored.presence.state, stored.visibility]).toEqual(['my-game', 'Ranked', 'hidden']);
    expect((await sdk(token).del()).status).toBe(200);
    expect(await getOwnActivity('alice')).toBeNull();
  });

  test('refuses links and throttles', async () => {
    const { token } = await grantFor('alice');
    expect((await sdk(token).put({ state: 'see http://x.example' })).status).toBe(400);
    for (let i = 0; i < 3; i += 1) await sdk(token).put({ state: `s${i}` });
    expect((await sdk(token).put({ state: 'again' })).status).toBe(429);
  });

  test('an authenticated SDK account has a shared quota across its grants', async () => {
    const first = await grantFor('alice');
    const second = await grantFor('alice');
    const other = await grantFor('bob');
    for (let i = 0; i < 30; i++) expect((await sdk(first.token).me()).status).toBe(200);
    const over = await sdk(second.token).me();
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await sdk(other.token).me()).status).toBe(200);
  });

  test('only the writing grant can clear its presence, including grants with the same game id', async () => {
    const first = await grantFor('alice');
    const second = await grantFor('alice');
    await sdk(second.token).put({ state: 'New session' });
    await sdk(first.token).del();
    await asUser('alice').revoke(first.grant.id);
    expect((await getOwnActivity('alice'))?.presence.state).toBe('New session');
    await setActivity('alice', { gameId: GOOD.gameId, state: 'Manual' }, 'friends');
    await sdk(second.token).del();
    expect((await getOwnActivity('alice'))?.presence.state).toBe('Manual');
  });

  test('an in-flight SDK write cannot replace activity created after grant revocation', async () => {
    const { token, grant } = await grantFor('alice');
    const authorized = grants.get(grant.id)!;
    mockRepo.findByTokenHash.mockImplementationOnce(async () => {
      expect((await asUser('alice').revoke(grant.id)).status).toBe(200);
      await setActivity('alice', { gameId: GOOD.gameId, state: 'Manual after revoke' }, 'friends');
      return authorized;
    });

    expect((await sdk(token).put({ state: 'Stale SDK activity' })).status).toBe(401);
    expect((await getOwnActivity('alice'))?.presence.state).toBe('Manual after revoke');
  });

  test('readers hide SDK presence after expiry, logout or disabling the candidate', async () => {
    const { grant, token } = await grantFor('alice');
    const reader = { isBlocked: async () => false, isFriend: async () => true, serverIds: async () => [], presenceVisible: async () => true };
    await sdk(token).put({ state: 'In a match' });
    expect(await activityForViewer('bob', 'alice', reader)).toMatchObject({ state: 'In a match' });
    expect(await getOwnActivity('alice')).not.toHaveProperty('sdkGrantId');
    process.env.BRIDGE_GAME_SDK = 'false';
    expect(await activityForViewer('bob', 'alice', reader)).toBeNull();
    process.env.BRIDGE_GAME_SDK = '1';
    const row = grants.get(grant.id)!;
    const expiry = row.expiresAt;
    row.expiresAt = Date.now() - 1;
    expect(await activityForViewer('bob', 'alice', reader)).toBeNull();
    row.expiresAt = expiry;
    users.get('alice')!.tokenVersion++;
    expect(await activityForViewer('bob', 'alice', reader)).toBeNull();
  });

  test('each scope opens only its own route', async () => {
    const presenceOnly = (await grantFor('alice', { scopes: ['presence:write'] })).token;
    const voiceOnly = (await grantFor('alice', { gameId: 'other-game', scopes: ['voice:party'] })).token;
    expect((await sdk(presenceOnly).voice()).status).toBe(403);
    expect((await sdk(voiceOnly).put({ state: 'x' })).status).toBe(403);
    expect((await sdk(voiceOnly).del()).status).toBe(403);
  });

  test('voice state is the player\'s own channel and an account count, with no other identities', async () => {
    const { token } = await grantFor('alice');
    expect((await sdk(token).voice()).body).toEqual({ inVoice: false, channelId: null, participants: 0 });
    const a1 = { rooms: new Set(['user:alice', 'voice:ch-9']) };
    const a2 = { rooms: new Set(['user:alice', 'voice:ch-9']) };
    const b = { rooms: new Set(['user:bob', 'voice:ch-9']) };
    sockets = { 'user:alice': [{ rooms: new Set(['user:alice']) }, a1], 'voice:ch-9': [a1, a2, b] };
    expect((await sdk(token).voice()).body).toEqual({ inVoice: true, channelId: 'ch-9', participants: 2 });
    sockets['voice:ch-9'] = [b];
    expect((await sdk(token).voice()).body).toEqual({ inVoice: false, channelId: null, participants: 0 });
    expect(await voiceStateFor({ in: () => ({ fetchSockets: async () => [{ rooms: ['user:x'] }] }) }, 'x')).toEqual({ inVoice: false, channelId: null, participants: 0 });
  });

  test('voice answers 503 without a socket layer or when it fails', async () => {
    const { token } = await grantFor('alice');
    const noIo = express(); noIo.use('/api/v1/sdk', sdkRouter);
    expect((await request(noIo).get('/api/v1/sdk/voice').set('Authorization', `Bearer ${token}`)).status).toBe(503);
    const broken = express(); broken.set('io', { in: () => ({ fetchSockets: async () => { throw new Error('adapter'); } }) }); broken.use('/api/v1/sdk', sdkRouter);
    expect((await request(broken).get('/api/v1/sdk/voice').set('Authorization', `Bearer ${token}`)).status).toBe(503);
  });

  test('presence store failure is 503', async () => {
    const { token } = await grantFor('alice');
    const { cache } = await import('../lib/redisAdapter');
    const spies = [jest.spyOn(cache, 'setAuthoritative').mockRejectedValue(new Error('redis')), jest.spyOn(cache, 'delAuthoritativeIfField').mockRejectedValue(new Error('redis'))];
    try {
      expect((await sdk(token).put({ state: 'x' })).status).toBe(503);
      expect((await sdk(token).del()).status).toBe(503);
    } finally { for (const s of spies) s.mockRestore(); }
  });

  test('revoking still hides activity even when cache cleanup fails', async () => {
    const { grant, token } = await grantFor('alice');
    await sdk(token).put({ state: 'In a match' });
    const { cache } = await import('../lib/redisAdapter');
    const spy = jest.spyOn(cache, 'delAuthoritativeIfField').mockRejectedValue(new Error('redis'));
    try { expect((await asUser('alice').revoke(grant.id)).status).toBe(200); } finally { spy.mockRestore(); }
    expect(await getOwnActivity('alice')).toBeNull();
  });
});
