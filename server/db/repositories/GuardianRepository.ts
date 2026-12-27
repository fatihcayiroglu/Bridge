// server/db/repositories/GuardianRepository.ts
// Parental controls (migration 124; server/lib/guardians.ts). Raw parameterized SQL only.

import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';

export type LinkState = 'invited' | 'active' | 'ended';

export interface GuardianLink {
  _id: string;
  teenId: string;
  guardianId: string;
  linkState: LinkState;
  lockDmFriends: boolean;
  lockSuggestionsOff: boolean;
  createdAt: number;
  activeAt: number | null;
  endedAt: number | null;
}

export interface GuardianLocks { dmFriends: boolean; suggestionsOff: boolean }

/** A teen has at most this many guardians (asked or working). */
export const MAX_GUARDIANS = 2;

const COLUMNS = `_id, "teenId", "guardianId", "linkState", "lockDmFriends", "lockSuggestionsOff",
  "createdAt", "activeAt", "endedAt"`;

function row(raw: Record<string, unknown>): GuardianLink {
  return {
    _id: String(raw._id),
    teenId: String(raw.teenId),
    guardianId: String(raw.guardianId),
    linkState: raw.linkState as LinkState,
    lockDmFriends: raw.lockDmFriends === true,
    lockSuggestionsOff: raw.lockSuggestionsOff === true,
    createdAt: Number(raw.createdAt),
    activeAt: raw.activeAt == null ? null : Number(raw.activeAt),
    endedAt: raw.endedAt == null ? null : Number(raw.endedAt),
  };
}

export class GuardianRepository {
  /** Every link where the person is the teen or the guardian. */
  async linksOf(userId: string): Promise<GuardianLink[]> {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM guardian_links WHERE "teenId" = $1 OR "guardianId" = $1 ORDER BY "createdAt" ASC, _id ASC`,
      [userId]);
    return rows.map(row);
  }

  async find(id: string): Promise<GuardianLink | null> {
    const { rows } = await pool.query(`SELECT ${COLUMNS} FROM guardian_links WHERE _id = $1`, [id]);
    return rows[0] ? row(rows[0]) : null;
  }

  /**
   * The teen asks an adult. Refused (null) when the pair exists already, whatever its state, or when the teen has
   * MAX_GUARDIANS asked or working. The teen's own row is locked first, so asks made at the same moment are
   * counted one after the other (READ COMMITTED alone would let each of them see the others as absent).
   */
  async invite(teenId: string, guardianId: string, now = Date.now()): Promise<GuardianLink | null> {
    return withTransaction(async (client) => {
      const teen = await client.query(`SELECT _id FROM users WHERE _id = $1 FOR UPDATE`, [teenId]);
      if (!teen.rows[0]) return null;
      const { rows } = await client.query(
        `INSERT INTO guardian_links (_id, "teenId", "guardianId", "linkState", "createdAt")
         SELECT $1, $2, $3, 'invited', $4
          WHERE (SELECT count(*) FROM guardian_links WHERE "teenId" = $2 AND "linkState" <> 'ended') < $5
         ON CONFLICT ("teenId", "guardianId") DO NOTHING
         RETURNING ${COLUMNS}`,
        [uuidv4(), teenId, guardianId, now, MAX_GUARDIANS]);
      return rows[0] ? row(rows[0]) : null;
    });
  }

  /**
   * The guardian accepts. In the same transaction the teen's settings are brought under the locks, and an age
   * that was only self-declared becomes 'guardian_confirmed' (still not verified age).
   */
  async accept(id: string, guardianId: string, now = Date.now()): Promise<GuardianLink | null> {
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE guardian_links SET "linkState" = 'active', "activeAt" = $3
          WHERE _id = $1 AND "guardianId" = $2 AND "linkState" = 'invited'
          RETURNING ${COLUMNS}`,
        [id, guardianId, now]);
      if (!rows[0]) return null;
      const link = row(rows[0]);
      await client.query(
        `UPDATE users SET
           "dmPrivacy" = CASE WHEN $2 AND "dmPrivacy" = 'everyone' THEN 'friends' ELSE "dmPrivacy" END,
           "friendSuggestions" = CASE WHEN $3 THEN FALSE ELSE "friendSuggestions" END,
           "ageAssurance" = CASE WHEN "ageAssurance" = 'self_declared' THEN 'guardian_confirmed' ELSE "ageAssurance" END
         WHERE _id = $1`,
        [link.teenId, link.lockDmFriends, link.lockSuggestionsOff]);
      return link;
    });
  }

  /** The guardian changes the locks of a working link; the teen's settings follow at once. */
  async setLocks(id: string, guardianId: string, locks: GuardianLocks): Promise<GuardianLink | null> {
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE guardian_links SET "lockDmFriends" = $3, "lockSuggestionsOff" = $4
          WHERE _id = $1 AND "guardianId" = $2 AND "linkState" = 'active'
          RETURNING ${COLUMNS}`,
        [id, guardianId, locks.dmFriends, locks.suggestionsOff]);
      if (!rows[0]) return null;
      const link = row(rows[0]);
      await client.query(
        `UPDATE users SET
           "dmPrivacy" = CASE WHEN $2 AND "dmPrivacy" = 'everyone' THEN 'friends' ELSE "dmPrivacy" END,
           "friendSuggestions" = CASE WHEN $3 THEN FALSE ELSE "friendSuggestions" END
         WHERE _id = $1`,
        [link.teenId, link.lockDmFriends, link.lockSuggestionsOff]);
      return link;
    });
  }

  /** The teen ends a link: the row stays as 'ended' so that the guardian learns of it. An ask is withdrawn. */
  async endByTeen(id: string, teenId: string, now = Date.now()): Promise<'ended' | 'withdrawn' | null> {
    const withdrawn = await pool.query(
      `DELETE FROM guardian_links WHERE _id = $1 AND "teenId" = $2 AND "linkState" = 'invited'`, [id, teenId]);
    if ((withdrawn.rowCount ?? 0) === 1) return 'withdrawn';
    const ended = await pool.query(
      `UPDATE guardian_links SET "linkState" = 'ended', "endedAt" = $3
        WHERE _id = $1 AND "teenId" = $2 AND "linkState" = 'active'`, [id, teenId, now]);
    return (ended.rowCount ?? 0) === 1 ? 'ended' : null;
  }

  /** The guardian declines, ends or dismisses a link: the row goes. */
  async removeByGuardian(id: string, guardianId: string): Promise<boolean> {
    const { rowCount } = await pool.query(`DELETE FROM guardian_links WHERE _id = $1 AND "guardianId" = $2`, [id, guardianId]);
    return (rowCount ?? 0) === 1;
  }

  /** The locks that hold for a teen: every working link that sets one counts. */
  async locksFor(teenId: string): Promise<GuardianLocks> {
    const { rows } = await pool.query(
      `SELECT coalesce(bool_or("lockDmFriends"), FALSE) AS "dmFriends",
              coalesce(bool_or("lockSuggestionsOff"), FALSE) AS "suggestionsOff"
         FROM guardian_links WHERE "teenId" = $1 AND "linkState" = 'active'`,
      [teenId]);
    return { dmFriends: rows[0]?.dmFriends === true, suggestionsOff: rows[0]?.suggestionsOff === true };
  }
}

export const Guardians = new GuardianRepository();
