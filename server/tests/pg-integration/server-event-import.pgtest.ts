// Events made from an iCalendar file over the real route, on real PostgreSQL (D10-19-06): only someone who manages
// events imports; each event is made once (the same file again makes nothing); every left-out event says why; a file
// that is not a calendar, too large, or a zone that is not one is refused; the channel must be the community's.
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
const { default: router } = require('../../routes/serverEvents');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-ics-';
const [OWNER, MEMBER, S, OTHER, VOICE, ELSEWHERE] = ['owner', 'member', 's', 'other', 'voice', 'elsewhere'].map((n) => P + n) as [string, string, string, string, string, string];
const year = new Date().getUTCFullYear() + 1;
const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0',
  'BEGIN:VEVENT', 'UID:one', 'SUMMARY:Quiz night', 'DESCRIPTION:Teams of four', 'LOCATION:Main hall', `DTSTART;TZID=Europe/Istanbul:${year}0305T200000`, 'DURATION:PT2H', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:two', 'SUMMARY:Weekly call', `DTSTART:${year}0101T170000Z`, 'RRULE:FREQ=WEEKLY;COUNT=8', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:three', 'SUMMARY:Old', 'DTSTART:20200101T100000Z', 'END:VEVENT',
  'END:VCALENDAR'].join('\r\n');

RUN('importing events from a calendar file', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const told: string[] = [];
  const app = express();
  const clean = async () => {
    await q('DELETE FROM server_events WHERE server_id = ANY($1::text[])', [[S, OTHER]]);
    await q('DELETE FROM members WHERE "serverId" = ANY($1::text[])', [[S, OTHER]]);
    await q('DELETE FROM channels WHERE "serverId" = ANY($1::text[])', [[S, OTHER]]);
    await q('DELETE FROM servers WHERE _id = ANY($1::text[])', [[S, OTHER]]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, body: object, server = S) => request(app).post(`/servers/${server}/events/import`).set('x-as', who).send(body);

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json({ limit: '2mb' }));
    app.set('io', { to: () => ({ emit: (event: string) => { told.push(event); } }) });
    app.use('/servers', router);
    for (const id of [OWNER, MEMBER]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    for (const s of [S, OTHER]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [s, OWNER]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'v\', \'voice\', 1), ($3, $4, \'v\', \'voice\', 1)', [VOICE, S, ELSEWHERE, OTHER]);
    for (const who of [OWNER, MEMBER]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('makes each event once, in its own time zone, and says why the others were left out', async () => {
    const first = (await as(OWNER, { ics: ICS, timeZone: 'Europe/Istanbul' }).expect(200)).body;
    expect(first.created).toBe(2);
    expect(first.skipped).toEqual([{ uid: 'three', title: 'Old', reason: 'IN_THE_PAST' }]);
    expect(told).toEqual(['server:event:created', 'server:event:created']);
    const rows = await q('SELECT title, description, location, starts_at, ends_at, recurrence_freq, recurrence_count, creator_id FROM server_events WHERE server_id = $1 ORDER BY title', [S]);
    expect(rows).toEqual([
      { title: 'Quiz night', description: 'Teams of four', location: 'Main hall', starts_at: new Date(`${year}-03-05T17:00:00Z`), ends_at: new Date(`${year}-03-05T19:00:00Z`), recurrence_freq: null, recurrence_count: null, creator_id: OWNER },
      { title: 'Weekly call', description: null, location: null, starts_at: new Date(`${year}-01-01T17:00:00Z`), ends_at: null, recurrence_freq: 'weekly', recurrence_count: 8, creator_id: OWNER },
    ]);
    const again = (await as(OWNER, { ics: ICS }).expect(200)).body;
    expect(again.created).toBe(0);
    expect(again.skipped.map((s: { reason: string }) => s.reason)).toEqual(['IN_THE_PAST', 'ALREADY_HERE', 'ALREADY_HERE']);
  });

  test('only someone who manages events imports; what is not a calendar, too large, or a zone that is not one is refused', async () => {
    await as(MEMBER, { ics: ICS }).expect(403);
    for (const ics of [undefined, '', 'hello', 5]) expect((await as(OWNER, { ics }).expect(400)).body.code).toBe('CALENDAR_INVALID');
    expect((await as(OWNER, { ics: `BEGIN:VCALENDAR\n${'x'.repeat(513 * 1024)}` }).expect(400)).body.code).toBe('CALENDAR_INVALID');
    expect((await as(OWNER, { ics: ICS, timeZone: 'Mars/Olympus' }).expect(400)).body.code).toBe('TIMEZONE_INVALID');
    await as(OWNER, { ics: ICS, channelId: ELSEWHERE }).expect(400);
    const inChannel = (await as(OWNER, { ics: ICS.replace(/Quiz night/g, 'Quiz in voice'), channelId: VOICE }).expect(200)).body;
    expect(inChannel.created).toBe(1);
    expect(await q('SELECT channel_id FROM server_events WHERE title = $1', ['Quiz in voice'])).toEqual([{ channel_id: VOICE }]);
  });
});
