// server/tests/guardian-controls.test.ts
// Parental controls (owner, 2026-12-27; lib/guardians.ts, routes/guardian.ts, migration 124).
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const TEEN = { _id: 'teen', username: 'tess', displayName: 'Tess', adultOn: '2099-01-01', ageAssurance: 'self_declared', dmPrivacy: 'friends', friendSuggestions: false, email: 'secret@x.test' };
const OTHER_TEEN = { _id: 'teen2', username: 'theo', adultOn: '2099-01-01', ageAssurance: 'self_declared' };
const PARENT = { _id: 'parent', username: 'pat', displayName: 'Pat', adultOn: null, ageAssurance: 'self_declared' };
const OLD = { _id: 'old', username: 'oldie' };
const people: Record<string, any> = { teen: TEEN, teen2: OTHER_TEEN, parent: PARENT, old: OLD };

const users = {
  findById: jest.fn(async (id: string) => people[id] ?? null),
  findByUsername: jest.fn(async (name: string) => Object.values(people).find((u) => u.username === name) ?? null),
  findByIds: jest.fn(async (ids: string[]) => ids.map((id) => people[id]).filter(Boolean)),
};
const guardians = {
  linksOf: jest.fn(), find: jest.fn(), invite: jest.fn(), accept: jest.fn(), setLocks: jest.fn(),
  endByTeen: jest.fn(), removeByGuardian: jest.fn(), locksFor: jest.fn(),
};
const error = jest.fn();

jest.mock('../db/repositories', () => ({ Users: users }));
jest.mock('../db/repositories/GuardianRepository', () => ({ Guardians: guardians, MAX_GUARDIANS: 2 }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.headers['x-user'] }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next() } }));

import router from '../routes/guardian';
import { inviteRefusal, lockedChange, parseLocks } from '../lib/guardians';

const app = express();
app.use(express.json());
app.use('/api/guardian', router);
const as = (who: string) => ({
  get: (path: string) => request(app).get(path).set('x-user', who),
  post: (path: string, body?: object) => request(app).post(path).set('x-user', who).send(body ?? {}),
  put: (path: string, body?: object) => request(app).put(path).set('x-user', who).send(body ?? {}),
  del: (path: string) => request(app).delete(path).set('x-user', who),
});

const link = (over: Partial<Record<string, unknown>> = {}) => ({
  _id: 'L1', teenId: 'teen', guardianId: 'parent', linkState: 'active', lockDmFriends: true, lockSuggestionsOff: true,
  createdAt: 1, activeAt: 2, endedAt: null, ...over,
});

beforeEach(() => {
  for (const fn of Object.values(guardians)) fn.mockReset();
  jest.clearAllMocks();
});

describe('the rules', () => {
  it('only a teen asks, only an adult is asked, and nobody asks themselves', () => {
    expect(inviteRefusal(TEEN, PARENT)).toBeNull();
    expect(inviteRefusal(PARENT, TEEN)).toBe('NOT_TEEN');
    expect(inviteRefusal(OLD, PARENT)).toBe('NOT_TEEN');
    expect(inviteRefusal(TEEN, OTHER_TEEN)).toBe('GUARDIAN_NOT_ADULT');
    expect(inviteRefusal(TEEN, OLD)).toBe('GUARDIAN_NOT_ADULT');
    expect(inviteRefusal(TEEN, TEEN)).toBe('SELF');
    expect(inviteRefusal(TEEN, null)).toBe('GUARDIAN_NOT_ADULT');
  });

  it('a lock refuses only the looser choice; stricter choices always pass', () => {
    const both = { dmFriends: true, suggestionsOff: true };
    expect(lockedChange({ dmPrivacy: 'everyone' }, both)).toBe('dmPrivacy');
    expect(lockedChange({ dmPrivacy: 'friends' }, both)).toBeNull();
    expect(lockedChange({ dmPrivacy: 'none' }, both)).toBeNull();
    expect(lockedChange({ friendSuggestions: true }, both)).toBe('friendSuggestions');
    expect(lockedChange({ friendSuggestions: false }, both)).toBeNull();
    expect(lockedChange({ dmPrivacy: 'everyone', friendSuggestions: true }, { dmFriends: false, suggestionsOff: false })).toBeNull();
  });

  it('locks are exactly two booleans', () => {
    expect(parseLocks({ dmFriends: true, suggestionsOff: false })).toEqual({ dmFriends: true, suggestionsOff: false });
    for (const bad of [null, [], {}, { dmFriends: 'yes', suggestionsOff: true }, { dmFriends: true }]) expect(parseLocks(bad)).toBeNull();
  });
});

