// Incidents and their subscriptions on real PostgreSQL (migration 137): updates are appended without losing one when
// two staff members write at once, a resolved incident takes no more updates but a postmortem, the public page keeps
// resolved incidents thirty days, and an incident outlives the staff member who wrote it while a subscription goes
// with its person.
import type { TransactionRunner } from '../../lib/accountDeletion';

const db = require('../../db/loader').default;
const { Incidents } = require('../../db/repositories/IncidentsRepository');
const { eraseAccountData } = require('../../lib/accountDeletion');
const { SHOWN_FOR_MS, UPDATES_MAX } = require('../../lib/incidents');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-incident-';
const [STAFF, ANNA, BEN] = ['staff', 'anna', 'ben'].map((n) => P + n) as [string, string, string];
const OPENING = { title: 'Messages arrive late', severity: 'major', parts: ['messaging'], maintenance: false, stage: 'investigating', text: 'Looking.' };

RUN('incidents', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const clean = async () => {
    await q('DELETE FROM incidents WHERE title LIKE $1 OR "createdBy" LIKE $2', ['pgt %', `${P}%`]);
    await q('DELETE FROM incident_subscriptions WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    for (const id of [STAFF, ANNA, BEN]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
  });
  beforeEach(async () => { await q('DELETE FROM incidents WHERE "createdBy" = $1 OR "createdBy" IS NULL AND title LIKE $2', [STAFF, 'pgt %']); });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('an incident opens with its first update and keeps every later one, also when two are written at once', async () => {
    const opened = await Incidents.open(STAFF, { ...OPENING, title: 'pgt late' }, 1000);
    expect(opened).toMatchObject({ title: 'pgt late', stage: 'investigating', parts: ['messaging'], updates: [{ at: 1000, stage: 'investigating', text: 'Looking.' }], resolvedAt: null });
    const both = await Promise.all([
      Incidents.addUpdate(opened.id, 'identified', 'A full disk.', 2000),
      Incidents.addUpdate(opened.id, 'monitoring', 'Space freed.', 3000),
    ]);
    expect(both.every((r: { ok: boolean }) => r.ok)).toBe(true);
    const now = await Incidents.get(opened.id);
    expect(now.updates.map((u: { text: string }) => u.text).sort()).toEqual(['A full disk.', 'Looking.', 'Space freed.']);
    expect(await Incidents.addUpdate('nope', 'identified', 'x')).toEqual({ ok: false, why: 'missing' });
  });

  test('a resolved incident takes no more updates, but a postmortem; an open one takes no postmortem', async () => {
    const opened = await Incidents.open(STAFF, { ...OPENING, title: 'pgt calls' }, 1000);
    expect(await Incidents.setPostmortem(opened.id, 'Too soon')).toEqual({ ok: false, why: 'resolved' });
    const done = await Incidents.addUpdate(opened.id, 'resolved', 'Back.', 5000);
    expect(done.value).toMatchObject({ stage: 'resolved', resolvedAt: 5000 });
    expect(await Incidents.addUpdate(opened.id, 'monitoring', 'again')).toEqual({ ok: false, why: 'resolved' });
    expect((await Incidents.setPostmortem(opened.id, 'The disk filled.', 6000)).value).toMatchObject({ postmortem: 'The disk filled.', updatedAt: 6000 });
    expect((await Incidents.setPostmortem(opened.id, null)).value.postmortem).toBeNull();
    expect(await Incidents.setPostmortem('nope', 'x')).toEqual({ ok: false, why: 'missing' });
  });

  test('no incident takes more than its limit of updates', async () => {
    const opened = await Incidents.open(STAFF, { ...OPENING, title: 'pgt long' }, 1000);
    await q('UPDATE incidents SET updates = (SELECT jsonb_agg(jsonb_build_object(\'at\', g, \'stage\', \'investigating\', \'text\', \'x\')) FROM generate_series(1, $2::int) g) WHERE _id = $1', [opened.id, UPDATES_MAX]);
    expect(await Incidents.addUpdate(opened.id, 'identified', 'one more')).toEqual({ ok: false, why: 'full' });
  });

  test('the public page holds open incidents and those resolved within thirty days', async () => {
    const now = 100 * SHOWN_FOR_MS;
    const open = await Incidents.open(STAFF, { ...OPENING, title: 'pgt open' }, now - 5);
    const recent = await Incidents.open(STAFF, { ...OPENING, title: 'pgt recent' }, now - 10);
    await Incidents.addUpdate(recent.id, 'resolved', 'ok', now - SHOWN_FOR_MS + 1);
    const old = await Incidents.open(STAFF, { ...OPENING, title: 'pgt old' }, now - 3 * SHOWN_FOR_MS);
    await Incidents.addUpdate(old.id, 'resolved', 'ok', now - SHOWN_FOR_MS - 1);
    const shown = (await Incidents.shown(now)).map((i: { id: string }) => i.id);
    expect(shown).toEqual(expect.arrayContaining([open.id, recent.id]));
    expect(shown).not.toContain(old.id);
    const listed = await Incidents.list(50);
    expect(listed.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([open.id, recent.id, old.id]));
    expect((await Incidents.list(50, now - 6)).map((i: { id: string }) => i.id)).not.toContain(open.id);
  });

  test('a subscription is the person\'s own and goes with them; an incident stays and forgets who wrote it', async () => {
    const opened = await Incidents.open(STAFF, { ...OPENING, title: 'pgt stays' }, 1000);
    await Incidents.subscribe(ANNA); await Incidents.subscribe(ANNA); await Incidents.subscribe(BEN);
    expect(await Incidents.subscribed(ANNA)).toBe(true);
    const all = await Incidents.subscribers('', 1000);
    expect(all.filter((id: string) => id.startsWith(P))).toEqual([ANNA, BEN]);
    expect((await Incidents.subscribers(ANNA, 1000)).filter((id: string) => id.startsWith(P))).toEqual([BEN]);
    await Incidents.unsubscribe(BEN);
    expect(await Incidents.subscribed(BEN)).toBe(false);

    await eraseAccountData(db._pool, db._transaction as TransactionRunner, ANNA);
    expect(await Incidents.subscribed(ANNA)).toBe(false);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, STAFF);
    expect((await q('SELECT "createdBy" FROM incidents WHERE _id = $1', [opened.id]))[0]).toEqual({ createdBy: null });
  });
});
