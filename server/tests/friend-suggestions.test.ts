process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.NODE_ENV = 'test';

// P10-02 / X-P10-B — opt-in friend suggestions: routes (mocked repository) and the repository SQL (mocked pool).
jest.mock('../middleware/rateLimit', () => ({
  limits: { friends: () => (_req: unknown, _res: unknown, next: () => void) => next() },
}));

const users = new Map<string, Record<string, unknown>>([
  ['me', { _id: 'me', username: 'me', tokenVersion: 0 }],
  ['ada', { _id: 'ada', username: 'ada', displayName: 'Ada', email: 'ada@example.test', password: 'hash', friendSuggestions: true }],
  ['bob', { _id: 'bob', username: 'bob', displayName: 'Bob' }],
  ['tia', { _id: 'tia', username: 'tia', adultOn: '2099-01-01', ageAssurance: 'self_declared', tokenVersion: 0 }],
  ['tom', { _id: 'tom', username: 'tom', adultOn: '2099-01-01', ageAssurance: 'self_declared' }],
]);
const mockGuardians = { locksFor: jest.fn() };
jest.mock('../db/repositories/GuardianRepository', () => ({ Guardians: mockGuardians }));
jest.mock('../db/repositories', () => ({
  Users: {
    findById: async (id: string) => users.get(id) ?? null,
    findByIds: async (ids: string[]) => ids.map(i => users.get(i)).filter(Boolean),
    findByUsername: async () => null,
  },
  Social: { findBlock: async () => null, findBlocksInvolvingUser: async () => [], findFriendships: async () => [] },
}));

const mockRepo = { getOptIn: jest.fn(), setOptIn: jest.fn(), suggestionsFor: jest.fn() };
jest.mock('../db/repositories/FriendSuggestionRepository', () => ({ FriendSuggestions: mockRepo, MAX_SUGGESTIONS: 20 }));

import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import friendsRouter from '../routes/friends';

