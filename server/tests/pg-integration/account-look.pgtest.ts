// The look kept in an account (migration 122): of two devices at once one gets through.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('the look of an account', () => {
  const id = `look_${Math.random().toString(36).slice(2, 10)}`;
  let c: Client;
  beforeAll(async () => {
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [id]);
  });
  afterAll(async () => {
    await c.query('DELETE FROM users WHERE _id = $1', [id]);
    await c.end();
  });

  it('is replaced only by who knew the last one', async () => {
    const { Users } = await import('../../db/repositories');
    const look = (name: string) => ({ format: 'bridge-appearance', name });
    const all = await Promise.all(['a', 'b', 'c', 'd'].map(name => Users.keepLook(id, 0, { revision: 1, look: look(name) })));
    expect(all.filter(Boolean)).toHaveLength(1);
    const first = (await Users.findById(id))?.savedLook as { revision: number; look: { name: string } };
    expect(first).toEqual({ revision: 1, look: look('abcd'[all.indexOf(true)]) });
    expect(await Users.keepLook(id, 0, { revision: 1, look: look('late') })).toBe(false);
    expect(await Users.keepLook(id, 1, { revision: 2, look: look('next') })).toBe(true);
    await Users.update(id, { savedLook: null });
    expect(await Users.keepLook(id, 0, { revision: 1, look: look('again') })).toBe(true);
    expect(await Users.keepLook('nobody', 0, { revision: 1, look: look('x') })).toBe(false);
  });
});
