// Real PostgreSQL: a friend request that was declined can be made again, by either side.
import { Social } from '../../db/repositories';

const db = require('../../db/loader').default;

if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the friend request tests');

const A = 'pgt-friendagain-a';
const B = 'pgt-friendagain-b';
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
  (await db._pool.query(sql, params)).rows;
const rows = () => q(
  'SELECT "userId","friendId",status FROM friendships WHERE "userId" = ANY($1) ORDER BY "createdAt"',
  [[A, B]],
);
const clean = () => q('DELETE FROM users WHERE _id = ANY($1)', [[A, B]]);

describe('real PostgreSQL: a declined friend request', () => {
  beforeEach(async () => {
    await clean();
    for (const id of [A, B]) {
      await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [id]);
    }
  });
  afterAll(clean);

  it.each([[A, B], [B, A]])('is made again from %s to %s', async (from, to) => {
    const first = await Social.createFriendship(A, B);
    await Social.declineFriendship(first._id);
    const again = await Social.createFriendship(from, to);
    expect(again._id).not.toBe(first._id);
    expect(await rows()).toEqual([{ userId: from, friendId: to, status: 'pending' }]);
  });

  it('is one request when both sides ask at once', async () => {
    const first = await Social.createFriendship(A, B);
    await Social.declineFriendship(first._id);
    const made = await Promise.all([
      Social.createFriendship(A, B), Social.createFriendship(B, A), Social.createFriendship(A, B),
    ]);
    expect(new Set(made.map(f => f._id)).size).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  it('leaves a pending or accepted friendship as it is', async () => {
    const first = await Social.createFriendship(A, B);
    expect((await Social.createFriendship(B, A))._id).toBe(first._id);
    await Social.acceptFriendship(first._id);
    expect((await Social.createFriendship(B, A))._id).toBe(first._id);
    expect(await rows()).toEqual([{ userId: A, friendId: B, status: 'accepted' }]);
  });
});
