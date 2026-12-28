// server/db/repositories/HandoffRepository.ts — offers between the sessions of one account (migration 133, lib/handoff.ts).
// SQL only: an offer is read and removed in one statement, so that it can be accepted once, on any node.
import db from '../loader';
import { HANDOFF_TTL_MS, PENDING_MAX, type HandoffKind, type HandoffPayload } from '../../lib/handoff';

type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> };
const pool = (): Pool => (db as unknown as { _pool: Pool })._pool;

export interface Handoff {
  id: string;
  userId: string;
  fromSession: string;
  fromClient: string | null;
  toSession: string;
  kind: HandoffKind;
  payload: HandoffPayload;
  createdAt: number;
  expiresAt: number;
}

const row = (r: Record<string, unknown>): Handoff => ({
  id: String(r._id), userId: String(r.userId), fromSession: String(r.fromSession), fromClient: (r.fromClient as string | null) ?? null,
  toSession: String(r.toSession), kind: r.kind as HandoffKind, payload: r.payload as HandoffPayload,
  createdAt: Number(r.createdAt), expiresAt: Number(r.expiresAt),
});

export const Handoffs = {
  /** Null when too many offers of this account wait already. Offers past their minute are removed first. */
  async create(h: Omit<Handoff, 'createdAt' | 'expiresAt'>, now = Date.now()): Promise<Handoff | null> {
    await pool().query('DELETE FROM handoffs WHERE "expiresAt" <= $1', [now]);
    const { rows } = await pool().query(
      `INSERT INTO handoffs (_id, "userId", "fromSession", "fromClient", "toSession", kind, payload, "createdAt", "expiresAt")
       SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9
        WHERE (SELECT count(*) FROM handoffs WHERE "userId" = $2 AND "expiresAt" > $8) < $10
       RETURNING *`,
      [h.id, h.userId, h.fromSession, h.fromClient, h.toSession, h.kind, JSON.stringify(h.payload), now, now + HANDOFF_TTL_MS, PENDING_MAX],
    );
    return rows[0] ? row(rows[0]) : null;
  },

  /** The offer, removed as it is read; only by the session it was for, and only within its minute. */
  async take(userId: string, id: string, toSession: string, now = Date.now()): Promise<Handoff | null> {
    const { rows } = await pool().query(
      'DELETE FROM handoffs WHERE _id = $1 AND "userId" = $2 AND "toSession" = $3 AND "expiresAt" > $4 RETURNING *',
      [id, userId, toSession, now],
    );
    return rows[0] ? row(rows[0]) : null;
  },

  /** Either side may take an offer back. */
  async drop(userId: string, id: string, session: string): Promise<Handoff | null> {
    const { rows } = await pool().query(
      'DELETE FROM handoffs WHERE _id = $1 AND "userId" = $2 AND ("toSession" = $3 OR "fromSession" = $3) RETURNING *',
      [id, userId, session],
    );
    return rows[0] ? row(rows[0]) : null;
  },

  /** What waits for this session, without what it carries. */
  async waiting(userId: string, toSession: string, now = Date.now()): Promise<Handoff[]> {
    const { rows } = await pool().query(
      'SELECT * FROM handoffs WHERE "userId" = $1 AND "toSession" = $2 AND "expiresAt" > $3 ORDER BY "createdAt"',
      [userId, toSession, now],
    );
    return rows.map(row);
  },
};
