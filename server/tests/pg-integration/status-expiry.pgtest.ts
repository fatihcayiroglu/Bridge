// When status words go (migration 129): the people whose time is up are found, oldest end first, and no one else.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('status expiry', () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const ids = ['late', 'early', 'later', 'kept'].map((n) => `exp_${tag}_${n}`);
  let c: Client;
  beforeAll(async () => {
    const { db } = await import('../../db/postgres');
    await (db as unknown as { _initSchema: () => Promise<void> })._initSchema();
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    for (const id of ids) {
      await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [id]);
    }
  });
  afterAll(async () => {
    await c.query('DELETE FROM users WHERE _id = ANY($1)', [ids]);
    await c.end();
  });

  it('lists the ended ones, oldest end first, and keeps the intent column', async () => {
    const { Users } = await import('../../db/repositories');
    const now = 10_000_000;
    await Users.update(ids[0], { statusText: 'a', intent: 'play', statusExpiresAt: now - 10 });
    await Users.update(ids[1], { statusText: 'b', statusExpiresAt: now - 500 });
    await Users.update(ids[2], { statusText: 'c', statusExpiresAt: now + 500 });
    await Users.update(ids[3], { statusText: 'd' });
    const found = (await Users.findExpiredStatus(now, 50)).filter((id) => id.includes(tag));
    expect(found).toEqual([ids[1], ids[0]]);
    expect((await Users.findById(ids[0]))?.intent).toBe('play');
    expect((await Users.findExpiredStatus(now, 1)).length).toBeLessThanOrEqual(1);
  });
});
