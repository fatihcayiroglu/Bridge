// Bridge Labs switches (migration 130): a switch and its history line are written together, and a rollback reads them.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('Labs switches', () => {
  const admin = `labs_${Math.random().toString(36).slice(2, 8)}`;
  let c: Client;
  beforeAll(async () => {
    const { db } = await import('../../db/postgres');
    await (db as unknown as { _initSchema: () => Promise<void> })._initSchema();
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [admin]);
    await c.query(`DELETE FROM lab_switch_history WHERE "featureId" = 'live-captions'`);
    await c.query(`DELETE FROM lab_switches WHERE id = 'live-captions'`);
  });
  afterAll(async () => {
    await c.query(`DELETE FROM lab_switch_history WHERE "featureId" = 'live-captions'`);
    await c.query(`DELETE FROM lab_switches WHERE id = 'live-captions'`);
    await c.query('DELETE FROM users WHERE _id = $1', [admin]);
    await c.end();
  });

  it('keep a signed row and its history; a rollback goes back one change; the admin may leave', async () => {
    const { setSwitch, rollbackSwitch, killedFeatures, forgetSwitches } = await import('../../lib/labs/switches');
    const { Labs } = await import('../../db/repositories/LabsRepository');
    await setSwitch('live-captions', true, 'first', admin, 1000);
    expect((await killedFeatures()).has('live-captions')).toBe(true);
    await setSwitch('live-captions', false, 'second', admin, 2000);
    expect((await rollbackSwitch('live-captions', admin, 3000)).killed).toBe(true);
    forgetSwitches();
    expect((await killedFeatures()).has('live-captions')).toBe(true);
    expect((await Labs.history('live-captions', 10)).map((h) => h.note)).toEqual([expect.stringMatching(/^rollback/), 'second', 'first']);
    // A tampered row counts as off, even one that says on.
    await c.query(`UPDATE lab_switches SET killed = false WHERE id = 'live-captions'`);
    forgetSwitches();
    expect((await killedFeatures()).has('live-captions')).toBe(true);
    await c.query('DELETE FROM users WHERE _id = $1', [admin]);
    const kept = await Labs.switches();
    expect(kept.find((s) => s.id === 'live-captions')?.updatedBy).toBeNull();
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [admin]);
  });
});
