// server/db/postgres/schemaLock.ts
//
// One lock for everybody who changes the schema: a starting server (index.ts) and the operator's
// `migrate-postgres` (up, down, rollback). It belongs to the session: whoever changes the schema does so on
// the session that took the lock. PostgreSQL then keeps it for as long as it still works on a statement of a
// server that was killed, and gives it back by itself once that session is gone.

import type { MigrationQueryable } from './versionedMigrations';

export const SCHEMA_LOCK_KEY = 0x6272_6467; // 'brdg'

/** Waits for its turn. `onWait` is called once, only if somebody else has the lock. */
export async function takeSchemaLock(q: MigrationQueryable, onWait?: () => void): Promise<void> {
  const { rows } = await q.query<{ taken: boolean }>('SELECT pg_try_advisory_lock($1) AS taken', [SCHEMA_LOCK_KEY]);
  if (rows[0]?.taken === true) return;
  onWait?.();
  await q.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK_KEY]);
}

export async function releaseSchemaLock(q: MigrationQueryable): Promise<void> {
  await q.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK_KEY]);
}
