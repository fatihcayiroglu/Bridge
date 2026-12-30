// server/db/repositories/DashboardRepository.ts — dashboards of a community (migration 141, D10-20-07).
// Read and written only in SQL. A dashboard names nobody: who made or changed it is not kept.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { DASHBOARDS_MAX, tileOf, type Tile } from '../../lib/dashboards';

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
        const { rows: [next] } = await client.query(
          `UPDATE community_dashboards SET name = $3, tiles = $4::jsonb, version = version + 1, "updatedAt" = $5
           WHERE _id = $1 AND "serverId" = $2 RETURNING *`, [id, serverId, name, JSON.stringify(tiles), now]);
        return { ok: true, value: dashboardOf(next!) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  async remove(serverId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM community_dashboards WHERE _id = $1 AND "serverId" = $2', [id, serverId])).rowCount ?? 0) > 0;
  }
}

export const Dashboards = new DashboardRepository();
export default Dashboards;
