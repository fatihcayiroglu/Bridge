// P8: SQLite record backend for the local-first store. The CAS and lock tests
// use real SQLite. The driver double covers validation and statement contracts.
import { describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { LOCAL_FIRST_ALGORITHM, LOCAL_FIRST_CRYPTO_VERSION } from '../js/core/local-first/crypto.ts';
import { LOCAL_FIRST_RECORD_VERSION, type EncryptedLocalRecord } from '../js/core/local-first/store.ts';
import { SQLITE_BUSY_TIMEOUT_MS, nodeSqliteDriver } from '../staging/bridge-core/offline/node-sqlite-driver.ts';
import { SQL, SqliteRecordBackend, type SqlDriver, type SqlValue } from '../staging/bridge-core/offline/sqlite-record-backend.ts';

type Row = Record<string, unknown>;

function fakeDriver() {
  const rows = new Map<string, Row>();
  const statements: string[] = [];
  let created = false;
  const startsWith = (id: string, prefix: SqlValue) => typeof prefix === 'string' && id.startsWith(prefix);
  const driver: SqlDriver = {
    execute: vi.fn(async (sql: string, params: readonly SqlValue[] = []) => {
      statements.push(sql);
      if (sql === SQL.createTable) { created = true; return []; }
      if (!created) throw new Error('no such table');
      if (sql === SQL.get) { const row = rows.get(String(params[0])); return row ? [{ ...row }] : []; }
      if (sql === SQL.put) {
        const [id, user_id, namespace, record_id, v, envelope, updated_at] = params;
        rows.set(String(id), { id, user_id, namespace, record_id, v, envelope, updated_at });
        return [];
      }
      if (sql === SQL.delete) { rows.delete(String(params[0])); return []; }
      if (sql === SQL.listByPrefix) {
        return [...rows.values()].filter((row) => startsWith(String(row.id), params[1] ?? null))
          .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)).map((row) => ({ ...row }));
      }
      if (sql === SQL.clearPrefix) {
        for (const id of [...rows.keys()]) if (startsWith(id, params[1] ?? null)) rows.delete(id);
        return [];
      }
      throw new Error(`unexpected statement: ${sql}`);
    }),
    close: vi.fn(),
  };
  return { driver, rows, statements };
}

function record(id: string, overrides: Partial<EncryptedLocalRecord> = {}): EncryptedLocalRecord {
  return {
    id, userId: 'u1', namespace: 'draft', recordId: id, v: LOCAL_FIRST_RECORD_VERSION,
    envelope: { v: LOCAL_FIRST_CRYPTO_VERSION, alg: LOCAL_FIRST_ALGORITHM, iv: 'aXY=', ct: 'Y3Q=' },
    updatedAt: 1_000, ...overrides,
  } as EncryptedLocalRecord;
}

function holdWriteLock(path: string, releaseDelayMs: number) {
  const releaseSignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(`
    const { DatabaseSync } = require('node:sqlite');
    const { parentPort, workerData } = require('node:worker_threads');
    const db = new DatabaseSync(workerData.path);
    const signal = new Int32Array(workerData.releaseSignal);
    try {
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      if (Atomics.wait(signal, 0, 0, 8_000) === 'timed-out') {
        throw new Error('SQLite lock release was never requested');
      }
      Atomics.wait(signal, 0, 1, workerData.releaseDelayMs);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  `, { eval: true, workerData: { path, releaseDelayMs, releaseSignal: releaseSignal.buffer } });
  const ready = once(worker, 'message');
  const exited = once(worker, 'exit');
  // Keep errors observable if the worker fails before the test can await exit.
  void exited.catch(() => {});
  return {
    worker, ready, exited,
    release() {
      Atomics.store(releaseSignal, 0, 1);
      Atomics.notify(releaseSignal, 0);
    },
  };
}

