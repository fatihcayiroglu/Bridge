/**
 * P8: production `SqlDriver` for `SqliteRecordBackend` on Node (Electron main
 * process, dev tooling, the Rust interop harness's TypeScript side).
 *
 * The backend module itself stays free of native imports; this is the one
 * place that binds it to `node:sqlite` and encodes the driver requirements
 * the backend cannot enforce itself:
 *
 * - **Busy timeout.** `node:sqlite` defaults to `timeout: 0`: while another
 *   connection or process holds the SQLite write lock (a Rust IMMEDIATE
 *   compare-and-swap, or a second Node connection), a conditional UPDATE
 *   throws SQLITE_BUSY instead of waiting. The store's cross-process CAS
 *   arbitration depends on writers waiting for each other, so the driver
 *   must open with a busy wait. 5 s matches `rust/bridge-core`'s
 *   `SqliteRecordBackend::BUSY_TIMEOUT` and `rust/interop/sqlite-cas-interop.mjs`.
 * - Rows for `RETURNING` statements come back from `StatementSync.all()`,
 *   which the backend's compare-and-swap relies on.
 */
import { DatabaseSync } from 'node:sqlite';
import type { SqlDriver, SqlValue } from './sqlite-record-backend.ts';

/** How long a statement waits for another connection's write lock. */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface NodeSqliteDriver {
  readonly driver: SqlDriver;
  readonly db: DatabaseSync;
  close(): void;
}

/** Opens (or creates) `path` with the busy wait and wraps it as a `SqlDriver`. */
export function nodeSqliteDriver(path: string): NodeSqliteDriver {
  const db = new DatabaseSync(path, { timeout: SQLITE_BUSY_TIMEOUT_MS });
  return {
    driver: {
      async execute(sql: string, params: readonly SqlValue[] = []): Promise<ReadonlyArray<Record<string, unknown>>> {
        return db.prepare(sql).all(...params);
      },
    },
    db,
    close(): void {
      db.close();
    },
  };
}
