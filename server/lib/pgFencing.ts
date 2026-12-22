/**
 * P9-D — durable write-side fencing in PostgreSQL.
 *
 * Problem (documented in lib/fencedLease.ts): a lease held in Redis cannot stop a stale owner. After a
 * failover with asynchronous replication Redis can lose a lease or its token counter, so two nodes
 * may both believe they own a job, and the same token may be handed out twice.
 *
 * The protection therefore has to live where the write lands. `acceptFencedWrite` is called inside the
 * SAME transaction as the protected write. It updates one row per resource, which also takes a row lock,
 * so a stale owner's write is serialised behind the new owner's and then refused:
 *
 *     accepted  iff  token > stored.token                      (a newer lease)
 *               or   token = stored.token and owner = stored.owner   (the same owner writing again)
 *
 * A repeated token from a DIFFERENT owner (what a lost Redis counter produces) is refused: the loser
 * fails closed and must re-acquire. That costs liveness for one tick, never correctness.
 *
 * Limits, stated plainly:
 *   - this protects only writes that call it; a job that writes elsewhere without the check is unfenced;
 *   - it does not make the Redis lease itself safe, it makes a stale owner's DATABASE writes harmless;
 *   - an owner that never writes to PostgreSQL (for example the upload sweep, which deletes objects) gets
 *     no protection from this.
 */

/** The slice of `pg` this needs; both Pool clients and test fakes satisfy it. */
export interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rowCount: number | null }>;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

export const ACCEPT_FENCE_SQL = `
INSERT INTO job_fences (resource, token, owner, "updatedAt")
VALUES ($1, $2, $3, $4)
ON CONFLICT (resource) DO UPDATE
   SET token = EXCLUDED.token, owner = EXCLUDED.owner, "updatedAt" = EXCLUDED."updatedAt"
 WHERE job_fences.token < EXCLUDED.token
    OR (job_fences.token = EXCLUDED.token AND job_fences.owner = EXCLUDED.owner)`;

export class FenceError extends Error {
  constructor(readonly resource: string, readonly token: number, readonly owner: string) {
    super(`stale owner: fence refused ${owner}#${token} on ${resource}`);
    this.name = 'FenceError';
  }
}

/**
 * True when the write may proceed. Must run on the transaction's own client, before the protected write.
 * Throws TypeError on malformed input: a bad token must never be treated as "no fence".
 */
export async function acceptFencedWrite(
  db: Queryable, resource: string, token: number, owner: string, now: number = Date.now(),
): Promise<boolean> {
  if (typeof resource !== 'string' || !NAME.test(resource)) throw new TypeError('Invalid fence resource');
  if (typeof owner !== 'string' || !NAME.test(owner)) throw new TypeError('Invalid fence owner');
  if (!Number.isSafeInteger(token) || token < 1) throw new TypeError('Invalid fence token');
  const result = await db.query(ACCEPT_FENCE_SQL, [resource, token, owner, now]);
  return result.rowCount === 1;
}

/** Same check, but throws FenceError so a surrounding transaction rolls back. */
export async function requireFencedWrite(
  db: Queryable, resource: string, token: number, owner: string, now?: number,
): Promise<void> {
  if (!await acceptFencedWrite(db, resource, token, owner, now)) throw new FenceError(resource, token, owner);
}

/** The highest (token, owner) PostgreSQL has accepted for a resource, or null when none yet. */
export async function readFence(
  db: { query(text: string, values?: readonly unknown[]): Promise<{ rows?: Array<{ token: unknown; owner: unknown }> }> },
  resource: string,
): Promise<{ token: number; owner: string } | null> {
  if (typeof resource !== 'string' || !NAME.test(resource)) throw new TypeError('Invalid fence resource');
  const result = await db.query('SELECT token, owner FROM job_fences WHERE resource = $1', [resource]);
  const row = result.rows?.[0];
  if (!row) return null;
  const token = Number(row.token);
  if (!Number.isSafeInteger(token) || token < 1) throw new Error('Corrupt fence token');
  return { token, owner: String(row.owner) };
}
