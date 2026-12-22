// server/tests/pg-integration/friend-suggestions.pgtest.ts
//
// P10-02 / X-P10-B migration 102 on a REAL PostgreSQL: the opt-in column and every inclusion/exclusion rule of the
// suggestion query. Runs only with PG_TEST_URL; removes its rows.

import { FriendSuggestions } from '../../db/repositories/FriendSuggestionRepository';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = 'pgt-fs';
const id = (s: string) => `${P}-${s}`;
const PEOPLE = ['me', 'f1', 'f2', 'cand', 'shy', 'blocked', 'blocker', 'pending', 'friend', 'co'] as const;
const OPTED_IN = new Set(['me', 'cand', 'blocked', 'blocker', 'pending', 'friend', 'co']);

RUN('real PostgreSQL — opt-in friend suggestions (102)', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows;
  const cleanup = async () => {
    const ids = PEOPLE.map(id);
    await q(`DELETE FROM friendships WHERE "userId" = ANY($1::text[]) OR "friendId" = ANY($1::text[])`, [ids]);
    await q(`DELETE FROM blocks WHERE "blockerId" = ANY($1::text[]) OR "blockedId" = ANY($1::text[])`, [ids]);
    await q(`DELETE FROM members WHERE "serverId" = ANY($1::text[])`, [[id('s1'), id('s2')]]);
    await q(`DELETE FROM servers WHERE _id = ANY($1::text[])`, [[id('s1'), id('s2')]]);
    await q(`DELETE FROM users WHERE _id = ANY($1::text[])`, [ids]);
  };
  const friends = (a: string, b: string, status = 'accepted') => q(
    `INSERT INTO friendships (_id, "userId", "friendId", status, "createdAt") VALUES ($1, $2, $3, $4, 1)`,
    [id(`fr-${a}-${b}`), id(a), id(b), status]);
  const member = (u: string, s: string, banned = false) => q(
    `INSERT INTO members ("userId", "serverId", "joinedAt", banned) VALUES ($1, $2, 1, $3)`, [id(u), id(s), banned]);

  beforeAll(async () => {
    await cleanup();
    for (const p of PEOPLE) {
      await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt", "friendSuggestions")
               VALUES ($1, $2, 'x', $2, 1, $3)`, [id(p), `pgt_fs_${p}`, OPTED_IN.has(p)]);
    }
    await q(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 's1', $2, 1), ($3, 's2', $2, 1)`, [id('s1'), id('me'), id('s2')]);
    // me's friends
    await friends('me', 'f1'); await friends('f2', 'me');
    // friends of friends
    await friends('f1', 'cand'); await friends('cand', 'f2');         // 2 mutual, opted in → suggested first
    await friends('f1', 'shy');                                       // not opted in → never
    await friends('f1', 'blocked'); await friends('f1', 'blocker');   // blocks either way → never
    await friends('f2', 'pending'); await friends('pending', 'me', 'pending'); // pending with me → never
    await friends('f1', 'friend'); await friends('me', 'friend');     // already my friend → never
    await friends('f2', 'co');                                        // 1 mutual + shared community
    await q(`INSERT INTO blocks (_id, "blockerId", "blockedId", "createdAt") VALUES ($1, $2, $3, 1), ($4, $5, $2, 1)`,
      [id('b1'), id('me'), id('blocked'), id('b2'), id('blocker')]);
    await member('me', 's1'); await member('co', 's1'); await member('me', 's2'); await member('co', 's2', true);
    await member('cand', 's2');
  });
  afterAll(cleanup);

  it('the column exists, is NOT NULL and defaults to FALSE', async () => {
    const [col] = await q(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'friendSuggestions'`);
    expect(col).toEqual({ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
    await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_fs_default', 'x', 'd', 1)`, [id('default')]);
    try {
      await expect(FriendSuggestions.getOptIn(id('default'))).resolves.toBe(false);
    } finally { await q(`DELETE FROM users WHERE _id = $1`, [id('default')]); }
  });

  it('suggests only opted-in friends-of-friends, never excluded ones, ranked by mutual friends then shared communities', async () => {
    const rows = await FriendSuggestions.suggestionsFor(id('me'), 20);
    expect(rows).toEqual([
      { userId: id('cand'), mutualFriends: 2, sharedCommunities: 1 },
      { userId: id('co'), mutualFriends: 1, sharedCommunities: 1 }, // s2 does not count: co is banned there
    ]);
  });

  it('is reciprocal: a caller who has not opted in gets nothing; toggling works', async () => {
    await FriendSuggestions.setOptIn(id('me'), false);
    await expect(FriendSuggestions.suggestionsFor(id('me'), 20)).resolves.toEqual([]);
    await expect(FriendSuggestions.getOptIn(id('me'))).resolves.toBe(false);
    await FriendSuggestions.setOptIn(id('me'), true);
    await expect(FriendSuggestions.suggestionsFor(id('me'), 1)).resolves.toEqual([{ userId: id('cand'), mutualFriends: 2, sharedCommunities: 1 }]);
    await expect(FriendSuggestions.setOptIn(id('nobody'), true)).resolves.toBe(false);
  });

  it('a candidate who turns it off disappears at once', async () => {
    await FriendSuggestions.setOptIn(id('cand'), false);
    try {
      expect((await FriendSuggestions.suggestionsFor(id('me'), 20)).map((r) => r.userId)).toEqual([id('co')]);
    } finally { await FriendSuggestions.setOptIn(id('cand'), true); }
  });
});