describe('SqliteRecordBackend', () => {
  it('atomically exchanges encrypted records across connections and accepts older envelope formatting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-sqlite-cas-'));
    const path = join(root, 'records.sqlite');
    // Both connections through the production Node driver (busy wait included).
    const first = nodeSqliteDriver(path);
    const second = nodeSqliteDriver(path);
    const a = new SqliteRecordBackend(first.driver);
    const b = new SqliteRecordBackend(second.driver);
    const current = () => true;
    const original = record('a');
    const updated = record('a', { updatedAt: 2_000 });
    try {
      expect(await a.compareAndSwap('a', null, null, current)).toBe(true);
      await a.put(original);
      first.db.prepare('UPDATE local_first_records SET envelope = ? WHERE id = ?')
        .run(JSON.stringify({ ...original.envelope, extra: 'legacy' }, null, 2), 'a');
      const before = await b.get('a');
      expect(before).toEqual(original);
      expect(await a.compareAndSwap('a', before, updated, current)).toBe(true);
      expect(await b.compareAndSwap('a', before, null, current)).toBe(false);
      expect(await b.compareAndSwap('a', updated, null, () => false)).toBe(false);
      await expect(a.get('a')).resolves.toEqual(updated);
      expect(await b.compareAndSwap('a', updated, null, current)).toBe(true);
      expect(await a.compareAndSwap('a', null, original, current)).toBe(true);
      expect(await b.compareAndSwap('a', null, updated, current)).toBe(false);
      await expect(a.get('a')).resolves.toEqual(original);
    } finally {
      first.close();
      second.close();
      rmSync(root, { recursive: true });
    }
  });

  it.each([
    { label: 'waits for an independent SQLite writer to release the lock', waitForLock: true },
    { label: 'returns SQLITE_BUSY and preserves the record when the timeout is zero', waitForLock: false },
  ])('$label', async ({ waitForLock }) => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-sqlite-busy-'));
    const path = join(root, 'records.sqlite');
    const backend = nodeSqliteDriver(path);
    const store = new SqliteRecordBackend(backend.driver);
    const original = record('held');
    const updated = record('held', { updatedAt: 2_000, envelope: { ...original.envelope, ct: 'dXBkYXRlZA==' } });
    try {
      if (!waitForLock) backend.db.exec('PRAGMA busy_timeout = 0');
      expect(backend.db.prepare('PRAGMA busy_timeout').get()).toMatchObject({
        timeout: waitForLock ? SQLITE_BUSY_TIMEOUT_MS : 0,
      });
      await store.put(original);
      const before = await store.get('held');
      expect(before).toEqual(original);

      const releaseDelayMs = waitForLock ? 300 : 0;
      const holder = holdWriteLock(path, releaseDelayMs);
      try {
        await expect(holder.ready).resolves.toEqual(['locked']);
        let startedAt = 0;
        const exchange = store.compareAndSwap('held', before, updated, () => {
          startedAt = performance.now();
          // This guard runs immediately before the driver's synchronous write.
          if (waitForLock) holder.release();
          return true;
        });
        if (waitForLock) {
          await expect(exchange).resolves.toBe(true);
          expect(performance.now() - startedAt).toBeGreaterThanOrEqual(releaseDelayMs - 25);
        } else {
          // SQLITE_BUSY is SQLite's numeric result code 5.
          await expect(exchange).rejects.toMatchObject({ errcode: 5 });
          holder.release();
        }
        await expect(holder.exited).resolves.toEqual([0]);
        await expect(store.get('held')).resolves.toEqual(waitForLock ? updated : original);
      } finally {
        await holder.worker.terminate();
      }
    } finally {
      backend.close();
      rmSync(root, { recursive: true });
    }
  }, 12_000);

  it('identifies itself as a durable sqlite backend and requires a driver', () => {
    const backend = new SqliteRecordBackend(fakeDriver().driver);
    expect(backend.kind).toBe('sqlite');
    expect(backend.durable).toBe(true);
    expect(() => new SqliteRecordBackend(undefined as unknown as SqlDriver)).toThrow('A SQL driver is required');
  });

  it('creates the table once, before the first statement', async () => {
    const { driver, statements } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    await Promise.all([backend.get('a'), backend.get('b')]);
    await backend.put(record('a'));
    expect(statements.filter((sql) => sql === SQL.createTable)).toHaveLength(1);
    expect(statements[0]).toBe(SQL.createTable);
  });

  it('retries table creation after a failed attempt', async () => {
    const { driver } = fakeDriver();
    const execute = driver.execute as ReturnType<typeof vi.fn>;
    execute.mockRejectedValueOnce(new Error('disk I/O error'));
    const backend = new SqliteRecordBackend(driver);
    await expect(backend.get('a')).rejects.toThrow('disk I/O error');
    await expect(backend.get('a')).resolves.toBeNull();
  });

  it('round-trips a record and stores only the encrypted envelope', async () => {
    const { driver, rows } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    const original = record('u1:draft:c1');
    await backend.put(original);
    expect(await backend.get('u1:draft:c1')).toEqual(original);
    expect(await backend.get('missing')).toBeNull();
    const stored = rows.get('u1:draft:c1');
    expect(Object.keys(stored ?? {}).sort()).toEqual(['envelope', 'id', 'namespace', 'record_id', 'updated_at', 'user_id', 'v']);
    expect(JSON.parse(String(stored?.envelope))).toEqual(original.envelope);
  });

  it('put replaces an existing record; extra envelope fields are not persisted', async () => {
    const { driver, rows } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    await backend.put(record('a'));
    const updated = record('a', { updatedAt: 2_000 });
    (updated.envelope as unknown as Record<string, unknown>).plaintext = 'must not be stored';
    await backend.put(updated);
    expect(rows.size).toBe(1);
    expect((await backend.get('a'))?.updatedAt).toBe(2_000);
    expect(String(rows.get('a')?.envelope)).not.toContain('must not be stored');
  });

  it('lists and clears by prefix without touching another account', async () => {
    const { driver } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    for (const id of ['u1:draft:b', 'u1:draft:a', 'u1:outbox:x', 'u10:draft:z', 'u2:draft:a']) await backend.put(record(id));
    expect((await backend.listByPrefix('u1:draft:')).map((item) => item.id)).toEqual(['u1:draft:a', 'u1:draft:b']);
    expect((await backend.listByPrefix('u1:')).map((item) => item.id)).toEqual(['u1:draft:a', 'u1:draft:b', 'u1:outbox:x']);
    await backend.clearPrefix('u1:');
    expect(await backend.listByPrefix('u1:')).toEqual([]);
    expect((await backend.listByPrefix('u10:')).map((item) => item.id)).toEqual(['u10:draft:z']);
    expect((await backend.listByPrefix('u2:')).map((item) => item.id)).toEqual(['u2:draft:a']);
  });

  it('passes the prefix as a parameter, never spliced into the SQL', async () => {
    const { driver } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    const hostile = "x' OR '1'='1";
    await backend.listByPrefix(hostile);
    await backend.clearPrefix(hostile);
    const calls = (driver.execute as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.filter(([sql]) => String(sql).includes(hostile))).toEqual([]);
    expect(calls.filter(([, params]) => Array.isArray(params) && params.includes(hostile))).toHaveLength(2);
  });

  it('refuses an empty prefix: it would cover every account', async () => {
    const backend = new SqliteRecordBackend(fakeDriver().driver);
    await expect(backend.listByPrefix('')).rejects.toThrow('A record prefix is required');
    await expect(backend.clearPrefix('')).rejects.toThrow('A record prefix is required');
  });

  it('a stale mutation guard skips the write and the delete; the guard is read after preparation', async () => {
    const { driver, rows, statements } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    await backend.put(record('a'));
    const order: string[] = [];
    const stale = vi.fn(() => { order.push(`guard-after-${statements.length}`); return false; });
    await backend.put(record('b'), stale);
    await backend.delete('a', stale);
    expect(rows.has('b')).toBe(false);
    expect(rows.has('a')).toBe(true);
    expect(stale).toHaveBeenCalledTimes(2);
    expect(statements.filter((sql) => sql === SQL.put)).toHaveLength(1);
    expect(statements).not.toContain(SQL.delete);

    const current = vi.fn(() => true);
    await backend.put(record('b'), current);
    await backend.delete('a', current);
    expect(rows.has('b')).toBe(true);
    expect(rows.has('a')).toBe(false);
  });

  it('a fresh backend checks the guard only after the table exists', async () => {
    const { driver, statements } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    let statementsAtGuard = -1;
    await backend.put(record('a'), () => { statementsAtGuard = statements.length; return true; });
    expect(statementsAtGuard).toBe(1); // only CREATE TABLE had been issued
  });

  it.each([
    ['empty id', { id: '' }],
    ['missing user', { userId: '' }],
    ['wrong record version', { v: 2 }],
    ['negative time', { updatedAt: -1 }],
    ['non-finite time', { updatedAt: Number.NaN }],
    ['missing envelope', { envelope: null }],
    ['wrong algorithm', { envelope: { v: LOCAL_FIRST_CRYPTO_VERSION, alg: 'AES-CBC', iv: 'a', ct: 'b' } }],
    ['empty ciphertext', { envelope: { v: LOCAL_FIRST_CRYPTO_VERSION, alg: LOCAL_FIRST_ALGORITHM, iv: 'a', ct: '' } }],
  ])('rejects an invalid record before any write (%s)', async (_label, overrides) => {
    const { driver, statements } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    await expect(backend.put(record('a', overrides as unknown as Partial<EncryptedLocalRecord>))).rejects.toThrow('Local record is invalid');
    expect(statements).toEqual([]);
  });

  it.each([
    ['unparseable envelope', { envelope: '{not json' }],
    ['envelope of another shape', { envelope: JSON.stringify({ secret: 'do-not-echo' }) }],
    ['non-string envelope', { envelope: 42 }],
    ['wrong version', { v: 99 }],
    ['missing owner', { user_id: null }],
  ])('a corrupt stored row is an error, and its content is not echoed (%s)', async (_label, damage) => {
    const { driver, rows } = fakeDriver();
    const backend = new SqliteRecordBackend(driver);
    await backend.put(record('u1:draft:a'));
    rows.set('u1:draft:a', { ...rows.get('u1:draft:a'), ...damage });
    const failures = await Promise.all([
      backend.get('u1:draft:a').catch((error: Error) => error),
      backend.listByPrefix('u1:').catch((error: Error) => error),
    ]);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('Stored local record is corrupt');
    }
  });

  it('close closes the driver, and tolerates a driver without close', () => {
    const { driver } = fakeDriver();
    new SqliteRecordBackend(driver).close();
    expect(driver.close).toHaveBeenCalledTimes(1);
    expect(() => new SqliteRecordBackend({ execute: async () => [] }).close()).not.toThrow();
  });
});
