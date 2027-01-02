// server/db/repositories/DashboardRepository.ts — dashboards of a community (migration 141, D10-20-07).
// Read and written only in SQL. A dashboard names nobody: who made or changed it is not kept. Each change keeps the
// dashboard as it was among its earlier versions (migration 148, D10-20-10), the newest DASHBOARD_VERSIONS_KEPT.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { DASHBOARDS_MAX, tileOf, type Tile } from '../../lib/dashboards';

/** How many earlier versions of a dashboard are kept. */
export const DASHBOARD_VERSIONS_KEPT = 20;

export interface Dashboard { id: string; serverId: string; name: string; tiles: Tile[]; version: number; createdAt: number; updatedAt: number }
export type Saved = { ok: true; value: Dashboard } | { ok: false; why: 'not_found' | 'full' | 'name_taken' } | { ok: false; why: 'changed'; value: Dashboard };

type Row = Record<string, unknown>;
const dashboardOf = (row: Row): Dashboard => ({
  id: String(row._id), serverId: String(row.serverId), name: String(row.name),
  // What the database holds was checked when it was written; a tile it no longer knows is left out, not shown wrong.
  tiles: Array.isArray(row.tiles) ? row.tiles.flatMap((t: unknown) => { const one = tileOf(t); return one ? [one] : []; }) : [],
  version: Number(row.version), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
});
const isTaken = (err: unknown): boolean => (err as { code?: string }).code === '23505';
/** One at a time for a community, so that the limit holds for managers who make one at once. */
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 141))';

class DashboardRepository {
  async list(serverId: string): Promise<Dashboard[]> {
    const { rows } = await pool.query('SELECT * FROM community_dashboards WHERE "serverId" = $1 ORDER BY lower(name), _id', [serverId]);
    return rows.map(dashboardOf);
  }

  async find(serverId: string, id: string): Promise<Dashboard | null> {
    const { rows: [row] } = await pool.query('SELECT * FROM community_dashboards WHERE _id = $1 AND "serverId" = $2', [id, serverId]);
    return row ? dashboardOf(row) : null;
  }

  async create(serverId: string, name: string, tiles: Tile[], now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        await client.query(LOCK, [serverId]);
        const { rows: [count] } = await client.query('SELECT count(*)::int AS n FROM community_dashboards WHERE "serverId" = $1', [serverId]);
        if (Number(count?.n) >= DASHBOARDS_MAX) return { ok: false, why: 'full' };
        const { rows: [row] } = await client.query(
          `INSERT INTO community_dashboards (_id, "serverId", name, tiles, version, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::jsonb, 1, $5, $5) RETURNING *`, [uuidv4(), serverId, name, JSON.stringify(tiles), now]);
        return { ok: true, value: dashboardOf(row!) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  /** Made from `from`; when somebody else changed it meanwhile, what is there now comes back instead. */
  async change(serverId: string, id: string, from: number, name: string, tiles: Tile[], now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        const { rows: [row] } = await client.query('SELECT * FROM community_dashboards WHERE _id = $1 AND "serverId" = $2 FOR UPDATE', [id, serverId]);
        if (!row) return { ok: false, why: 'not_found' };
        const before = dashboardOf(row);
        if (before.version !== from) return { ok: false, why: 'changed', value: before };
        if (before.name === name && JSON.stringify(before.tiles) === JSON.stringify(tiles)) return { ok: true, value: before };
        // As it is in the database, a tile this server no longer knows included: it is left out only when read.
        await client.query(
          `INSERT INTO dashboard_versions ("serverId", "dashboardId", version, name, tiles, "savedAt") VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT ("dashboardId", version) DO NOTHING`, [serverId, id, before.version, row.name, JSON.stringify(row.tiles ?? []), before.updatedAt]);
        const { rows: [next] } = await client.query(
          `UPDATE community_dashboards SET name = $3, tiles = $4::jsonb, version = version + 1, "updatedAt" = $5
           WHERE _id = $1 AND "serverId" = $2 RETURNING *`, [id, serverId, name, JSON.stringify(tiles), now]);
        await client.query('DELETE FROM dashboard_versions WHERE "dashboardId" = $1 AND version <= $2',
          [id, before.version - DASHBOARD_VERSIONS_KEPT]);
        return { ok: true, value: dashboardOf(next!) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  /** The earlier versions of a dashboard of this community, the newest first; null when there is no such dashboard. */
  async versions(serverId: string, id: string): Promise<Array<{ version: number; name: string; tiles: number; savedAt: number }> | null> {
    if (!await this.find(serverId, id)) return null;
    const { rows } = await pool.query(
      'SELECT version, name, tiles, "savedAt" FROM dashboard_versions WHERE "dashboardId" = $1 AND "serverId" = $2 ORDER BY version DESC LIMIT $3',
      [id, serverId, DASHBOARD_VERSIONS_KEPT]);
    return rows.map((row: Row) => ({
      version: Number(row.version), name: String(row.name), tiles: dashboardOf({ ...row, _id: id, serverId }).tiles.length, savedAt: Number(row.savedAt),
    }));
  }

  /** One earlier version, as it was; null when there is none. A tile it no longer knows is left out, as for a dashboard. */
  async version(serverId: string, id: string, version: number): Promise<{ version: number; name: string; tiles: Tile[]; savedAt: number } | null> {
    const { rows: [row] } = await pool.query(
      `SELECT v.version, v.name, v.tiles, v."savedAt" FROM dashboard_versions v JOIN community_dashboards d ON d._id = v."dashboardId"
       WHERE v."dashboardId" = $1 AND v."serverId" = $2 AND d."serverId" = $2 AND v.version = $3`, [id, serverId, version]);
    if (!row) return null;
    const one = dashboardOf({ ...row, _id: id, serverId });
    return { version: one.version, name: one.name, tiles: one.tiles, savedAt: Number(row.savedAt) };
  }

  /** Removes one of this community and its earlier versions, in one statement. */
  async remove(serverId: string, id: string): Promise<boolean> {
    const { rows } = await pool.query(
      `WITH gone AS (DELETE FROM community_dashboards WHERE _id = $1 AND "serverId" = $2 RETURNING _id),
       earlier AS (DELETE FROM dashboard_versions WHERE "dashboardId" IN (SELECT _id FROM gone) AND "serverId" = $2)
       SELECT count(*)::int AS n FROM gone`, [id, serverId]);
    return Number(rows[0]?.n ?? 0) > 0;
  }
}

export const Dashboards = new DashboardRepository();
export default Dashboards;
