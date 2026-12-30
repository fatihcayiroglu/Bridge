// server/db/repositories/TrustedSessionRepository.ts — the sessions an account's owner marked as their own device
// (migration 145, D10-04-12). In PostgreSQL, read and written only in SQL. A mark is a record for the owner: it
// changes no rule of signing in, and it goes with its session.
//
// Unit suites run on the in-memory adapter (NODE_ENV=test only, postgresInvariant.ts); anywhere else a missing pool
// is an error, never a quiet fallback.

import db from '../loader';
import { postgresPoolOrTestFallback } from './postgresInvariant';

export interface TrustMark { family: string; name: string | null; trustedAt: number }
type Row = Record<string, unknown>;
interface Store {
  find(q: Row): PromiseLike<Row[]>;
  findOne(q: Row): Promise<Row | null>;
  insert(doc: Row): Promise<Row>;
  update(q: Row, upd: Row): Promise<unknown>;
  remove(q: Row): Promise<unknown>;
}

const markOf = (row: Row): TrustMark => ({ family: String(row.family), name: row.name == null ? null : String(row.name), trustedAt: Number(row.trustedAt) });

function sql(operation: string): import('pg').Pool | null {
  const raw = (db as unknown as { _pool?: import('pg').Pool })._pool;
  return postgresPoolOrTestFallback(raw?.query ? raw : null, `TrustedSessionRepository ${operation}`);
}
function store(): Store {
  const found = (db as unknown as { trustedSessions?: Store }).trustedSessions;
  if (!found) throw new Error('trusted_sessions is not available on the test adapter');
  return found;
}

class TrustedSessionRepository {
  async list(userId: string): Promise<TrustMark[]> {
    const pool = sql('list');
    if (!pool) return (await store().find({ userId })).map(markOf).sort((a, b) => b.trustedAt - a.trustedAt);
    const { rows } = await pool.query(
      'SELECT family, name, "trustedAt" FROM trusted_sessions WHERE "userId" = $1 ORDER BY "trustedAt" DESC', [userId]);
    return rows.map(markOf);
  }

  /** Marks (or renames) one session; the time stays that of the first mark. */
  async trust(userId: string, family: string, name: string | null, now = Date.now()): Promise<TrustMark> {
    const pool = sql('trust');
    if (!pool) {
      const had = await store().findOne({ userId, family });
      if (had) { await store().update({ userId, family }, { $set: { name } }); return markOf({ ...had, name }); }
      return markOf(await store().insert({ userId, family, name, trustedAt: now }));
    }
    const { rows: [row] } = await pool.query(
      `INSERT INTO trusted_sessions ("userId", family, name, "trustedAt") VALUES ($1, $2, $3, $4)
       ON CONFLICT ("userId", family) DO UPDATE SET name = EXCLUDED.name
       RETURNING family, name, "trustedAt"`, [userId, family, name, now]);
    return markOf(row);
  }

  /** True when there was a mark. */
  async forget(userId: string, family: string): Promise<boolean> {
    const pool = sql('forget');
    if (!pool) {
      const had = await store().findOne({ userId, family });
      if (had) await store().remove({ userId, family });
      return !!had;
    }
    const { rowCount } = await pool.query('DELETE FROM trusted_sessions WHERE "userId" = $1 AND family = $2', [userId, family]);
    return (rowCount ?? 0) > 0;
  }

  /** Marks of sessions that are no longer open: they mean nothing and are not kept. */
  async forgetAllBut(userId: string, open: readonly string[]): Promise<number> {
    const pool = sql('forgetAllBut');
    if (!pool) {
      const gone = (await store().find({ userId })).filter((row) => !open.includes(String(row.family)));
      for (const row of gone) await store().remove({ userId, family: row.family });
      return gone.length;
    }
    const { rowCount } = await pool.query(
      'DELETE FROM trusted_sessions WHERE "userId" = $1 AND NOT (family = ANY($2::text[]))', [userId, [...open]]);
    return rowCount ?? 0;
  }
}

export const TrustedSessions = new TrustedSessionRepository();
export default TrustedSessions;