describe('/api/guardian', () => {
  it('a teen asks an adult by username', async () => {
    guardians.invite.mockResolvedValue(link({ linkState: 'invited', activeAt: null }));
    const res = await as('teen').post('/api/guardian/invite', { username: 'pat' });
    expect(res.status).toBe(201);
    expect(guardians.invite).toHaveBeenCalledWith('teen', 'parent');
    expect(res.body.link).toMatchObject({ role: 'teen', state: 'invited', guardian: { id: 'parent', username: 'pat' } });
  });

  it('an adult cannot ask a teen, a teen cannot ask a teen or an account of unknown age', async () => {
    expect((await as('parent').post('/api/guardian/invite', { username: 'tess' })).body).toEqual({ error: 'NOT_TEEN' });
    expect((await as('teen').post('/api/guardian/invite', { username: 'theo' })).status).toBe(403);
    expect((await as('teen').post('/api/guardian/invite', { username: 'oldie' })).status).toBe(403);
    expect((await as('teen').post('/api/guardian/invite', { username: 'tess' })).status).toBe(400);
    expect((await as('teen').post('/api/guardian/invite', { username: 'nobody' })).status).toBe(404);
    expect((await as('teen').post('/api/guardian/invite', {})).status).toBe(400);
    expect(guardians.invite).not.toHaveBeenCalled();
  });

  it('a second ask of the same adult, or a third guardian, is refused', async () => {
    guardians.invite.mockResolvedValue(null);
    const res = await as('teen').post('/api/guardian/invite', { username: 'pat' });
    expect(res.status).toBe(409);
  });

  it('the adult accepts; an account that is not an adult cannot', async () => {
    guardians.accept.mockResolvedValue(link());
    const res = await as('parent').post('/api/guardian/L1/accept');
    expect(res.status).toBe(200);
    expect(guardians.accept).toHaveBeenCalledWith('L1', 'parent');
    expect((await as('teen2').post('/api/guardian/L1/accept')).status).toBe(403);
    guardians.accept.mockResolvedValue(null);
    expect((await as('parent').post('/api/guardian/L2/accept')).status).toBe(404);
  });

  it('a guardian sees the two covered settings of the teen and nothing else of the account', async () => {
    guardians.linksOf.mockResolvedValue([link()]);
    const res = await as('parent').get('/api/guardian');
    expect(res.status).toBe(200);
    const [seen] = res.body.links;
    expect(seen).toMatchObject({ role: 'guardian', state: 'active', settings: { dmPrivacy: 'friends', friendSuggestions: false } });
    expect(JSON.stringify(res.body)).not.toContain('secret@x.test');
    expect(seen.teen).toEqual({ id: 'teen', username: 'tess', displayName: 'Tess' });
  });

  it('the teen sees the link and its locks, not their own settings through it', async () => {
    guardians.linksOf.mockResolvedValue([link()]);
    const res = await as('teen').get('/api/guardian');
    expect(res.body.links[0]).toMatchObject({ role: 'teen', locks: { dmFriends: true, suggestionsOff: true }, teenIsAdult: false });
    expect(res.body.links[0].settings).toBeUndefined();
  });

  it('only the guardian sets the locks, and only to two booleans', async () => {
    guardians.setLocks.mockResolvedValue(link({ lockSuggestionsOff: false }));
    const res = await as('parent').put('/api/guardian/L1/locks', { dmFriends: true, suggestionsOff: false });
    expect(res.status).toBe(200);
    expect(guardians.setLocks).toHaveBeenCalledWith('L1', 'parent', { dmFriends: true, suggestionsOff: false });
    expect((await as('parent').put('/api/guardian/L1/locks', { dmFriends: 'on' })).status).toBe(400);
    guardians.setLocks.mockResolvedValue(null);
    expect((await as('teen').put('/api/guardian/L1/locks', { dmFriends: false, suggestionsOff: false })).status).toBe(404);
  });

  it('a teen who ends a link leaves it for the guardian to see; a guardian removes it', async () => {
    guardians.find.mockResolvedValue(link());
    guardians.endByTeen.mockResolvedValue('ended');
    expect((await as('teen').del('/api/guardian/L1')).body).toEqual({ ok: true, result: 'ended' });
    expect(guardians.removeByGuardian).not.toHaveBeenCalled();
    guardians.removeByGuardian.mockResolvedValue(true);
    expect((await as('parent').del('/api/guardian/L1')).body).toEqual({ ok: true, result: 'removed' });
    expect((await as('teen2').del('/api/guardian/L1')).status).toBe(404);
    guardians.endByTeen.mockResolvedValue(null);
    expect((await as('teen').del('/api/guardian/L1')).status).toBe(404);
  });

  it('says so when the store is unavailable, and keeps the reason in the log only', async () => {
    guardians.linksOf.mockRejectedValue(new Error('db down'));
    const res = await as('teen').get('/api/guardian');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'GUARDIAN_UNAVAILABLE' });
    expect(error).toHaveBeenCalled();
  });
});
