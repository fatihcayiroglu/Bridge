// server/db/repositories/CreatorDiscoveryRepository.ts — the creator listing (migration 138). Raw parameterized SQL only.
//
// The page is read in rounds: a round takes listed people newer than the cursor, leaves out those blocked either way
// with the viewer, and lib/creatorDiscovery.ts then drops whom it may not show (a teen, a facet not everyone may see).
// Rounds go on until the page is full or the list ends, at most MAX_ROUNDS, so that a viewer cannot make one request
// read the whole table.
import { pool } from '../postgres/pool';
import {
  cardOf, matches, mayBeListed, type CreatorCard, type CreatorCommunity, type CreatorRow,
} from '../../lib/creatorDiscovery';

const ROUND = 200;
const MAX_ROUNDS = 5;
const COMMUNITIES_PER_CREATOR = 3;

export interface Cursor { at: number; id: string }
export interface ListingState { listedAt: number | null; heldAt: number | null }

export const CreatorDiscovery = {
  async state(userId: string): Promise<(CreatorRow & ListingState) | null> {
    const { rows } = await pool.query(
      `SELECT _id, username, "displayName", "avatarUrl", "avatarColor", facets, "adultOn", "ageAssurance",
              "creatorListedAt", "creatorHeldAt"
         FROM users WHERE _id = $1`, [userId]);
    const r = rows[0];
    if (!r) return null;
    return {
      ...r,
      listedAt: r.creatorListedAt === null ? null : Number(r.creatorListedAt),
      heldAt: r.creatorHeldAt === null ? null : Number(r.creatorHeldAt),
    } as CreatorRow & ListingState;
  },

  /** Listing again keeps the first day; a person who was held stays held. */
  async list(userId: string, now = Date.now()): Promise<boolean> {
    const r = await pool.query(
      `UPDATE users SET "creatorListedAt" = COALESCE("creatorListedAt", $2) WHERE _id = $1 AND "creatorHeldAt" IS NULL`,
      [userId, now]);
    return (r.rowCount ?? 0) === 1;
  },

  async unlist(userId: string): Promise<void> {
    await pool.query('UPDATE users SET "creatorListedAt" = NULL WHERE _id = $1', [userId]);
  },

  /** Staff: hold takes the listing out of Discover until released; the person's own choice is kept. */
  async hold(userId: string, held: boolean, now = Date.now()): Promise<boolean> {
    const r = await pool.query(
      held
        ? `UPDATE users SET "creatorHeldAt" = COALESCE("creatorHeldAt", $2) WHERE _id = $1`
        : `UPDATE users SET "creatorHeldAt" = NULL WHERE _id = $1`,
      held ? [userId, now] : [userId]);
    return (r.rowCount ?? 0) === 1;
  },

  async page(viewerId: string, opts: { after: Cursor | null; limit: number; query: string }, now = new Date())
    : Promise<{ creators: CreatorCard[]; next: Cursor | null }> {
    const found: CreatorCard[] = [];
    let after = opts.after;
    let ended = false;
    for (let round = 0; round < MAX_ROUNDS && found.length < opts.limit && !ended; round++) {
      const { rows } = await pool.query(
        `SELECT u._id, u.username, u."displayName", u."avatarUrl", u."avatarColor", u.facets, u."adultOn",
                u."ageAssurance", u."creatorListedAt", u."creatorHeldAt"
           FROM users u
          WHERE u."creatorListedAt" IS NOT NULL
            AND u."creatorHeldAt" IS NULL
            AND ($2::bigint IS NULL OR u."creatorListedAt" < $2 OR (u."creatorListedAt" = $2 AND u._id > $3))
            AND NOT EXISTS (SELECT 1 FROM blocks b
                             WHERE (b."blockerId" = $1 AND b."blockedId" = u._id)
                                OR (b."blockerId" = u._id AND b."blockedId" = $1))
          ORDER BY u."creatorListedAt" DESC, u._id
          LIMIT $4`,
        [viewerId, after?.at ?? null, after?.id ?? '', ROUND]);
      if (rows.length < ROUND) ended = true;
      for (const r of rows as CreatorRow[]) {
        after = { at: Number(r.creatorListedAt), id: r._id };
        const ok = mayBeListed(r, now);
        if (!ok.ok) continue;
        const card = cardOf(r, ok.facet, []);
        if (!matches(card, opts.query)) continue;
        found.push(card);
        if (found.length === opts.limit) { ended = false; break; }
      }
    }
    const creators = found;
    if (creators.length) {
      const communities = await ownedListedCommunities(creators.map((c) => c.id));
      for (const c of creators) c.communities = communities.get(c.id) ?? [];
    }
    // Where the next page starts: after the last person read, whether shown or not. None when the list ended.
    return { creators, next: ended ? null : after };
  },
};

/** The communities each person owns that are listed in Discover and have members, the largest first. */
async function ownedListedCommunities(ownerIds: string[]): Promise<Map<string, CreatorCommunity[]>> {
  const { rows } = await pool.query(
    `SELECT s."ownerId", s._id, s.name, s."iconUrl", COUNT(m."userId")::int AS "memberCount"
       FROM servers s JOIN members m ON m."serverId" = s._id AND m.banned = FALSE
      WHERE s."ownerId" = ANY($1::text[]) AND s.discoverable = TRUE
      GROUP BY s._id
      ORDER BY s."ownerId", "memberCount" DESC, s._id`, [ownerIds]);
  const out = new Map<string, CreatorCommunity[]>();
  for (const r of rows as Array<{ ownerId: string; _id: string; name: string; iconUrl: string | null; memberCount: number }>) {
    const list = out.get(r.ownerId) ?? [];
    if (list.length < COMMUNITIES_PER_CREATOR) list.push({ _id: r._id, name: r.name, iconUrl: r.iconUrl || null, memberCount: r.memberCount });
    out.set(r.ownerId, list);
  }
  return out;
}
