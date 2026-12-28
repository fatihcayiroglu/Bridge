// The spaces kept in an account (migration 128): of two devices at once one gets through.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('the spaces of an account', () => {
  const id = `spaces_${Math.random().toString(36).slice(2, 10)}`;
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

  it('are replaced only by who knew the last list', async () => {
    const { Users } = await import('../../db/repositories');
    const list = (name: string) => ({ spaces: [{ id: 'sp_one', name }], removed: [] });
    const all = await Promise.all(['a', 'b', 'c', 'd'].map(name => Users.keepSpaces(id, 0, { revision: 1, ...list(name) })));
    expect(all.filter(Boolean)).toHaveLength(1);
    const first = (await Users.findById(id))?.savedSpaces as { revision: number; spaces: Array<{ name: string }> };
    expect(first).toEqual({ revision: 1, ...list('abcd'[all.indexOf(true)]) });
    expect(await Users.keepSpaces(id, 0, { revision: 1, ...list('late') })).toBe(false);
    expect(await Users.keepSpaces(id, 1, { revision: 2, ...list('next') })).toBe(true);
    await Users.update(id, { savedSpaces: null });
    expect(await Users.keepSpaces(id, 0, { revision: 1, ...list('again') })).toBe(true);
    expect(await Users.keepSpaces('nobody', 0, { revision: 1, ...list('x') })).toBe(false);
  });
});
