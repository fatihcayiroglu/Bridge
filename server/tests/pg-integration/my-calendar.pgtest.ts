// A person's own calendar across their communities (D10-11-05), over the real route on real PostgreSQL: only the
// communities they are in and not banned from, only what they said they go to unless they ask for all, the next
// occurrence of a repeating event in the stretch asked for, cancelled ones left out, and the same as one .ics file.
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
const { default: router } = require('../../routes/myCalendar');
const { ServerEvents } = require('../../db/repositories/ServerEventRepository');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-cal-';
const [ME, OWNER, S1, S2, S3] = ['me', 'owner', 's1', 's2', 's3'].map((n) => P + n) as [string, string, string, string, string];
const DAY = 86_400_000;

RUN('a person\'s own calendar', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const ids: Record<string, string> = {};
  const clean = async () => {
    await q('DELETE FROM server_events WHERE server_id = ANY($1::text[])', [[S1, S2, S3]]);
    await q('DELETE FROM members WHERE "serverId" = ANY($1::text[])', [[S1, S2, S3]]);
    await q('DELETE FROM servers WHERE _id = ANY($1::text[])', [[S1, S2, S3]]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const event = async (key: string, server: string, startsIn: number, more: Record<string, unknown> = {}) => {
    const row = await ServerEvents.create({
      serverId: server, creatorId: OWNER, title: key, description: null, location: more.location ?? null, channelId: null,
      startsAt: new Date(Date.now() + startsIn), endsAt: null, coverImage: null,
      recurrenceFreq: more.freq ?? null, recurrenceCount: more.count ?? null, activity: null,
    });
    ids[key] = row.id;
    if (more.cancelled) await q('UPDATE server_events SET status = \'cancelled\' WHERE id = $1', [row.id]);
    if (more.rsvp) await ServerEvents.upsertRsvp(row.id, ME, more.rsvp);
  };

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use('/account/calendar', router);
    for (const id of [ME, OWNER]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    for (const [s, name] of [[S1, 'Book club'], [S2, 'Old team'], [S3, 'Elsewhere']]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $2, $3, 1)', [s, name, OWNER]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [ME, S1]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt", banned) VALUES ($1, $2, \'[]\'::jsonb, 1, TRUE)', [ME, S2]);
    await event('going', S1, 2 * DAY, { rsvp: 'going', location: 'Library; room 2' });
    await event('maybe', S1, 3 * DAY, { rsvp: 'interested' });
    await event('no', S1, 4.5 * DAY, { rsvp: 'not_going' });
    await event('unanswered', S1, 5 * DAY);
    await event('weekly', S1, -10 * DAY, { rsvp: 'going', freq: 'weekly', count: 5 });
    await event('called off', S1, 6 * DAY, { rsvp: 'going', cancelled: true });
    await event('far', S1, 60 * DAY, { rsvp: 'going' });
    await event('banned', S2, 2 * DAY, { rsvp: 'going' });
    await event('not mine', S3, 2 * DAY);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('what they said they go to, in time order, with the next time of a repeating event', async () => {
    const body = (await request(app).get('/account/calendar').set('x-as', ME).expect(200)).body;
    expect(body.mine).toBe(true);
    expect(body.events.map((e: { title: string }) => e.title)).toEqual(['going', 'maybe', 'weekly']);
    const weekly = body.events[2];
    // Started ten days ago, every week: the next one is in four days, not the first one.
    expect(new Date(weekly.nextAt).getTime()).toBeGreaterThan(Date.now() + 3 * DAY);
    expect(new Date(weekly.nextAt).getTime()).toBeLessThan(Date.now() + 5 * DAY);
    expect(weekly).toMatchObject({ serverName: 'Book club', repeats: 'weekly', myRsvp: 'going' });
    expect(Object.keys(weekly)).not.toContain('creatorId');
  });

  test('all the events of their communities, never one they were banned from or are not in', async () => {
    const body = (await request(app).get('/account/calendar?all=1').set('x-as', ME).expect(200)).body;
    expect(body.events.map((e: { title: string }) => e.title)).toEqual(['going', 'maybe', 'weekly', 'no', 'unanswered']);
    const longer = (await request(app).get(`/account/calendar?until=${new Date(Date.now() + 90 * DAY).toISOString()}`).set('x-as', ME).expect(200)).body;
    expect(longer.events.map((e: { title: string }) => e.title)).toContain('far');
  });

  test('a stretch that is not one is refused, and the file holds the same events', async () => {
    await request(app).get(`/account/calendar?until=${new Date(Date.now() + 200 * DAY).toISOString()}`).set('x-as', ME).expect(400);
    await request(app).get('/account/calendar?from=soon').set('x-as', ME).expect(400);
    await request(app).get('/account/calendar?all=yes').set('x-as', ME).expect(400);
    const file = await request(app).get('/account/calendar/ics').set('x-as', ME).expect(200);
    expect(file.headers['content-type']).toMatch(/^text\/calendar/);
    expect(file.text.match(/BEGIN:VEVENT/g)).toHaveLength(3);
    expect(file.text).toContain('SUMMARY:weekly');
    expect(file.text).toContain('RRULE:FREQ=WEEKLY;COUNT=5');
    expect(file.text).toContain('LOCATION:Library\\; room 2');
    expect(file.text).toContain(`UID:${ids.going}@`);
    expect(file.text).not.toContain('called off');
  });
});
