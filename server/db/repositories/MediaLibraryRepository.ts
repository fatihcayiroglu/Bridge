// server/db/repositories/MediaLibraryRepository.ts — playlists, albums and play history of a person (migration 136).
// Raw parameterized SQL only; every row is the person's own and goes with them.
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import db from '../loader';
import { postgresPoolOrTestFallback } from './postgresInvariant';
import { COLLECTIONS_MAX, HISTORY_MAX, type CollectionKind, type MediaItem } from '../../lib/mediaLibrary';

export interface MediaCollection {
  id: string; userId: string; kind: CollectionKind; name: string; items: MediaItem[]; channelId: string | null;
  revision: number; createdAt: number; updatedAt: number;
}
export interface HistoryLine { source: string; ref: string; title: string | null; at: number }

const toCollection = (r: Record<string, unknown>): MediaCollection => ({
  id: String(r._id), userId: String(r.userId), kind: r.kind as CollectionKind, name: String(r.name),
  items: (Array.isArray(r.items) ? r.items : []) as MediaItem[], channelId: r.channelId ? String(r.channelId) : null,
  revision: Number(r.revision), createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
});

export type Changed = { ok: true; value: MediaCollection } | { ok: false; why: 'missing' | 'changed' | 'full'; current?: MediaCollection };

export const MediaLibrary = {
  async list(userId: string): Promise<MediaCollection[]> {
    const { rows } = await pool.query('SELECT * FROM media_collections WHERE "userId" = $1 ORDER BY "updatedAt" DESC', [userId]);
    return rows.map(toCollection);
  },
  async get(userId: string, id: string): Promise<MediaCollection | null> {
    const { rows } = await pool.query('SELECT * FROM media_collections WHERE _id = $1 AND "userId" = $2', [id, userId]);
    return rows[0] ? toCollection(rows[0]) : null;
  },
  async create(userId: string, kind: CollectionKind, name: string, items: MediaItem[]): Promise<Changed> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM users WHERE _id = $1 FOR UPDATE', [userId]);
      const { rows: [count] } = await client.query('SELECT COUNT(*)::int AS n FROM media_collections WHERE "userId" = $1', [userId]);
      if (Number(count?.n) >= COLLECTIONS_MAX) { await client.query('ROLLBACK'); return { ok: false, why: 'full' }; }
      const now = Date.now();
      const { rows } = await client.query(
        `INSERT INTO media_collections (_id, "userId", kind, name, items, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6) RETURNING *`,
        [uuidv4(), userId, kind, name, JSON.stringify(items), now]);
      await client.query('COMMIT');
      return { ok: true, value: toCollection(rows[0]!) };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  },
  /** Changed only from the revision it was read at, so that another device's change is not lost. */
  async change(userId: string, id: string, from: number, name: string, items: MediaItem[]): Promise<Changed> {
    const { rows } = await pool.query(
      `UPDATE media_collections SET name = $4, items = $5::jsonb, revision = revision + 1, "updatedAt" = $6
        WHERE _id = $1 AND "userId" = $2 AND revision = $3 RETURNING *`,
      [id, userId, from, name, JSON.stringify(items), Date.now()]);
    if (rows[0]) return { ok: true, value: toCollection(rows[0]) };
    const current = await this.get(userId, id);
    return current ? { ok: false, why: 'changed', current } : { ok: false, why: 'missing' };
  },
  async remove(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await pool.query('DELETE FROM media_collections WHERE _id = $1 AND "userId" = $2', [id, userId]);
    return Boolean(rowCount);
  },
  /** A playlist of the person put in a channel (or taken out with null). Only playlists are shared. */
  async share(userId: string, id: string, channelId: string | null): Promise<MediaCollection | null> {
    const { rows } = await pool.query(
      `UPDATE media_collections SET "channelId" = $3, "updatedAt" = $4 WHERE _id = $1 AND "userId" = $2 AND kind = 'playlist' RETURNING *`,
      [id, userId, channelId, Date.now()]);
    return rows[0] ? toCollection(rows[0]) : null;
  },
  /** A moderator takes a playlist out of their channel; the playlist stays its owner's. */
  async unshareFrom(channelId: string, id: string): Promise<boolean> {
    const { rowCount } = await pool.query('UPDATE media_collections SET "channelId" = NULL WHERE _id = $1 AND "channelId" = $2', [id, channelId]);
    return Boolean(rowCount);
  },
  /** Playlists shared to a channel by people still in its community; the caller has already been found to read it. */
  async sharedTo(channelId: string, serverId: string): Promise<Array<MediaCollection & { ownerName: string }>> {
    const { rows } = await pool.query(
      `SELECT c.*, COALESCE(NULLIF(u."displayName", ''), u.username) AS "ownerName" FROM media_collections c
         JOIN users u ON u._id = c."userId"
         JOIN members m ON m."userId" = c."userId" AND m."serverId" = $2
        WHERE c."channelId" = $1 AND c.kind = 'playlist' ORDER BY c."updatedAt" DESC LIMIT 50`, [channelId, serverId]);
    return rows.map((r) => ({ ...toCollection(r), ownerName: String(r.ownerName ?? '') }));
  },
  async historyOn(userId: string): Promise<boolean> {
    const { rows } = await pool.query('SELECT history FROM media_settings WHERE "userId" = $1', [userId]);
    return Boolean(rows[0]?.history);
  },
  async setHistory(userId: string, on: boolean): Promise<void> {
    await pool.query(`INSERT INTO media_settings ("userId", history) VALUES ($1, $2) ON CONFLICT ("userId") DO UPDATE SET history = EXCLUDED.history`, [userId, on]);
    if (!on) await pool.query('DELETE FROM media_history WHERE "userId" = $1', [userId]);
  },
  async history(userId: string, limit = 100): Promise<HistoryLine[]> {
    const { rows } = await pool.query('SELECT source, ref, title, at FROM media_history WHERE "userId" = $1 ORDER BY at DESC, id DESC LIMIT $2', [userId, limit]);
    return rows.map((r) => ({ source: String(r.source), ref: String(r.ref), title: r.title === null ? null : String(r.title), at: Number(r.at) }));
  },
  /** One line for each of these people who keep a history; the oldest go past HISTORY_MAX. */
  async record(userIds: string[], source: string, ref: string, title: string | null, at = Date.now()): Promise<number> {
    if (!userIds.length) return 0;
    // Called from the realtime handlers, which also run without a database in unit tests.
    const real = postgresPoolOrTestFallback((db as unknown as { _pool?: typeof pool })._pool, 'MediaLibrary.record');
    if (!real) return 0;
    const { rows } = await real.query(
      `INSERT INTO media_history ("userId", source, ref, title, at)
         SELECT s."userId", $2, $3, $4, $5 FROM media_settings s WHERE s."userId" = ANY($1::text[]) AND s.history
       RETURNING "userId"`, [userIds, source, ref, title, at]);
    const kept = rows.map((r) => String(r.userId));
    if (kept.length) {
      await real.query(
        `DELETE FROM media_history h USING (
           SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY "userId" ORDER BY at DESC, id DESC) AS n FROM media_history WHERE "userId" = ANY($1::text[])) x WHERE x.n > $2
         ) old WHERE h.id = old.id`, [kept, HISTORY_MAX]);
    }
    return kept.length;
  },
  async clearHistory(userId: string): Promise<void> {
    await pool.query('DELETE FROM media_history WHERE "userId" = $1', [userId]);
  },
};
