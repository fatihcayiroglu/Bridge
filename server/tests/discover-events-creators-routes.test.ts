// The routes of event and creator discovery (D10-14-02, -03) and the creator hold, with the data layer stood in for:
// what each route asks for, what it refuses, and what it leaves out. The same routes run on real PostgreSQL in
// pg-integration/discover-events-creators.pgtest.ts.
process.env.NODE_ENV = 'test';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());
jest.mock('../lib/redisAdapter', () => ({
  subscribeToChannel: async () => () => {},
  publishToChannel: async () => {},
  cache: { invalidatePattern: jest.fn(), get: jest.fn().mockResolvedValue(null), set: jest.fn(), del: jest.fn() },
  pub: { publish: jest.fn() },
  sub: { subscribe: jest.fn() },
}));
jest.mock('../lib/presenceCache', () => ({ isUserOnline: jest.fn().mockResolvedValue(false) }));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { headers: Record<string, string>; user?: unknown }, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    req.user = { id, username: id };
    next();
  },
  _invalidateTokenCache: jest.fn(),
}));
const mockCreators = {
  state: jest.fn(),
  list: jest.fn(),
  unlist: jest.fn(),
  hold: jest.fn(),
  page: jest.fn(),
};
jest.mock('../db/repositories/CreatorDiscoveryRepository', () => ({ CreatorDiscovery: mockCreators }));
const mockEveryone = jest.fn();
jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  resolveRolePermissionResolution: (...args: unknown[]) => mockEveryone(...args),
}));
jest.mock('../lib/adminAuthority', () => ({
  ...jest.requireActual('../lib/adminAuthority'),
  authorityOf: async (who: string) => (who === 'staff' ? { userId: who, owner: false, capabilities: new Set(['content.remove']), roles: [] } : null),
}));

import express from 'express';
import request from 'supertest';
import { PERMS } from '../lib/permissions';
import discoverRouter from '../routes/discover';
import accountProfileRouter from '../routes/accountProfile';
import { usersRouter } from '../routes/admin/users';
import { ServerEvents } from '../db/repositories';

const db = require('../db/loader');

const app = express();
app.use(express.json());
app.use('/api/discover', discoverRouter);
app.use('/api/account/profile-faces', accountProfileRouter);
app.use('/api/admin', usersRouter);
const as = (who: string) => ({
  get: (url: string) => request(app).get(url).set('x-test-user', who),
  put: (url: string, body: object) => request(app).put(url).set('x-test-user', who).send(body),
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 'e1', server_id: 'open', channel_id: null, title: 'Jam', description: 'Words', status: 'scheduled', cover_image: null,
  recurrence_freq: null, recurrence_count: null, activity: null, rsvp_count: 2,
  starts_at: new Date('2027-01-01T10:00:00Z'), ends_at: null, next_occurrence_at: new Date('2027-01-01T10:00:00Z'), ...over,
});

