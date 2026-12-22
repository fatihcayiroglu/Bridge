/**
 * P8: SQLite record backend for the encrypted local-first store.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). Nothing
 * constructs this backend yet: the web, Capacitor and Electron clients keep
 * `IndexedDbRecordBackend`. The adapter requires SQLite 3.35 or later with JSON
 * functions and a driver that returns rows for `RETURNING` statements.
 *
 * Why it exists: ADR-0014 moves mobile to React Native, which has no IndexedDB.
 * `EncryptedLocalStore` already takes any `LocalFirstRecordBackend`, so the store
 * logic (encryption, namespaces, mutation guards) is reused unchanged and only
 * this adapter is new.
 *
 * The SQLite library is NOT a dependency of this module. A platform supplies a
 * `SqlDriver` (one method). That keeps this file free of native imports, lets it
 * run in Node for tests, and avoids choosing a React Native SQLite package before
 * the P8 spike does.
 *
 * Properties kept identical to the IndexedDB backend:
 *   - rows hold the ENCRYPTED envelope only; this file never sees plaintext or keys;
 *   - a mutation guard is checked after the asynchronous preparation and
 *     immediately before the statement is issued, with no `await` in between, so
 *     a logout or a newer grant wins over a delayed write.
 * Stricter than the IndexedDB backend, on purpose:
 *   - a stored row that is not a well-formed record is an error, not data;
 *   - an empty prefix is refused: it would list or clear every account's rows.
 */
import { LOCAL_FIRST_ALGORITHM, LOCAL_FIRST_CRYPTO_VERSION } from '../../../js/core/local-first/crypto.ts';
import {
  LOCAL_FIRST_RECORD_VERSION,
  type EncryptedLocalRecord,
  type LocalFirstNamespace,
  type LocalFirstRecordBackend,
  type RecordMutationGuard,
} from '../../../js/core/local-first/store.ts';

export type SqlValue = string | number | null;

/** The whole surface a platform must provide. */
export interface SqlDriver {
  /** Runs one statement with positional parameters and resolves any resulting rows. */
  execute(sql: string, params?: readonly SqlValue[]): Promise<ReadonlyArray<Record<string, unknown>>>;
  close?(): void;
}

export const SQLITE_RECORD_TABLE = 'local_first_records';

const fields = 'id, user_id, namespace, record_id, v, envelope, updated_at';
const generation = 'id = ? AND user_id = ? AND namespace = ? AND record_id = ? AND v = ? AND updated_at = ?'
  + " AND CASE WHEN json_valid(envelope) THEN json_type(envelope, '$.v') IN ('integer', 'real')"
  + " AND json_extract(envelope, '$.v') = ? AND json_extract(envelope, '$.alg') = ?"
  + " AND json_extract(envelope, '$.iv') = ? AND json_extract(envelope, '$.ct') = ? ELSE 0 END";

