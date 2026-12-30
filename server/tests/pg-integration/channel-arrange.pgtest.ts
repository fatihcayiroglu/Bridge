// Real PostgreSQL: channels get a place and a category, all of them or none.
import { Channels } from '../../db/repositories';

const db = require('../../db/loader').default;

if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the channel arrangement tests');

const OWNER = 'pgt-arrange-owner';
const [S1, S2] = ['pgt-arrange-1', 'pgt-arrange-2'];
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
  (await db._pool.query(sql, params)).rows;
const clean = async () => {
  await q('DELETE FROM servers WHERE _id = ANY($1)', [[S1, S2]]);
  await q('DELETE FROM channels WHERE "serverId" = ANY($1)', [[S1, S2]]);
  await q('DELETE FROM channel_categories WHERE "serverId" = ANY($1)', [[S1, S2]]);
  await q('DELETE FROM users WHERE _id=$1', [OWNER]);
};
const channel = async (id: string, serverId: string, categoryId: string | null = null) => {
  const made = await Channels.createUnderCapAtomic({
    id, serverId, name: id, type: 'text', topic: '', category: 'GENERAL', categoryId,
    nsfw: 0, bitrate: 64000, slowmode: 0, forumTags: [], createdAt: 1, cap: 10,
  });
  expect(made.status).toBe('created');
};
const placed = () => q(
  'SELECT _id, "order", position, "categoryId" FROM channels WHERE "serverId"=$1 ORDER BY "order"', [S1],
);

describe('real PostgreSQL: arranging channels', () => {
  beforeEach(async () => {
    await clean();
    await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [OWNER]);
    for (const id of [S1, S2]) {
      await q('INSERT INTO servers (_id,name,"ownerId","createdAt") VALUES ($1,$1,$2,1)', [id, OWNER]);
      await q('INSERT INTO channel_categories (_id,"serverId",name,position,"createdAt") VALUES ($1,$2,$1,0,1)', [`${id}-cat`, id]);
    }
    await channel('pgt-arrange-a', S1, `${S1}-cat`);
    await channel('pgt-arrange-b', S1);
    await channel('pgt-arrange-x', S2);
  });
  afterAll(clean);

  it('moves them together, and a category that goes lets its channels go', async () => {
    const both = [
      { id: 'pgt-arrange-b', order: 0, categoryId: `${S1}-cat` },
      { id: 'pgt-arrange-a', order: 1, categoryId: null },
    ];
    expect(await Channels.arrangeChannelsAtomic(S1, both)).toBe(true);
    expect(await placed()).toEqual([
      { _id: 'pgt-arrange-b', order: 0, position: 0, categoryId: `${S1}-cat` },
      { _id: 'pgt-arrange-a', order: 1, position: 1, categoryId: null },
    ]);
    expect(await Channels.deleteCategoryAtomic(`${S1}-cat`, S1)).toBe(true);
    expect((await placed()).map((c) => c.categoryId)).toEqual([null, null]);
  });

  it.each([
    ['a channel', { id: 'pgt-arrange-x', order: 1, categoryId: null }],
    ['a category', { id: 'pgt-arrange-b', order: 1, categoryId: `${S2}-cat` }],
  ])('changes nothing when %s is of another server', async (_what, wrong) => {
    const before = await placed();
    const first = { id: 'pgt-arrange-a', order: 7, categoryId: null };
    expect(await Channels.arrangeChannelsAtomic(S1, [first, wrong])).toBe(false);
    expect(await placed()).toEqual(before);
  });
});
