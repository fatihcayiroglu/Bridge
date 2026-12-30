// Event and creator discovery on real PostgreSQL (D10-14-02, D10-14-03; migration 138), through the real routes.
//
// Events: only listed communities with members, where the viewer is not banned; only events for the whole community or
// for a channel everyone may see; the next occurrence that is not cancelled; never the place or the organiser.
// Creators: only people who asked, with a creator facet everyone may see, who are not teens or held by staff, and
// who are not blocked either way; staff can take a listing out and put it back; the export carries the choice.
let mockViewer = 'pgt-disc-viewer';
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: mockViewer }; next(); },
  _invalidateTokenCache: jest.fn(),
}));
jest.mock('../../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

jest.mock('../../lib/adminAuthority', () => ({
  ...jest.requireActual('../../lib/adminAuthority'),
  authorityOf: async (who: string) => (who === 'pgt-disc-staff'
    ? { userId: who, owner: false, capabilities: new Set(['content.remove']), roles: [] } : null),
}));

import express from 'express';
import request from 'supertest';
import { PERMS } from '../../lib/permissions';

const db = require('../../db/loader').default;
const discoverRouter = require('../../routes/discover').default;
const accountProfileRouter = require('../../routes/accountProfile').default;
const { usersRouter } = require('../../routes/admin/users');
const { CreatorDiscovery } = require('../../db/repositories/CreatorDiscoveryRepository');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-disc-';
const id = (n: string) => P + n;
const [VIEWER, OWNER, MAKER, SHY, TEEN, BLOCKER, BLOCKED, HELD, NARROW] =
  ['viewer', 'owner', 'maker', 'shy', 'teen', 'blocker', 'blocked', 'held', 'narrow'].map(id) as string[] as [
    string, string, string, string, string, string, string, string, string];
const DAY = 86_400_000;
const creatorFacet = (audience = 'everyone') => ({ creator: { name: 'Studio', headline: 'Pixel art', bio: 'I draw.', links: [], fields: [], audience } });

RUN('event and creator discovery', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  app.use(express.json());
  app.use('/api/discover', discoverRouter);
  app.use('/api/account/profile-faces', accountProfileRouter);
  app.use('/api/admin', usersRouter);
  const as = (who: string) => { mockViewer = who; return request(app); };

  const clean = async () => {
    await q('DELETE FROM server_events WHERE server_id LIKE $1', [`${P}%`]);
    await q('DELETE FROM channel_permissions WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM channels WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM blocks WHERE "blockerId" LIKE $1 OR "blockedId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const event = async (key: string, server: string, startsIn: number, extra: Record<string, unknown> = {}) => {
    const starts = new Date(Date.now() + startsIn);
    await q(`INSERT INTO server_events (id, server_id, creator_id, title, description, location, channel_id, starts_at, ends_at,
               status, recurrence_freq, recurrence_count, recurrence_skips)
             VALUES ($1, $2, $3, $4, 'Words', 'My kitchen, 4 Elm St', $5, $6, $7, $8, $9, $10, $11)`,
      [id(key), server, OWNER, `pgt ${key}`, extra.channel ?? null, starts, new Date(starts.getTime() + 2 * 3_600_000),
        extra.status ?? 'scheduled', extra.freq ?? null, extra.count ?? null, extra.skips ?? null]);
  };

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    for (const u of [VIEWER, OWNER, MAKER, SHY, TEEN, BLOCKER, BLOCKED, HELD, NARROW]) {
      await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [u]);
    }
    // Listed, with members; listed but empty; not listed; listed where the viewer is banned.
    await q(`INSERT INTO servers (_id, name, "ownerId", discoverable, category, "createdAt") VALUES
      ($1, 'Open club', $5, TRUE, 'art', 1), ($2, 'Empty club', $5, TRUE, 'art', 1),
      ($3, 'Private club', $5, FALSE, 'art', 1), ($4, 'Banned club', $5, TRUE, 'music', 1)`,
    [id('open'), id('empty'), id('private'), id('banned'), OWNER]);
    await q(`INSERT INTO members ("userId", "serverId", "joinedAt", banned) VALUES
      ($1, $3, 1, FALSE), ($2, $3, 1, FALSE), ($1, $4, 1, FALSE), ($1, $5, 1, FALSE), ($2, $5, 1, TRUE)`,
    [OWNER, VIEWER, id('open'), id('private'), id('banned')]);
    await q(`INSERT INTO channels (_id, "serverId", name, "createdAt") VALUES ($1, $3, 'Lobby', 1), ($2, $3, 'Staff room', 1)`,
      [id('lobbych'), id('staffroom'), id('open')]);
    await q(`INSERT INTO channel_permissions (_id, "channelId", "roleId", "serverId", allow, deny, "createdAt")
             VALUES ($1, $2, '__everyone__', $3, 0, $4, 1)`, [id('deny'), id('staffroom'), id('open'), PERMS.VIEW_CHANNELS]);

    await event('soon', id('open'), DAY);
    await event('lobby', id('open'), 2 * DAY, { channel: id('lobbych') });
    await event('staff', id('open'), 3 * DAY, { channel: id('staffroom') });
    await event('cancelled', id('open'), 4 * DAY, { status: 'cancelled' });
    await event('far', id('open'), 90 * DAY);
    await event('past', id('open'), -2 * DAY);
    // Weekly from a week ago: the first two (this week's skipped) are gone, the third is next.
    await event('weekly', id('open'), -7 * DAY + 3_600_000, { freq: 'weekly', count: 4, skips: [1] });
    await event('empty', id('empty'), DAY);
    await event('private', id('private'), DAY);
    await event('banned', id('banned'), DAY);

    // Creators.
    const facets = JSON.stringify(creatorFacet());
    for (const u of [MAKER, TEEN, BLOCKER, BLOCKED, HELD]) await q('UPDATE users SET facets = $2::jsonb WHERE _id = $1', [u, facets]);
    await q('UPDATE users SET facets = $2::jsonb WHERE _id = $1', [NARROW, JSON.stringify(creatorFacet('friends'))]);
    await q('UPDATE users SET "adultOn" = $2, "ageAssurance" = \'self_declared\' WHERE _id = $1',
      [TEEN, new Date(Date.now() + 365 * DAY).toISOString().slice(0, 10)]);
    await q('INSERT INTO blocks (_id, "blockerId", "blockedId", "createdAt") VALUES ($1, $2, $3, 1), ($4, $5, $6, 1)',
      [id('b1'), BLOCKER, VIEWER, id('b2'), VIEWER, BLOCKED]);
    await q('UPDATE servers SET "ownerId" = $2 WHERE _id = $1', [id('banned'), MAKER]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('events come only from listed communities with members, where the viewer is not banned, soonest first', async () => {
    const res = await as(VIEWER).get('/api/discover/events').expect(200);
    const mine = (res.body.events as Array<{ title: string }>).filter((e) => e.title.startsWith('pgt '));
    expect(mine.map((e) => e.title)).toEqual(['pgt soon', 'pgt lobby', 'pgt weekly']);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  test('an event shows no place, organiser or channel, gives the next occurrence with its own end, and says who is in', async () => {
    const res = await as(VIEWER).get('/api/discover/events').expect(200);
    const weekly = res.body.events.find((e: { title: string }) => e.title === 'pgt weekly');
    const first = Date.now() - 7 * DAY + 3_600_000;
    expect(Math.abs(Date.parse(weekly.startsAt) - (first + 14 * DAY))).toBeLessThan(60_000);
    expect(Date.parse(weekly.endsAt) - Date.parse(weekly.startsAt)).toBe(2 * 3_600_000);
    expect(weekly).toMatchObject({ recurring: true, member: true, community: { _id: id('open'), name: 'Open club', category: 'art', memberCount: 2 } });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('Elm St');
    expect(text).not.toContain(OWNER);
    expect(text).not.toContain(id('lobbych'));
    expect(Object.keys(weekly).sort()).toEqual(['activity', 'community', 'description', 'endsAt', 'going', 'id', 'member', 'recurring', 'startsAt', 'title']);
    // Someone outside the community sees the same events, marked as not theirs.
    const stranger = await as(MAKER).get('/api/discover/events?category=art').expect(200);
    expect(stranger.body.events.filter((e: { title: string }) => e.title.startsWith('pgt ')).map((e: { member: boolean }) => e.member)).toEqual([false, false, false]);
    expect((await as(MAKER).get('/api/discover/events?category=music').expect(200)).body.events.map((e: { title: string }) => e.title)).toContain('pgt banned');
    await as(VIEWER).get('/api/discover/events?limit=0').expect(400);
    expect((await as(VIEWER).get('/api/discover/events?limit=1').expect(200)).body.events).toHaveLength(1);
  });

  test('nobody is listed as a creator before asking; asking needs a creator facet everyone may see, and no teen may', async () => {
    const before = await as(VIEWER).get('/api/discover/creators?limit=50').expect(200);
    expect(before.body.creators.filter((c: { id: string }) => c.id.startsWith(P))).toEqual([]);

    expect((await as(SHY).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(409)).body.code).toBe('NO_CREATOR_FACET');
    expect((await as(NARROW).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(409)).body.code).toBe('CREATOR_FACET_NOT_PUBLIC');
    expect((await as(TEEN).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(409)).body.code).toBe('TEEN');
    await as(MAKER).put('/api/account/profile-faces/creator-listing').send({ listed: 'yes' }).expect(400);
    for (const u of [MAKER, BLOCKER, BLOCKED, HELD]) {
      const r = await as(u).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(200);
      expect(r.body).toMatchObject({ listed: true, held: false, eligible: true, reason: null });
    }
    // A person whose facet turns teen or narrow after listing is no longer shown, whatever is stored.
    await q('UPDATE users SET "creatorListedAt" = 5 WHERE _id IN ($1, $2)', [TEEN, NARROW]);

    expect(await CreatorDiscovery.hold(HELD, true)).toBe(true);
    const held = await as(HELD).get('/api/account/profile-faces/creator-listing').expect(200);
    expect(held.body).toMatchObject({ listed: true, held: true, eligible: false, reason: 'HELD' });
    expect((await as(HELD).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(409)).body.code).toBe('HELD');

    const res = await as(VIEWER).get('/api/discover/creators?limit=50').expect(200);
    const shown = res.body.creators.filter((c: { id: string }) => c.id.startsWith(P));
    expect(shown.map((c: { id: string }) => c.id)).toEqual([MAKER]);
    expect(shown[0]).toMatchObject({
      username: MAKER, creator: { name: 'Studio', headline: 'Pixel art', bio: 'I draw.' },
      communities: [{ _id: id('banned'), name: 'Banned club', memberCount: 1 }],
    });
    expect(Object.keys(shown[0].creator).sort()).toEqual(['bio', 'fields', 'headline', 'links', 'name']);
    // A block hides only the two people from each other: the person the viewer blocked still sees the others.
    const theirs = (await as(BLOCKED).get('/api/discover/creators?limit=50').expect(200)).body.creators.map((c: { id: string }) => c.id);
    expect(theirs).toEqual(expect.arrayContaining([MAKER, BLOCKER]));
    expect((await as(VIEWER).get('/api/discover/creators?q=pixel').expect(200)).body.creators.map((c: { id: string }) => c.id)).toContain(MAKER);
    expect((await as(VIEWER).get('/api/discover/creators?q=nothing-like-this').expect(200)).body.creators).toEqual([]);
    await as(VIEWER).get('/api/discover/creators?after=nope').expect(400);

    expect(await CreatorDiscovery.hold(HELD, false)).toBe(true);
    const back = (await as(VIEWER).get('/api/discover/creators?limit=50').expect(200)).body.creators.map((c: { id: string }) => c.id);
    expect(back).toEqual(expect.arrayContaining([MAKER, HELD]));
  });

  test('pages follow on from one another without a repeat, also when two were listed in the same moment', async () => {
    await q('UPDATE users SET "creatorListedAt" = 7000 WHERE _id IN ($1, $2, $3)', [MAKER, HELD, BLOCKED]);
    const first = await as(OWNER).get('/api/discover/creators?limit=1&q=studio').expect(200);
    const seen: string[] = first.body.creators.map((c: { id: string }) => c.id);
    let next = first.body.next as string | null;
    while (next) {
      const page = await as(OWNER).get(`/api/discover/creators?limit=1&q=studio&after=${encodeURIComponent(next)}`).expect(200);
      seen.push(...page.body.creators.map((c: { id: string }) => c.id));
      next = page.body.next;
    }
    const ours = seen.filter((s) => s.startsWith(P));
    expect(new Set(ours).size).toBe(ours.length);
    expect(ours.sort()).toEqual([BLOCKED, BLOCKER, HELD, MAKER].sort());
  });

  test('only staff who may remove content take a listing out and put it back, and each time is in the admin log', async () => {
    const started = Date.now();
    await as(VIEWER).put(`/api/admin/users/${MAKER}/creator-hold`).send({ held: true }).expect(403);
    await as(id('staff')).put(`/api/admin/users/${MAKER}/creator-hold`).send({ held: 'yes' }).expect(400);
    await as(id('staff')).put(`/api/admin/users/${MAKER}/creator-hold`).send({ held: true, reason: 'x'.repeat(501) }).expect(400);
    await as(id('staff')).put(`/api/admin/users/${id('nobody')}/creator-hold`).send({ held: true }).expect(404);
    await as(id('staff')).put(`/api/admin/users/${MAKER}/creator-hold`).send({ held: true, reason: 'Spam links' }).expect(200);
    expect((await as(VIEWER).get('/api/discover/creators?limit=50').expect(200)).body.creators.map((c: { id: string }) => c.id)).not.toContain(MAKER);
    await as(id('staff')).put(`/api/admin/users/${MAKER}/creator-hold`).send({ held: false }).expect(200);
    expect((await as(VIEWER).get('/api/discover/creators?limit=50').expect(200)).body.creators.map((c: { id: string }) => c.id)).toContain(MAKER);
    const log = await q('SELECT action, target, detail FROM admin_logs WHERE "adminId" = $1 AND "createdAt" >= $2', [id('staff'), started]);
    expect(log.map((r) => r.action).sort()).toEqual(['creator_hold', 'creator_release']);
    expect(log.every((r) => r.target === MAKER)).toBe(true);
    expect(JSON.stringify(log)).toContain('Spam links');
  });

  test('taking oneself out is always possible, and listing again keeps the listing as it was', async () => {
    await as(MAKER).put('/api/account/profile-faces/creator-listing').send({ listed: false }).expect(200);
    expect((await CreatorDiscovery.state(MAKER)).listedAt).toBeNull();
    await as(MAKER).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(200);
    const at = (await CreatorDiscovery.state(MAKER)).listedAt;
    await as(MAKER).put('/api/account/profile-faces/creator-listing').send({ listed: true }).expect(200);
    expect((await CreatorDiscovery.state(MAKER)).listedAt).toBe(at);
    expect(await CreatorDiscovery.hold(id('nobody'), true)).toBe(false);
  });
});
