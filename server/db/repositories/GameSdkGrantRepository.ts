// P8-06 / X-P8-D — storage for game SDK grants (migration 103). Only token hashes are stored.
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';

export interface GameSdkGrantRow {
  _id: string;
  userId: string;
  gameId: string;
  scopes: string[];
  visibility: 'everyone' | 'friends' | 'hidden';
  tokenVersion: number;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
}

export const MAX_ACTIVE_GRANTS = 10;

const COLUMNS = '_id, "userId", "gameId", scopes, visibility, "tokenVersion", "createdAt", "expiresAt", "lastUsedAt"';

function toRow(r: Record<string, unknown>): GameSdkGrantRow {
  return {
    ...(r as unknown as GameSdkGrantRow),
    createdAt: Number(r.createdAt),
    expiresAt: Number(r.expiresAt),
    lastUsedAt: r.lastUsedAt == null ? null : Number(r.lastUsedAt),
  };
}

export class GameSdkGrantRepository {
  /** Inserts unless the user already holds MAX_ACTIVE_GRANTS unexpired grants (serialized per user). */
  async create(row: GameSdkGrantRow, tokenHash: string): Promise<boolean> {
    return withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`game-sdk:${row.userId}`]);
      await client.query('DELETE FROM game_sdk_grants WHERE "userId" = $1 AND ("expiresAt" <= $2 OR "tokenVersion" < $3)', [row.userId, row.createdAt, row.tokenVersion]);
      const count = await client.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM game_sdk_grants WHERE "userId" = $1 AND "tokenVersion" = $2', [row.userId, row.tokenVersion]);
      if ((count.rows[0]?.n ?? 0) >= MAX_ACTIVE_GRANTS) return false;
      await client.query(
        `INSERT INTO game_sdk_grants (_id, "userId", "gameId", scopes, visibility, "tokenHash", "tokenVersion", "createdAt", "expiresAt")
         VALUES ($1, $2, $3, $4::text[], $5, $6, $7, $8, $9)`,
        [row._id, row.userId, row.gameId, row.scopes, row.visibility, tokenHash, row.tokenVersion, row.createdAt, row.expiresAt],
      );
      return true;
    });
  }

  async listByUser(userId: string, now: number): Promise<GameSdkGrantRow[]> {
    const res = await pool.query(`SELECT ${COLUMNS} FROM game_sdk_grants
      WHERE "userId" = $1 AND "expiresAt" > $2
        AND "tokenVersion" = (SELECT "tokenVersion" FROM users WHERE _id = $1)
      ORDER BY "createdAt" DESC`, [userId, now]);
    return res.rows.map(toRow);
  }

  async isPresenceGrantActive(userId: string, grantId: string, now: number): Promise<boolean> {
    const res = await pool.query(`SELECT 1 FROM game_sdk_grants g JOIN users u ON u._id = g."userId"
      WHERE g._id = $1 AND g."userId" = $2 AND g."expiresAt" > $3 AND g."tokenVersion" = u."tokenVersion"
        AND 'presence:write' = ANY(g.scopes)`, [grantId, userId, now]);
    return res.rows.length > 0;
  }

  /** Publish only while the account generation and grant are protected from revocation. */
  async withActivePresenceGrant<T>(
    authorized: GameSdkGrantRow,
    publish: (grant: GameSdkGrantRow, now: number) => Promise<T>,
  ): Promise<T | null> {
    return withTransaction(async (client) => {
      const { _id, userId, tokenVersion } = authorized;
      // Account erasure locks the user before deleting their grants. Use the
      // same order. FOR SHARE also blocks a tokenVersion-only UPDATE.
      const account = await client.query(
        'SELECT 1 FROM users WHERE _id = $1 AND "tokenVersion" = $2 FOR SHARE',
        [userId, tokenVersion],
      );
      if (account.rows.length === 0) return null;

      const { rows } = await client.query(`SELECT ${COLUMNS} FROM game_sdk_grants
        WHERE _id = $1 AND "userId" = $2 AND "tokenVersion" = $3
          AND 'presence:write' = ANY(scopes) FOR SHARE`, [_id, userId, tokenVersion]);
      const current = rows[0];
      if (!current) return null;
      const grant = toRow(current);
      const now = Date.now();
      if (grant.expiresAt <= now) return null;
      return publish(grant, now);
    });
  }

  async findByTokenHash(tokenHash: string): Promise<GameSdkGrantRow | null> {
    const res = await pool.query(`SELECT ${COLUMNS} FROM game_sdk_grants WHERE "tokenHash" = $1`, [tokenHash]);
    return res.rows[0] ? toRow(res.rows[0]) : null;
  }

  /** Deletes the caller's own grant; returns it (so presence it wrote can be cleared). */
  async revoke(userId: string, grantId: string): Promise<GameSdkGrantRow | null> {
    const res = await pool.query(`DELETE FROM game_sdk_grants WHERE _id = $1 AND "userId" = $2 RETURNING ${COLUMNS}`, [grantId, userId]);
    return res.rows[0] ? toRow(res.rows[0]) : null;
  }

  /** Coarse "last used" (at most once a minute) so every request does not write. */
  async touch(grantId: string, now: number): Promise<void> {
    await pool.query('UPDATE game_sdk_grants SET "lastUsedAt" = $2 WHERE _id = $1 AND ("lastUsedAt" IS NULL OR "lastUsedAt" <= $2::bigint - 60000)', [grantId, now]);
  }
}

export const GameSdkGrants = new GameSdkGrantRepository();
