// server/db/repositories/FriendSuggestionRepository.ts
//
// P10-02 / X-P10-B — opt-in friend suggestions (migration 102).
//
// Privacy rules, all enforced in the single query below:
//   · reciprocal opt-in: nothing is returned unless the CALLER has turned suggestions on, and only accounts that
//     turned it on themselves can appear (users."friendSuggestions", FALSE by default);
//   · a candidate needs at least one MUTUAL FRIEND (accepted friendships both ways). Sharing a community alone
//     never makes anyone suggestable; it only ranks candidates that already share a friend. This also bounds the
//     work: candidates are friends-of-friends, never every member of a large community;
//   · excluded: the caller, existing friends, pending requests in either direction, and blocks in either
//     direction;
//   · the result names WHY (counts only). It never names the mutual friends or the shared communities.

import { pool } from '../postgres/pool';

export interface FriendSuggestionRow {
  userId: string;
  mutualFriends: number;
  sharedCommunities: number;
}

export const MAX_SUGGESTIONS = 20;

export class FriendSuggestionRepository {
  /** null when the account does not exist. */
  async getOptIn(userId: string): Promise<boolean | null> {
    const res = await pool.query<{ friendSuggestions: boolean }>(
      `SELECT "friendSuggestions" FROM users WHERE _id = $1`, [userId],
    );
    return res.rows[0] ? res.rows[0].friendSuggestions === true : null;
  }

  async setOptIn(userId: string, enabled: boolean): Promise<boolean> {
    const res = await pool.query(`UPDATE users SET "friendSuggestions" = $2 WHERE _id = $1`, [userId, enabled]);
    return (res.rowCount ?? 0) === 1;
  }

  async suggestionsFor(userId: string, limit = 10): Promise<FriendSuggestionRow[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SUGGESTIONS) throw new RangeError('invalid suggestion limit');
    const res = await pool.query<FriendSuggestionRow>(
      `WITH my_friends AS (
         SELECT CASE WHEN f."userId" = $1 THEN f."friendId" ELSE f."userId" END AS id
           FROM friendships f
          WHERE f.status = 'accepted' AND (f."userId" = $1 OR f."friendId" = $1)
       ), excluded AS (
         SELECT CASE WHEN f."userId" = $1 THEN f."friendId" ELSE f."userId" END AS id
           FROM friendships f
          WHERE (f."userId" = $1 OR f."friendId" = $1) AND f.status IN ('accepted', 'pending')
         UNION SELECT b."blockedId" FROM blocks b WHERE b."blockerId" = $1
         UNION SELECT b."blockerId" FROM blocks b WHERE b."blockedId" = $1
       ), candidates AS (
         SELECT CASE WHEN f."userId" = mf.id THEN f."friendId" ELSE f."userId" END AS id, COUNT(*) AS mutual
           FROM friendships f
           JOIN my_friends mf ON f."userId" = mf.id OR f."friendId" = mf.id
          WHERE f.status = 'accepted'
          GROUP BY 1
       )
       SELECT c.id AS "userId",
              c.mutual::int AS "mutualFriends",
              (SELECT COUNT(*)::int
                 FROM members mc JOIN members mm ON mm."serverId" = mc."serverId"
                WHERE mc."userId" = c.id AND mm."userId" = $1 AND mc.banned = FALSE AND mm.banned = FALSE
              ) AS "sharedCommunities"
         FROM candidates c
         JOIN users u ON u._id = c.id AND u."friendSuggestions" = TRUE
        WHERE c.id <> $1
          AND EXISTS (SELECT 1 FROM users me WHERE me._id = $1 AND me."friendSuggestions" = TRUE)
          AND NOT EXISTS (SELECT 1 FROM excluded x WHERE x.id = c.id)
        ORDER BY c.mutual DESC, "sharedCommunities" DESC, c.id ASC
        LIMIT $2`,
      [userId, limit],
    );
    return res.rows;
  }
}

export const FriendSuggestions = new FriendSuggestionRepository();
