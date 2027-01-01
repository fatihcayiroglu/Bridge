// server/tests/pg-integration/server-event-recurrence.pgtest.ts
//
// X-P10-C migration 099 on a REAL PostgreSQL: the recurrence CHECK, "upcoming" by last occurrence, and that the
// database's month arithmetic agrees with lib/eventRecurrence.ts. Runs only with PG_TEST_URL; removes its rows.

import { ServerEvents } from '../../db/repositories/ServerEventRepository';
import { occurrenceStart, LAST_OCCURRENCE_SQL } from '../../lib/eventRecurrence';
import { pool } from '../../db/postgres/pool';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = 'pgt-rec';

RUN('real PostgreSQL — server event recurrence (099)', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows;
  const cleanup = async () => {
    await q(`DELETE FROM server_events WHERE server_id = $1`, [`${P}-srv`]);
    await q(`DELETE FROM servers WHERE _id = $1`, [`${P}-srv`]);
    await q(`DELETE FROM users WHERE _id = ANY($1::text[])`, [[`${P}-u`, `${P}-invitee`]]);
  };
  const insert = (id: string, startsAt: Date, freq: string | null, count: number | null) => q(
    `INSERT INTO server_events (id, server_id, creator_id, title, starts_at, recurrence_freq, recurrence_count)
     VALUES ($1, $2, $3, 't', $4, $5, $6)`, [`${P}-${id}`, `${P}-srv`, `${P}-u`, startsAt, freq, count]);

  beforeAll(async () => {
    await cleanup();
    await q(`SET TIME ZONE 'UTC'`);
    await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_rec_u', 'x', 'u', 1)`, [`${P}-u`]);
    await q(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 'rec', $2, 1)`, [`${P}-srv`, `${P}-u`]);
  });
  afterAll(cleanup);

  it('both columns exist, nullable, with the consistency CHECK', async () => {
    const cols = await q(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_name = 'server_events' AND column_name IN ('recurrence_freq', 'recurrence_count') ORDER BY column_name`);
    expect(cols).toEqual([
      { column_name: 'recurrence_count', data_type: 'integer', is_nullable: 'YES' },
      { column_name: 'recurrence_freq', data_type: 'text', is_nullable: 'YES' },
    ]);
    const [con] = await q(`SELECT conname FROM pg_constraint WHERE conname = 'server_events_recurrence_valid'`);
    expect(con).toEqual({ conname: 'server_events_recurrence_valid' });
  });

  it('CONTROL: half-set, unknown or out-of-range rules are refused by the database', async () => {
    const start = new Date(Date.now() + 365 * 86_400_000);
    for (const [id, freq, count] of [['h1', 'weekly', null], ['h2', null, 3], ['h3', 'yearly', 3], ['h4', 'daily', 1], ['h5', 'daily', 53]] as const) {
      await expect(insert(id, start, freq, count)).rejects.toThrow(/server_events_recurrence_valid|check constraint/i);
    }
    await expect(insert('ok', start, 'daily', 2)).resolves.toBeDefined();
  });

  it('a weekly series whose first date is past but last date is future is still upcoming; a finished one is past', async () => {
    const now = Date.now();
    await insert('running', new Date(now - 14 * 86_400_000), 'weekly', 4);   // last occurrence: now + 7 days
    await insert('finished', new Date(now - 30 * 86_400_000), 'weekly', 3);  // last occurrence: now - 16 days
    await insert('oneoff-past', new Date(now - 86_400_000), null, null);
    const upcoming = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'upcoming', 50, 0, []);
    const past = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'past', 50, 0, []);
    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id.slice(P.length + 1)).sort();
    expect(ids(upcoming.events)).toEqual(expect.arrayContaining(['running']));
    expect(ids(upcoming.events)).not.toEqual(expect.arrayContaining(['finished']));
    expect(ids(past.events)).toEqual(expect.arrayContaining(['finished', 'oneoff-past']));
    expect(ids(past.events)).not.toEqual(expect.arrayContaining(['running']));
    expect(upcoming.total).toBe(upcoming.events.length);
  });

  it('PostgreSQL month arithmetic for the last occurrence equals occurrenceStart() (month-end clamp, leap year)', async () => {
    const cases: Array<[string, number]> = [['2027-01-31T09:30:00.000Z', 2], ['2027-01-31T09:30:00.000Z', 14], ['2026-11-30T00:00:00.000Z', 4], ['2026-03-31T23:00:00.000Z', 12]];
    for (const [i, [iso, count]] of cases.entries()) {
      await insert(`m${i}`, new Date(iso), 'monthly', count);
      const [row] = await q(`SELECT ${LAST_OCCURRENCE_SQL} AS last FROM server_events e WHERE e.id = $1`, [`${P}-m${i}`]);
      expect(new Date(row.last).toISOString()).toBe(occurrenceStart(new Date(iso), 'monthly', count - 1).toISOString());
    }
  });

  it('daily and weekly UTC occurrences agree with PostgreSQL across DST in other session time zones', async () => {
    const client = await pool.connect();
    try {
      const transitions = [
        ['America/New_York', '2027-03-13T15:00:00.000Z'],
        ['Europe/Berlin', '2027-03-27T15:00:00.000Z'],
      ];
      for (const [timezone, iso] of transitions) {
        const anchor = new Date(iso);
        await client.query('SELECT set_config(\'TimeZone\', $1, false)', [timezone]);
        for (const freq of ['daily', 'weekly'] as const) {
          const id = `dst-${anchor.getUTCDate()}-${freq}`;
          await insert(id, anchor, freq, 2);
          const { rows: [row] } = await client.query<{ last: Date }>(
            `SELECT ${LAST_OCCURRENCE_SQL} AS last FROM server_events e WHERE e.id = $1`, [`${P}-${id}`],
          );
          expect(row.last.toISOString()).toBe(occurrenceStart(anchor, freq, 1).toISOString());
        }
      }
    } finally {
      await client.query('RESET TIME ZONE');
      client.release();
    }
  });

  it('orders and paginates by each next occurrence before applying LIMIT', async () => {
    const day = 86_400_000;
    const anchor = new Date(Date.now() - day + 3_600_000);
    const oneOff = new Date(Date.now() + 600_000);
    await insert('sort-series', anchor, 'daily', 2);
    await insert('sort-oneoff', oneOff, null, null);
    const first = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'upcoming', 1, 0, []);
    const second = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'upcoming', 1, 1, []);
    expect(first.events[0]).toMatchObject({ id: `${P}-sort-oneoff`, next_occurrence_at: oneOff });
    expect(second.events[0]).toMatchObject({
      id: `${P}-sort-series`, starts_at: anchor, next_occurrence_at: occurrenceStart(anchor, 'daily', 1),
    });
  });

  it('returns the live occurrence and anchor, uses a half-open window and rechecks shifts, cancellation and RSVP', async () => {
    const anchor = new Date('2028-01-31T09:31:00.000Z');
    const feb = occurrenceStart(anchor, 'monthly', 1);
    const end = new Date(feb.getTime() + 60_000);
    await insert('remind', anchor, 'monthly', 3);
    await insert('remind-end', end, null, null);
    await ServerEvents.upsertRsvp(`${P}-remind`, `${P}-u`, 'going');
    const before = await ServerEvents.findScheduledInWindow(feb, end);
    expect(before.filter(row => row.server_id === `${P}-srv`)).toEqual([
      expect.objectContaining({ id: `${P}-remind`, starts_at: anchor, occurrence_at: feb }),
    ]);
    const [candidate] = before.filter(row => row.id === `${P}-remind`);
    expect(await ServerEvents.isReminderCurrent(candidate, `${P}-u`)).toBe(true);
    await ServerEvents.upsertRsvp(candidate.id, `${P}-u`, 'not_going');
    expect(await ServerEvents.isReminderCurrent(candidate, `${P}-u`)).toBe(false);
    await ServerEvents.upsertRsvp(candidate.id, `${P}-u`, 'interested');
    await ServerEvents.update(candidate.id, candidate.server_id, { startsAt: new Date(anchor.getTime() - 3_600_000) });
    expect(await ServerEvents.isReminderCurrent(candidate, `${P}-u`)).toBe(false);
    const shifted = new Date(feb.getTime() - 3_600_000);
    const [edited] = (await ServerEvents.findScheduledInWindow(shifted, new Date(shifted.getTime() + 60_000)))
      .filter(row => row.id === candidate.id);
    expect(edited.occurrence_at).toEqual(shifted);
    expect(await ServerEvents.isReminderCurrent(edited, `${P}-u`)).toBe(true);
    await ServerEvents.update(edited.id, edited.server_id, { status: 'cancelled' });
    expect(await ServerEvents.isReminderCurrent(edited, `${P}-u`)).toBe(false);
    expect((await ServerEvents.findScheduledInWindow(shifted, new Date(shifted.getTime() + 60_000)))
      .some(row => row.id === edited.id)).toBe(false);
  });

  it('persists member-only invitations, accepts/declines atomically and removes invites with the event', async () => {
    const invitee = `${P}-invitee`;
    const sid = `${P}-srv`;
    const inviter = `${P}-u`;
    await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_rec_invitee', 'x', 'Invitee', 1)`, [invitee]);
    const start = new Date(Date.now() + 300_000);
    await insert('invited', start, null, null);
    await insert('declined', start, null, null);
    const invitation = { id: `${P}-invited`, server_id: sid, channel_id: null };
    const declined = { ...invitation, id: `${P}-declined` };
    expect(await ServerEvents.invite(invitation, invitee)).toBe('unavailable');
    await q(`INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1,$2,'[]',1)`, [invitee, sid]);
    const writes = await Promise.all([ServerEvents.invite(invitation, invitee), ServerEvents.invite(invitation, invitee)]);
    expect(writes.sort()).toEqual(['created', 'exists']);
    expect(await ServerEvents.invite(declined, invitee)).toBe('created');
    const mine = await ServerEvents.findByServer(sid, invitee, 'upcoming', 30, 0);
    const other = await ServerEvents.findByServer(sid, inviter, 'upcoming', 30, 0);
    expect(mine.events.find(row => row.id === invitation.id)?.my_invitation).toBe('pending');
    expect(other.events.find(row => row.id === invitation.id)?.my_invitation).toBeNull();
    expect(await ServerEvents.respondToInvite(invitation, inviter, 'accepted')).toBe(false);
    expect(await ServerEvents.respondToInvite(invitation, invitee, 'accepted')).toBe(true);
    expect(await ServerEvents.respondToInvite(invitation, invitee, 'declined')).toBe(false);
    expect(await ServerEvents.findMyRsvp(invitation.id, invitee)).toBe('going');
    expect(await ServerEvents.respondToInvite(declined, invitee, 'declined')).toBe(true);
    expect(await ServerEvents.findMyRsvp(declined.id, invitee)).toBe('not_going');
    await ServerEvents.delete(invitation.id, sid);
    expect(await q('SELECT status FROM server_event_invitations WHERE event_id = $1', [invitation.id])).toEqual([]);
  });
});