export const SQL = Object.freeze({
  createTable: `CREATE TABLE IF NOT EXISTS ${SQLITE_RECORD_TABLE} (`
    + 'id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, namespace TEXT NOT NULL, record_id TEXT NOT NULL, '
    + 'v INTEGER NOT NULL, envelope TEXT NOT NULL, updated_at INTEGER NOT NULL)',
  get: `SELECT ${fields} FROM ${SQLITE_RECORD_TABLE} WHERE id = ?`,
  put: `INSERT OR REPLACE INTO ${SQLITE_RECORD_TABLE} (${fields}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  delete: `DELETE FROM ${SQLITE_RECORD_TABLE} WHERE id = ?`,
  insertIfAbsent: `INSERT INTO ${SQLITE_RECORD_TABLE} (${fields}) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`,
  replaceIfCurrent: `UPDATE ${SQLITE_RECORD_TABLE} SET (user_id, namespace, record_id, v, envelope, updated_at) = (?, ?, ?, ?, ?, ?) WHERE ${generation} RETURNING id`,
  deleteIfCurrent: `DELETE FROM ${SQLITE_RECORD_TABLE} WHERE ${generation} RETURNING id`,
  // `id >= ?` lets the primary-key index skip to the prefix; `instr(id, ?) = 1` is the exact
  // "starts with" test (no LIKE wildcards to escape). Both parameters are the prefix.
  listByPrefix: `SELECT id, user_id, namespace, record_id, v, envelope, updated_at FROM ${SQLITE_RECORD_TABLE} WHERE id >= ? AND instr(id, ?) = 1 ORDER BY id`,
  clearPrefix: `DELETE FROM ${SQLITE_RECORD_TABLE} WHERE id >= ? AND instr(id, ?) = 1`,
});

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function assertRecord(record: EncryptedLocalRecord): void {
  const envelope = record?.envelope;
  if (
    !nonEmpty(record?.id) || !nonEmpty(record.userId) || !nonEmpty(record.namespace) || !nonEmpty(record.recordId)
    || record.v !== LOCAL_FIRST_RECORD_VERSION
    || !Number.isFinite(record.updatedAt) || record.updatedAt < 0
    || typeof envelope !== 'object' || envelope === null
    || envelope.v !== LOCAL_FIRST_CRYPTO_VERSION || envelope.alg !== LOCAL_FIRST_ALGORITHM
    || !nonEmpty(envelope.iv) || !nonEmpty(envelope.ct)
  ) throw new Error('Local record is invalid');
}

function recordFromRow(row: Record<string, unknown>): EncryptedLocalRecord {
  let envelope: unknown;
  try {
    envelope = typeof row.envelope === 'string' ? JSON.parse(row.envelope) : undefined;
  } catch {
    envelope = undefined;
  }
  const record = {
    id: row.id,
    userId: row.user_id,
    namespace: row.namespace as LocalFirstNamespace,
    recordId: row.record_id,
    v: row.v,
    envelope,
    updatedAt: row.updated_at,
  } as EncryptedLocalRecord;
  try {
    assertRecord(record);
  } catch {
    // Never return a malformed row as if it were a record, and never echo its content.
    throw new Error('Stored local record is corrupt');
  }
  const { v, alg, iv, ct } = record.envelope;
  return { ...record, envelope: { v, alg, iv, ct } };
}

function assertPrefix(prefix: string): void {
  if (!nonEmpty(prefix)) throw new Error('A record prefix is required');
}

function recordParams(record: EncryptedLocalRecord): SqlValue[] {
  assertRecord(record);
  const { v, alg, iv, ct } = record.envelope;
  return [
    record.id, record.userId, record.namespace, record.recordId, record.v,
    JSON.stringify({ v, alg, iv, ct }), record.updatedAt,
  ];
}

function generationParams(record: EncryptedLocalRecord): SqlValue[] {
  assertRecord(record);
  const { v, alg, iv, ct } = record.envelope;
  return [record.id, record.userId, record.namespace, record.recordId, record.v, record.updatedAt, v, alg, iv, ct];
}

export class SqliteRecordBackend implements LocalFirstRecordBackend {
  readonly kind = 'sqlite';
  readonly durable = true;
  private ready: Promise<void> | null = null;

  constructor(private readonly driver: SqlDriver) {
    if (!driver || typeof driver.execute !== 'function') throw new TypeError('A SQL driver is required');
  }

  /** Creates the table once. A failed attempt is not cached, so a later call can retry. */
  private prepare(): Promise<void> {
    this.ready ??= this.driver.execute(SQL.createTable).then(
      () => undefined,
      (error: unknown) => { this.ready = null; throw error; },
    );
    return this.ready;
  }

  async get(id: string): Promise<EncryptedLocalRecord | null> {
    await this.prepare();
    const rows = await this.driver.execute(SQL.get, [id]);
    const row = rows[0];
    return row ? recordFromRow(row) : null;
  }

  async put(record: EncryptedLocalRecord, isCurrent?: RecordMutationGuard): Promise<void> {
    const params = recordParams(record);
    await this.prepare();
    // Guard after the asynchronous preparation, immediately before the write is issued.
    if (isCurrent && !isCurrent()) return;
    await this.driver.execute(SQL.put, params);
  }

  async delete(id: string, isCurrent?: RecordMutationGuard): Promise<void> {
    await this.prepare();
    if (isCurrent && !isCurrent()) return;
    await this.driver.execute(SQL.delete, [id]);
  }

  async compareAndSwap(
    id: string, expected: EncryptedLocalRecord | null, replacement: EncryptedLocalRecord | null,
    isCurrent: RecordMutationGuard,
  ): Promise<boolean> {
    if ((expected && expected.id !== id) || (replacement && replacement.id !== id)) {
      throw new Error('Record ID does not match the requested exchange');
    }
    const previous = expected ? generationParams(expected) : null;
    const next = replacement ? recordParams(replacement) : null;
    await this.prepare();
    if (!isCurrent()) return false;
    // The generation comparison and mutation run in one statement, including
    // when another connection changes the row between the store's read and CAS.
    if (!previous) {
      if (!next) return (await this.driver.execute(SQL.get, [id])).length === 0;
      return (await this.driver.execute(SQL.insertIfAbsent, next)).length === 1;
    }
    if (!next) return (await this.driver.execute(SQL.deleteIfCurrent, previous)).length === 1;
    return (await this.driver.execute(SQL.replaceIfCurrent, [...next.slice(1), ...previous])).length === 1;
  }

  async listByPrefix(prefix: string): Promise<EncryptedLocalRecord[]> {
    assertPrefix(prefix);
    await this.prepare();
    const rows = await this.driver.execute(SQL.listByPrefix, [prefix, prefix]);
    return rows.map(recordFromRow);
  }

  async clearPrefix(prefix: string): Promise<void> {
    assertPrefix(prefix);
    await this.prepare();
    await this.driver.execute(SQL.clearPrefix, [prefix, prefix]);
  }

  close(): void {
    this.driver.close?.();
  }
}
