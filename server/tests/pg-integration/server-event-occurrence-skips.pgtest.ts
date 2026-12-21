// server/tests/pg-integration/server-event-occurrence-skips.pgtest.ts
//
// X-P10-C migration 101 on a REAL PostgreSQL: the cancelled-occurrence CHECK (including its NULL logic), the atomic
// cancel/restore statement, and that "next", "last", upcoming/past and reminders all skip cancelled occurrences.
// Runs only with PG_TEST_URL; removes its rows.

import { ServerEvents } from '../../db/repositories/ServerEventRepository';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = 'pgt-skip';
const DAY = 86_400_000;

RUN('real PostgreSQL — cancelled event occurrences (101)', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows;
  const cleanup = async () => {
    await q(`DELETE FROM server_events WHERE server_id = $1`, [`${P}-srv`]);
    await q(`DELETE FROM servers WHERE _id = $1`, [`${P}-srv`]);
    await q(`DELETE FROM users WHERE _id = $1`, [`${P}-u`]);
  };
  const insert = (id: string, startsAt: Date, freq: string | null, count: number | null, skips: unknown) => q(
    `INSERT INTO server_events (id, server_id, creator_id, title, starts_at, recurrence_freq, recurrence_count, recurrence_skips)
     VALUES ($1, $2, $3, 't', $4, $5, $6, $7::integer[])`, [`${P}-${id}`, `${P}-srv`, `${P}-u`, startsAt, freq, count, skips]);
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id.replace(`${P}-`, '')).sort();

  beforeAll(async () => {
    await cleanup();
    await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_skip_u', 'x', 'u', 1)`, [`${P}-u`]);
    await q(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 'skip', $2, 1)`, [`${P}-srv`, `${P}-u`]);
  });
  afterAll(cleanup);
  beforeEach(() => q(`DELETE FROM server_events WHERE server_id = $1`, [`${P}-srv`]));

  it('the column is a nullable integer array with its CHECK', async () => {
    const [col] = await q(`SELECT data_type, udt_name, is_nullable FROM information_schema.columns
      WHERE table_name = 'server_events' AND column_name = 'recurrence_skips'`);
    expect(col).toEqual({ data_type: 'ARRAY', udt_name: '_int4', is_nullable: 'YES' });
    const [con] = await q(`SELECT conname FROM pg_constraint WHERE conname = 'server_events_recurrence_skips_valid'`);
    expect(con).toEqual({ conname: 'server_events_recurrence_skips_valid' });
  });

  it('CONTROL: the database refuses meaningless lists, including the NULL-logic cases', async () => {
    const start = new Date('2027-01-01T10:00:00Z');
    const refused: Array<[string, string | null, number | null, unknown]> = [
      ['one-off', null, null, [0]],          // no rule: recurrence_count IS NOT NULL is FALSE, not NULL
      ['empty', 'weekly', 4, []],            // empty list must be NULL
      ['null-entry', 'weekly', 4, [1, null]], // NULL entry: ALL would be NULL; array_position term makes it FALSE
      ['only-null', 'weekly', 4, [null]],
      ['negative', 'weekly', 4, [-1]],
      ['too-high', 'weekly', 4, [4]],
      ['every-one', 'weekly', 3, [0, 1, 2]], // at least one occurrence must remain
    ];
    for (const [id, freq, count, skips] of refused) {
      await expect(insert(id, start, freq, count, skips)).rejects.toThrow(/server_events_recurrence_skips_valid|check constraint/i);
    }
    await expect(insert('ok', start, 'weekly', 3, [0, 2])).resolves.toBeDefined();
    await expect(insert('none', start, 'weekly', 3, null)).resolves.toBeDefined();
  });

  it('next and last occurrence, upcoming and past skip cancelled occurrences', async () => {
    const now = Date.now();
    const start = new Date(now - 14 * DAY + 3_600_000); // weekly x4: -14d, -7d, +1h, +7d (each +1h)
    await insert('skip-next', start, 'weekly', 4, [2]);         // next = +7d
    await insert('skip-tail', start, 'weekly', 4, [2, 3]);      // last kept = -7d → past
    await insert('skip-last', start, 'weekly', 4, [3]);         // next = +1h, still upcoming
    await insert('plain', start, 'weekly', 4, null);
    await insert('skip-first-future', new Date(now + DAY), 'daily', 3, [0]); // next = +2d

    const upcoming = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'upcoming', 50, 0, []);
    const past = await ServerEvents.findByServer(`${P}-srv`, `${P}-u`, 'past', 50, 0, []);
    expect(ids(upcoming.events)).toEqual(['plain', 'skip-first-future', 'skip-last', 'skip-next']);
    expect(upcoming.total).toBe(4);
    expect(ids(past.events)).toEqual(['skip-tail']);
    const next = Object.fromEntries(upcoming.events.map((e) => [e.id.replace(`${P}-`, ''), new Date((e as unknown as { next_occurrence_at: Date }).next_occurrence_at).getTime()]));
    expect(next['skip-next']).toBe(start.getTime() + 21 * DAY);
    expect(next['skip-last']).toBe(start.getTime() + 14 * DAY);
    expect(next.plain).toBe(start.getTime() + 14 * DAY);
    expect(next['skip-first-future']).toBe(now + 2 * DAY);
  });

  it('reminders are not produced for a cancelled occurrence', async () => {
    const start = new Date('2027-03-01T18:00:00Z');
    await insert('remind', start, 'daily', 3, [1]);
    const around = (t: number) => ServerEvents.findScheduledInWindow(new Date(t - 30 * 60_000), new Date(t + 30 * 60_000));
    expect(await around(start.getTime() + DAY)).toEqual([]);
    const kept = await around(start.getTime() + 2 * DAY);
    expect(kept.map((r) => new Date(r.occurrence_at).getTime())).toEqual([start.getTime() + 2 * DAY]);
  });

  it('cancel/restore is atomic, de-duplicated, refuses the last occurrence and a changed schedule', async () => {
    const start = new Date('2027-05-03T09:00:00Z');
    await insert('edit', start, 'weekly', 3, null);
    const expected = { startsAt: start, freq: 'weekly', count: 3 };
    const id = `${P}-edit`;
    const srv = `${P}-srv`;

    await Promise.all([1, 1, 2].map((n) => ServerEvents.setOccurrenceCancelled(id, srv, n, true, expected).catch((e) => e)));
    const [both] = await q(`SELECT recurrence_skips FROM server_events WHERE id = $1`, [id]);
    expect(both.recurrence_skips).toEqual([1, 2]); // concurrent writers: nothing lost, nothing doubled

    await expect(ServerEvents.setOccurrenceCancelled(id, srv, 0, true, expected)).resolves.toBe('last');
    await expect(ServerEvents.setOccurrenceCancelled(id, srv, 1, true, { ...expected, count: 4 })).resolves.toBe('stale');
    await expect(ServerEvents.setOccurrenceCancelled(id, srv, 3, true, expected)).resolves.toBe('stale'); // past the end

    const restored = await ServerEvents.setOccurrenceCancelled(id, srv, 1, false, expected);
    expect(restored).toMatchObject({ recurrence_skips: [2] });
    const cleared = await ServerEvents.setOccurrenceCancelled(id, srv, 2, false, expected);
    expect(cleared).toMatchObject({ recurrence_skips: null });
  });
});