const tok = jwt.sign({ id: 'me', v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const app = () => { const a = express(); a.use(express.json()); a.use('/api/friends', friendsRouter); return a; };
const get = (path: string) => request(app()).get(`/api/friends${path}`).set('Authorization', `Bearer ${tok}`);
const put = (body: unknown) => request(app()).put('/api/friends/suggestions/settings').set('Authorization', `Bearer ${tok}`).send(body as object);

beforeEach(() => {
  jest.resetAllMocks();
  mockRepo.getOptIn.mockResolvedValue(true);
  mockRepo.setOptIn.mockResolvedValue(true);
  mockRepo.suggestionsFor.mockResolvedValue([]);
});

describe('suggestion settings', () => {
  test('a guardian lock keeps a teen from turning suggestions on, never from turning them off', async () => {
    const teen = jwt.sign({ id: 'tia', v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    const putAs = (body: unknown) => request(app()).put('/api/friends/suggestions/settings').set('Authorization', `Bearer ${teen}`).send(body as object);
    mockGuardians.locksFor.mockResolvedValue({ dmFriends: true, suggestionsOff: true });
    const locked = await putAs({ enabled: true });
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe('GUARDIAN_LOCKED');
    expect(mockRepo.setOptIn).not.toHaveBeenCalled();
    expect((await putAs({ enabled: false })).status).toBe(200);
    mockGuardians.locksFor.mockResolvedValue({ dmFriends: true, suggestionsOff: false });
    expect((await putAs({ enabled: true })).status).toBe(200);
    expect(mockGuardians.locksFor).toHaveBeenCalledWith('tia');
  });

  test('reads and writes the account opt-in', async () => {
    mockRepo.getOptIn.mockResolvedValueOnce(false);
    expect((await get('/suggestions/settings')).body).toEqual({ enabled: false });
    expect((await put({ enabled: true })).body).toEqual({ enabled: true });
    expect(mockRepo.setOptIn).toHaveBeenCalledWith('me', true);
  });

  test('refuses anything but a boolean, reports a missing account and an unavailable store', async () => {
    for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }, { enabled: null }]) expect((await put(body)).status).toBe(400);
    expect(mockRepo.setOptIn).not.toHaveBeenCalled();
    mockRepo.getOptIn.mockResolvedValueOnce(null);
    expect((await get('/suggestions/settings')).status).toBe(404);
    mockRepo.setOptIn.mockResolvedValueOnce(false);
    expect((await put({ enabled: false })).status).toBe(404);
    mockRepo.getOptIn.mockRejectedValueOnce(new Error('db down'));
    expect((await get('/suggestions/settings')).status).toBe(503);
    mockRepo.setOptIn.mockRejectedValueOnce(new Error('db down'));
    expect((await put({ enabled: true })).status).toBe(503);
    expect((await request(app()).get('/api/friends/suggestions/settings')).status).toBe(401);
  });
});

describe('GET /friends/suggestions', () => {
  test('the age policy: adults are shown no teens, and a teen is shown only teens', async () => {
    const rows = [
      { userId: 'ada', mutualFriends: 3, sharedCommunities: 1 },
      { userId: 'tom', mutualFriends: 2, sharedCommunities: 0 },
    ];
    mockRepo.suggestionsFor.mockResolvedValueOnce(rows);
    expect((await get('/suggestions')).body.suggestions.map((x: { user: { _id: string } }) => x.user._id)).toEqual(['ada']);
    mockRepo.suggestionsFor.mockResolvedValueOnce(rows);
    const teen = jwt.sign({ id: 'tia', v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    const res = await request(app()).get('/api/friends/suggestions').set('Authorization', `Bearer ${teen}`);
    expect(res.body.suggestions.map((x: { user: { _id: string } }) => x.user._id)).toEqual(['tom']);
  });

  test('not opted in: nothing is computed and nothing is returned', async () => {
    mockRepo.getOptIn.mockResolvedValueOnce(false);
    expect((await get('/suggestions')).body).toEqual({ enabled: false, suggestions: [] });
    mockRepo.getOptIn.mockResolvedValueOnce(null);
    expect((await get('/suggestions')).body).toEqual({ enabled: false, suggestions: [] });
    expect(mockRepo.suggestionsFor).not.toHaveBeenCalled();
  });

  test('returns sanitized profiles with the reason counts, in repository order, dropping vanished accounts', async () => {
    mockRepo.suggestionsFor.mockResolvedValueOnce([
      { userId: 'ada', mutualFriends: 3, sharedCommunities: 1 },
      { userId: 'gone', mutualFriends: 2, sharedCommunities: 0 },
      { userId: 'bob', mutualFriends: 1, sharedCommunities: 2 },
    ]);
    const res = await get('/suggestions?limit=5');
    expect(res.status).toBe(200);
    expect(mockRepo.suggestionsFor).toHaveBeenCalledWith('me', 5);
    expect(res.body.enabled).toBe(true);
    expect(res.body.suggestions.map((s: { user: { _id: string }; mutualFriends: number }) => [s.user._id, s.mutualFriends])).toEqual([['ada', 3], ['bob', 1]]);
    const ada = res.body.suggestions[0].user;
    expect(ada).not.toHaveProperty('email');
    expect(ada).not.toHaveProperty('password');
    expect(ada).not.toHaveProperty('friendSuggestions'); // whether someone opted in is not shown to others
  });

  test('default limit 10; invalid limits are refused before any query; store failure is 503', async () => {
    await get('/suggestions');
    expect(mockRepo.suggestionsFor).toHaveBeenCalledWith('me', 10);
    for (const q of ['0', '21', 'abc', '-1', '1.5', '100']) expect((await get(`/suggestions?limit=${q}`)).status).toBe(400);
    expect((await get('/suggestions?limit=1&limit=2')).status).toBe(400);
    expect(mockRepo.suggestionsFor).toHaveBeenCalledTimes(1);
    mockRepo.suggestionsFor.mockRejectedValueOnce(new Error('db down'));
    expect((await get('/suggestions')).status).toBe(503);
  });
});