describe('GET /api/discover/events', () => {
  let found: jest.SpyInstance;
  beforeEach(async () => {
    db._reset?.();
    for (const [id, discoverable, category] of [['open', 1, 'art'], ['music', 1, 'music'], ['empty', 1, 'art'], ['banned', 1, 'art']] as const) {
      await db.servers.insert({ _id: id, name: `${id} club`, ownerId: 'owner', discoverable, category, createdAt: 1 });
    }
    await db.members.insert({ userId: 'owner', serverId: 'open', joinedAt: 1 });
    await db.members.insert({ userId: 'owner', serverId: 'music', joinedAt: 1 });
    await db.members.insert({ userId: 'owner', serverId: 'banned', joinedAt: 1 });
    await db.members.insert({ userId: 'viewer', serverId: 'open', joinedAt: 1 });
    await db.members.insert({ userId: 'viewer', serverId: 'banned', joinedAt: 1, banned: true });
    await db.channels.insert({ _id: 'lobby', serverId: 'open', name: 'Lobby', createdAt: 1 });
    await db.channels.insert({ _id: 'staff', serverId: 'open', name: 'Staff', createdAt: 1 });
    mockEveryone.mockReset();
    mockEveryone.mockImplementation(async (_role: string, _s: string, channel: string) =>
      ({ permissions: channel === 'lobby' ? PERMS.VIEW_CHANNELS : 0 }));
    found = jest.spyOn(ServerEvents, 'findDiscoverable');
  });
  afterEach(() => found.mockRestore());

  test('asks only for listed communities with members where the viewer is not banned, and keeps open channels only', async () => {
    found.mockResolvedValue([
      row(), row({ id: 'e2', channel_id: 'lobby' }), row({ id: 'e3', channel_id: 'staff' }), row({ id: 'e4', channel_id: 'lobby' }),
      row({ id: 'e5', channel_id: 'gone' }), row({ id: 'e6', server_id: 'elsewhere' }), row({ id: 'e7', server_id: 'music' }),
    ]);
    const res = await as('viewer').get('/api/discover/events').expect(200);
    const [ids, from, until, scan] = found.mock.calls[0]!;
    expect((ids as string[]).sort()).toEqual(['music', 'open']);
    expect((until as Date).getTime() - (from as Date).getTime()).toBe(60 * 86_400_000);
    expect(scan).toBe(400);
    expect(res.body.events.map((e: { id: string }) => e.id)).toEqual(['e1', 'e2', 'e4', 'e7']);
    // The everyone check runs once per channel, and never for a channel that is not in the community.
    expect(mockEveryone.mock.calls.map((c) => c[2]).sort()).toEqual(['lobby', 'staff']);
    expect(res.body.events[0]).toEqual({
      id: 'e1', title: 'Jam', description: 'Words', startsAt: '2027-01-01T10:00:00.000Z', endsAt: null, recurring: false,
      activity: null, going: 2, member: true, community: { _id: 'open', name: 'open club', iconUrl: null, category: 'art', memberCount: 2 },
    });
    expect(res.body.events[3].member).toBe(false);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  test('filters by category, stops at the limit, refuses a bad limit, and treats a failed check as closed', async () => {
    found.mockResolvedValue([row({ channel_id: 'lobby' }), row({ id: 'e2' }), row({ id: 'e3' })]);
    mockEveryone.mockRejectedValue(new Error('down'));
    const art = await as('viewer').get('/api/discover/events?category=ART&limit=1').expect(200);
    expect(found.mock.calls[0]![0]).toEqual(['open']);
    expect(art.body.events.map((e: { id: string }) => e.id)).toEqual(['e2']);
    await as('viewer').get('/api/discover/events?category=nonsense').expect(200);
    expect((found.mock.calls[1]![0] as string[]).sort()).toEqual(['music', 'open']);
    await as('viewer').get('/api/discover/events?limit=0').expect(400);
    await request(app).get('/api/discover/events').expect(401);
  });
});

describe('GET /api/discover/creators', () => {
  beforeEach(() => { mockCreators.page.mockReset(); });

  test('passes the viewer, the cursor and the search on, and gives the next cursor as text', async () => {
    mockCreators.page.mockResolvedValue({ creators: [{ id: 'u1' }], next: { at: 7, id: 'u1' } });
    const res = await as('viewer').get('/api/discover/creators?q=%20PiXel%20&limit=5&after=9.u2').expect(200);
    expect(mockCreators.page).toHaveBeenCalledWith('viewer', { after: { at: 9, id: 'u2' }, limit: 5, query: 'pixel' });
    expect(res.body).toEqual({ creators: [{ id: 'u1' }], next: '7.u1' });
    mockCreators.page.mockResolvedValue({ creators: [], next: null });
    expect((await as('viewer').get('/api/discover/creators').expect(200)).body.next).toBeNull();
    expect(mockCreators.page).toHaveBeenLastCalledWith('viewer', { after: null, limit: 24, query: '' });
  });

  test('refuses a bad page size or cursor before asking', async () => {
    await as('viewer').get('/api/discover/creators?limit=x').expect(400);
    await as('viewer').get('/api/discover/creators?after=7').expect(400);
    expect(mockCreators.page).not.toHaveBeenCalled();
  });
});

describe('the person\'s own creator listing', () => {
  const facets = { creator: { name: 'Studio', headline: '', bio: '', links: [], fields: [], audience: 'everyone' } };
  beforeEach(() => { for (const f of Object.values(mockCreators)) f.mockReset(); });

  test('reads where the listing stands and why it is not shown', async () => {
    mockCreators.state.mockResolvedValue({ _id: 'me', username: 'me', facets, listedAt: 5, heldAt: null });
    expect((await as('me').get('/api/account/profile-faces/creator-listing').expect(200)).body)
      .toEqual({ listed: true, listedAt: 5, held: false, eligible: true, reason: null });
    mockCreators.state.mockResolvedValue({ _id: 'me', username: 'me', facets: {}, listedAt: null, heldAt: 9, creatorHeldAt: 9 });
    expect((await as('me').get('/api/account/profile-faces/creator-listing').expect(200)).body)
      .toEqual({ listed: false, listedAt: null, held: true, eligible: false, reason: 'HELD' });
    mockCreators.state.mockResolvedValue(null);
    await as('me').get('/api/account/profile-faces/creator-listing').expect(404);
  });

  test('lists only someone who may be listed, and always lets them out', async () => {
    await as('me').put('/api/account/profile-faces/creator-listing', { listed: 1 }).expect(400);
    mockCreators.state.mockResolvedValueOnce(null);
    await as('me').put('/api/account/profile-faces/creator-listing', { listed: true }).expect(404);
    mockCreators.state.mockResolvedValueOnce({ _id: 'me', username: 'me', facets: {}, listedAt: null, heldAt: null });
    expect((await as('me').put('/api/account/profile-faces/creator-listing', { listed: true }).expect(409)).body.code).toBe('NO_CREATOR_FACET');
    expect(mockCreators.list).not.toHaveBeenCalled();
    // Held between the read and the write: the write says so.
    mockCreators.state.mockResolvedValueOnce({ _id: 'me', username: 'me', facets, listedAt: null, heldAt: null });
    mockCreators.list.mockResolvedValueOnce(false);
    expect((await as('me').put('/api/account/profile-faces/creator-listing', { listed: true }).expect(409)).body.code).toBe('HELD');
    mockCreators.state.mockResolvedValue({ _id: 'me', username: 'me', facets, listedAt: 3, heldAt: null });
    mockCreators.list.mockResolvedValueOnce(true);
    expect((await as('me').put('/api/account/profile-faces/creator-listing', { listed: true }).expect(200)).body.listed).toBe(true);
    await as('me').put('/api/account/profile-faces/creator-listing', { listed: false }).expect(200);
    expect(mockCreators.unlist).toHaveBeenCalledWith('me');
  });
});

describe('PUT /api/admin/users/:id/creator-hold', () => {
  beforeEach(() => { db._reset?.(); mockCreators.hold.mockReset(); });

  test('only staff who may remove content hold or release, with a short reason, and each is logged', async () => {
    await as('viewer').put('/api/admin/users/u1/creator-hold', { held: true }).expect(403);
    await as('staff').put('/api/admin/users/u1/creator-hold', { held: 'yes' }).expect(400);
    await as('staff').put('/api/admin/users/u1/creator-hold', { held: true, reason: 5 }).expect(400);
    await as('staff').put('/api/admin/users/u1/creator-hold', { held: true, reason: 'x'.repeat(501) }).expect(400);
    expect(mockCreators.hold).not.toHaveBeenCalled();
    mockCreators.hold.mockResolvedValueOnce(false);
    await as('staff').put('/api/admin/users/nobody/creator-hold', { held: true }).expect(404);
    mockCreators.hold.mockResolvedValue(true);
    expect((await as('staff').put('/api/admin/users/u1/creator-hold', { held: true, reason: 'Spam' }).expect(200)).body).toEqual({ held: true });
    await as('staff').put('/api/admin/users/u1/creator-hold', { held: false }).expect(200);
    expect(mockCreators.hold.mock.calls).toEqual([['nobody', true], ['u1', true], ['u1', false]]);
    const log = await db.adminLogs.find({});
    expect(log.map((l: { action: string; target: string }) => [l.action, l.target])).toEqual([['creator_hold', 'u1'], ['creator_release', 'u1']]);
    expect(JSON.stringify(log)).toContain('Spam');
  });
});
