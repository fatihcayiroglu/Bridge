// server/db/repositories/WhiteboardRepository.ts — whiteboards a channel keeps (migration 143, D10-11-07).
// Read and written only in SQL. A board's strokes name nobody; who saved it is kept until their account goes. Each change
// keeps the board as it was among its earlier versions (migration 149, D10-20-10), the newest BOARD_VERSIONS_KEPT.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { BOARDS_PER_CHANNEL_MAX, strokeOf, type BoardStroke } from '../../lib/whiteboards';

/** How many earlier versions of a board are kept. */
export const BOARD_VERSIONS_KEPT = 20;

export interface BoardSummary { id: string; channelId: string; title: string; strokeCount: number; version: number; createdBy: string | null; createdAt: number; updatedAt: number }
export interface Board extends BoardSummary { strokes: BoardStroke[] }
export type Saved = { ok: true; value: Board } | { ok: false; why: 'not_found' | 'full' } | { ok: false; why: 'changed'; value: Board };

type Row = Record<string, unknown>;
const summaryOf = (row: Row): BoardSummary => ({
  id: String(row._id), channelId: String(row.channelId), title: String(row.title),
  strokeCount: Number(row.strokeCount ?? (Array.isArray(row.strokes) ? row.strokes.length : 0)),
  version: Number(row.version), createdBy: row.createdBy == null ? null : String(row.createdBy),
  createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
});
const boardOf = (row: Row): Board => ({
  ...summaryOf(row),
  // What the database holds was checked when it was written; a stroke that can no longer be read is left out.
  strokes: Array.isArray(row.strokes) ? row.strokes.flatMap((s: unknown) => { const one = strokeOf(s); return one ? [one] : []; }) : [],
});
/** One at a time for a channel, so that the limit holds when two people save at once. */
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 143))';

class WhiteboardRepository {
  async list(channelId: string): Promise<BoardSummary[]> {
    const { rows } = await pool.query(
      `SELECT _id, "channelId", title, jsonb_array_length(strokes) AS "strokeCount", version, "createdBy", "createdAt", "updatedAt"
       FROM channel_whiteboards WHERE "channelId" = $1 ORDER BY "updatedAt" DESC, _id`, [channelId]);
    return rows.map(summaryOf);
  }

  async find(channelId: string, id: string): Promise<Board | null> {
    const { rows: [row] } = await pool.query('SELECT * FROM channel_whiteboards WHERE _id = $1 AND "channelId" = $2', [id, channelId]);
    return row ? boardOf(row) : null;
  }

  async create(channelId: string, title: string, strokes: BoardStroke[], createdBy: string, now = Date.now()): Promise<Saved> {
    return withTransaction(async (client) => {
      await client.query(LOCK, [channelId]);
      const { rows: [count] } = await client.query('SELECT count(*)::int AS n FROM channel_whiteboards WHERE "channelId" = $1', [channelId]);
      if (Number(count?.n) >= BOARDS_PER_CHANNEL_MAX) return { ok: false, why: 'full' };
      const { rows: [row] } = await client.query(
        `INSERT INTO channel_whiteboards (_id, "channelId", title, strokes, version, "createdBy", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4::jsonb, 1, $5, $6, $6) RETURNING *`, [uuidv4(), channelId, title, JSON.stringify(strokes), createdBy, now]);
      return { ok: true, value: boardOf(row!) };
    });
  }

  /**
   * Made from version `from`: a new title, and new strokes when they are given. When somebody else saved it meanwhile,
   * what is there now comes back instead, so that nothing drawn by another is overwritten unseen.
   */
  async change(channelId: string, id: string, from: number, title: string, strokes: BoardStroke[] | null, now = Date.now()): Promise<Saved> {
    return withTransaction(async (client) => {
      const { rows: [row] } = await client.query('SELECT * FROM channel_whiteboards WHERE _id = $1 AND "channelId" = $2 FOR UPDATE', [id, channelId]);
      if (!row) return { ok: false, why: 'not_found' };
      const before = boardOf(row);
      if (before.version !== from) return { ok: false, why: 'changed', value: before };
      const next = strokes ?? before.strokes;
      if (before.title === title && JSON.stringify(before.strokes) === JSON.stringify(next)) return { ok: true, value: before };
      // As it is in the database, a stroke this server can no longer read included: it is left out only when read.
      await client.query(
        `INSERT INTO whiteboard_versions ("channelId", "boardId", version, title, strokes, "savedAt") VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT ("boardId", version) DO NOTHING`, [channelId, id, before.version, row.title, JSON.stringify(row.strokes ?? []), before.updatedAt]);
      const { rows: [saved] } = await client.query(
        `UPDATE channel_whiteboards SET title = $3, strokes = $4::jsonb, version = version + 1, "updatedAt" = $5
         WHERE _id = $1 AND "channelId" = $2 RETURNING *`, [id, channelId, title, JSON.stringify(next), now]);
      await client.query('DELETE FROM whiteboard_versions WHERE "boardId" = $1 AND version <= $2', [id, before.version - BOARD_VERSIONS_KEPT]);
      return { ok: true, value: boardOf(saved!) };
    });
  }

  /** The earlier versions of a board of this channel, the newest first; null when there is no such board. */
  async versions(channelId: string, id: string): Promise<Array<{ version: number; title: string; strokeCount: number; savedAt: number }> | null> {
    const { rows } = await pool.query(
      `SELECT b._id, v.version, v.title, jsonb_array_length(v.strokes) AS "strokeCount", v."savedAt"
       FROM channel_whiteboards b LEFT JOIN whiteboard_versions v ON v."boardId" = b._id AND v."channelId" = b."channelId"
       WHERE b._id = $1 AND b."channelId" = $2 ORDER BY v.version DESC NULLS LAST LIMIT $3`, [id, channelId, BOARD_VERSIONS_KEPT]);
    if (!rows.length) return null;
    return rows.filter((row: Row) => row.version != null).map((row: Row) => ({
      version: Number(row.version), title: String(row.title), strokeCount: Number(row.strokeCount), savedAt: Number(row.savedAt),
    }));
  }

  /** One earlier version of a board of this channel, as it was; null when there is none. A stroke that can no longer be read is left out. */
  async version(channelId: string, id: string, version: number): Promise<{ version: number; title: string; strokes: BoardStroke[]; savedAt: number } | null> {
    const { rows: [row] } = await pool.query(
      `SELECT v.version, v.title, v.strokes, v."savedAt" FROM whiteboard_versions v JOIN channel_whiteboards b ON b._id = v."boardId"
       WHERE v."boardId" = $1 AND v."channelId" = $2 AND b."channelId" = $2 AND v.version = $3`, [id, channelId, version]);
    if (!row) return null;
    const { strokes } = boardOf({ ...row, _id: id, channelId });
    return { version: Number(row.version), title: String(row.title), strokes, savedAt: Number(row.savedAt) };
  }

  /** Removes a board of this channel and its earlier versions, in one statement. */
  async remove(channelId: string, id: string): Promise<boolean> {
    const { rows } = await pool.query(
      `WITH gone AS (DELETE FROM channel_whiteboards WHERE _id = $1 AND "channelId" = $2 RETURNING _id),
       earlier AS (DELETE FROM whiteboard_versions WHERE "boardId" IN (SELECT _id FROM gone) AND "channelId" = $2)
       SELECT count(*)::int AS n FROM gone`, [id, channelId]);
    return Number(rows[0]?.n ?? 0) > 0;
  }
}

export const Whiteboards = new WhiteboardRepository();
export default Whiteboards;
