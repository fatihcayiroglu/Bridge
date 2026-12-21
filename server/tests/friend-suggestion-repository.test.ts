// P10-02 / X-P10-B — friend suggestion SQL contract (mocked pool). The real PostgreSQL behaviour is exercised by
// tests/pg-integration/friend-suggestions.pgtest.ts.
const query = jest.fn();
jest.mock('../db/postgres/pool', () => ({ pool: { query } }));

import { FriendSuggestions, MAX_SUGGESTIONS } from '../db/repositories/FriendSuggestionRepository';

beforeEach(() => query.mockReset());
const flat = (sql: unknown): string => String(sql).replace(/\s+/g, ' ').trim();

describe('FriendSuggestionRepository', () => {
  test('opt-in read: true, false, and null for an unknown account', async () => {
    query.mockResolvedValueOnce({ rows: [{ friendSuggestions: true }] })
      .mockResolvedValueOnce({ rows: [{ friendSuggestions: false }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(FriendSuggestions.getOptIn('u')).resolves.toBe(true);
    await expect(FriendSuggestions.getOptIn('u')).resolves.toBe(false);
    await expect(FriendSuggestions.getOptIn('u')).resolves.toBeNull();
    expect(query.mock.calls[0]).toEqual(['SELECT "friendSuggestions" FROM users WHERE _id = $1', ['u']]);
  });

  test('opt-in write reports whether the account existed', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({});
    await expect(FriendSuggestions.setOptIn('u', true)).resolves.toBe(true);
    await expect(FriendSuggestions.setOptIn('u', false)).resolves.toBe(false);
    await expect(FriendSuggestions.setOptIn('u', false)).resolves.toBe(false);
    expect(query.mock.calls[0]).toEqual(['UPDATE users SET "friendSuggestions" = $2 WHERE _id = $1', ['u', true]]);
  });

  test('suggestion query enforces reciprocal opt-in, mutual friends, exclusions and returns counts only', async () => {
    query.mockResolvedValueOnce({ rows: [{ userId: 'a', mutualFriends: 2, sharedCommunities: 1 }] });
    await expect(FriendSuggestions.suggestionsFor('me', 5)).resolves.toEqual([{ userId: 'a', mutualFriends: 2, sharedCommunities: 1 }]);
    const [sql, params] = query.mock.calls[0];
    const s = flat(sql);
    expect(params).toEqual(['me', 5]);
    expect(s).toContain('JOIN users u ON u._id = c.id AND u."friendSuggestions" = TRUE');
    expect(s).toContain('EXISTS (SELECT 1 FROM users me WHERE me._id = $1 AND me."friendSuggestions" = TRUE)');
    expect(s).toContain("f.status IN ('accepted', 'pending')");
    expect(s).toContain('UNION SELECT b."blockedId" FROM blocks b WHERE b."blockerId" = $1');
    expect(s).toContain('UNION SELECT b."blockerId" FROM blocks b WHERE b."blockedId" = $1');
    expect(s).toContain('NOT EXISTS (SELECT 1 FROM excluded x WHERE x.id = c.id)');
    expect(s).toContain('mc.banned = FALSE AND mm.banned = FALSE');
    expect(s).toContain('ORDER BY c.mutual DESC, "sharedCommunities" DESC, c.id ASC LIMIT $2');
    expect(s).not.toMatch(/SELECT[^;]*\bmf\.id AS/); // the mutual friends themselves are never selected
  });

  test('refuses an invalid limit before any query', async () => {
    for (const bad of [0, MAX_SUGGESTIONS + 1, 1.5, Number.NaN]) {
      await expect(FriendSuggestions.suggestionsFor('me', bad)).rejects.toThrow(RangeError);
    }
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rows: [] });
    await FriendSuggestions.suggestionsFor('me');
    expect(query.mock.calls[0][1]).toEqual(['me', 10]);
  });
});
