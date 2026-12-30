// One account, several faces on real PostgreSQL (migration 132): facets and audiences are kept, each viewer sees what is
// theirs to see, a community shows the face put forward there only to its own members, a pseudonym ties nothing to the
// rest, and lists of people carry only what everyone may see.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: usersRouter } = require('../../routes/users');
const { default: profileRouter } = require('../../routes/accountProfile');
const { default: memberProfileRouter } = require('../../routes/serverMemberProfile');
const { sanitizeUser } = require('../../lib/userUtils');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-pf-';
const [ADA, FRIEND, MATE, STRANGER, S, S2] = ['ada', 'friend', 'mate', 'stranger', 's', 's2'].map((n) => P + n) as [string, string, string, string, string, string];

RUN('profile facets', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM friendships WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" IN ($1, $2)', [S, S2]);
    await q('DELETE FROM servers WHERE _id IN ($1, $2)', [S, S2]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'put', path: string, body?: object) => request(app)[method](`/api${path}`).set('x-as', who).send(body);

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.use('/api/users', usersRouter);
    app.use('/api/account/profile-faces', profileRouter);
    app.use('/api/servers/:serverId', memberProfileRouter);
    for (const id of [ADA, FRIEND, MATE, STRANGER]) {
      await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt", bio, website, location) VALUES ($1, $1, $1, 'x', 1, 'my bio', 'https://ada.example', 'Izmir')`, [id]);
    }
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1), ($3, $3, $2, 1)', [S, ADA, S2]);
    for (const [who, s] of [[ADA, S], [MATE, S], [ADA, S2], [FRIEND, S2]]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, s]);
    await q(`INSERT INTO friendships (_id, "userId", "friendId", status, "createdAt") VALUES ($1, $2, $3, 'accepted', 1)`, [`${P}f`, FRIEND, ADA]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  it('keeps facets and audiences, refuses what cannot be one, and forgets a face that is gone where it was put forward', async () => {
    const empty = await as(ADA, 'get', '/account/profile-faces');
    expect(empty.body).toEqual(expect.objectContaining({ facets: {}, profileAudience: { bio: 'everyone', website: 'everyone', location: 'everyone', pronouns: 'everyone' } }));
    expect((await as(ADA, 'put', '/account/profile-faces/facets', { facets: { pseudonym: { bio: 'x' } } })).body.code).toBe('PSEUDONYM_NEEDS_NAME');
    expect((await as(ADA, 'put', '/account/profile-faces/audience', { profileAudience: { bio: 'all' } })).body).toEqual(expect.objectContaining({ code: 'INVALID_AUDIENCE', field: 'bio' }));
    const saved = await as(ADA, 'put', '/account/profile-faces/facets', { facets: {
      professional: { name: 'Ada L.', headline: 'Engineer', audience: 'communities', links: [{ label: 'CV', url: 'https://ada.example/cv' }] },
      gaming: { name: 'adagames', fields: [{ label: 'Plays', value: 'chess' }] },
      pseudonym: { name: 'Fox', bio: 'quiet one' },
    } });
    expect(saved.status).toBe(200);
    expect((await as(ADA, 'put', '/account/profile-faces/audience', { profileAudience: { bio: 'friends', location: 'communities' } })).status).toBe(200);
    expect((await q('SELECT facets, "profileAudience" FROM users WHERE _id = $1', [ADA]))[0]!.profileAudience).toEqual(expect.objectContaining({ bio: 'friends' }));

    expect((await as(ADA, 'put', `/servers/${S}/members/me/facet`, { facet: 'pseudonym' })).body).toEqual({ serverId: S, facet: 'pseudonym' });
    expect((await as(ADA, 'put', `/servers/${S2}/members/me/facet`, { facet: 'professional' })).status).toBe(200);
    expect((await as(STRANGER, 'put', `/servers/${S}/members/me/facet`, { facet: 'gaming' })).status).toBe(403);
    expect((await as(ADA, 'put', `/servers/${S}/members/me/facet`, { facet: 'secret' })).body.code).toBe('INVALID_FACET');
    expect((await as(ADA, 'put', `/servers/${S}/members/me/facet`, { facet: 'creator' })).body.code).toBe('NO_SUCH_FACET');
    expect((await as(ADA, 'get', '/account/profile-faces')).body.forward).toEqual({ [S]: 'pseudonym', [S2]: 'professional' });
  });

  it('each viewer sees their own share of the profile', async () => {
    const stranger = (await as(STRANGER, 'get', `/users/${ADA}`)).body;
    expect([stranger.bio, stranger.location, stranger.website]).toEqual(['', '', 'https://ada.example']);
    expect(stranger.facets.map((f: { kind: string }) => f.kind)).toEqual(['gaming']);
    const mate = (await as(MATE, 'get', `/users/${ADA}`)).body;
    expect([mate.bio, mate.location]).toEqual(['', 'Izmir']);
    expect(mate.facets.map((f: { kind: string }) => f.kind)).toEqual(['professional', 'gaming']);
    const friend = (await as(FRIEND, 'get', `/users/${ADA}?server=${S2}`)).body;
    expect(friend.bio).toBe('my bio');
    // In the community where it is put forward, the professional face comes first.
    expect(friend.facets[0].kind).toBe('professional');
  });

  it('in the community of the pseudonym its members see only it; outside it nobody does', async () => {
    const there = (await as(MATE, 'get', `/users/${ADA}?server=${S}`)).body;
    expect(there).toEqual(expect.objectContaining({ pseudonym: true, displayName: 'Fox', bio: 'quiet one', website: '', location: '', username: ADA }));
    expect(there.facets.map((f: { kind: string }) => f.kind)).toEqual(['pseudonym']);
    // Asking with a community one is not in shows nothing of what is put forward there.
    const outsider = (await as(STRANGER, 'get', `/users/${ADA}?server=${S}`)).body;
    expect(outsider.pseudonym).toBe(false);
    expect(JSON.stringify(outsider)).not.toContain('Fox');
    expect(JSON.stringify((await as(FRIEND, 'get', `/users/${ADA}`)).body)).not.toContain('Fox');
  });

  it('the preview shows each audience as it sees the profile, only for communities of one\'s own', async () => {
    const asStranger = (await as(ADA, 'get', `/account/profile-faces/preview?as=stranger&server=${S}`)).body;
    expect([asStranger.pseudonym, asStranger.profile.bio]).toEqual([false, '']);
    const asMate = (await as(ADA, 'get', `/account/profile-faces/preview?as=community&server=${S}`)).body;
    expect(asMate.profile.displayName).toBe('Fox');
    expect((await as(ADA, 'get', '/account/profile-faces/preview?as=friend')).body.profile.bio).toBe('my bio');
    expect((await as(ADA, 'get', '/account/profile-faces/preview?as=me')).status).toBe(400);
    expect((await as(STRANGER, 'get', `/account/profile-faces/preview?as=friend&server=${S}`)).status).toBe(404);
  });

  it('lists of people carry only what everyone may see', async () => {
    const [row] = await q('SELECT * FROM users WHERE _id = $1', [ADA]);
    expect([sanitizeUser(row).bio, sanitizeUser(row).location, sanitizeUser(row).website]).toEqual(['', '', 'https://ada.example']);
  });

  it('a face that is removed is no longer put forward anywhere', async () => {
    expect((await as(ADA, 'put', '/account/profile-faces/facets', { facets: { gaming: { name: 'adagames' } } })).status).toBe(200);
    const rows = await q('SELECT "serverId", "serverProfile" FROM members WHERE "userId" = $1 ORDER BY "serverId"', [ADA]);
    expect(rows.map((r) => (r.serverProfile as { facet?: unknown } | null)?.facet ?? null)).toEqual([null, null]);
    expect((await as(MATE, 'get', `/users/${ADA}?server=${S}`)).body.pseudonym).toBe(false);
  });
});
