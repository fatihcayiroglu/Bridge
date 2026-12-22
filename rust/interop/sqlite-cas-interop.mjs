// Cross-implementation SQLite CAS check: the PRODUCTION TS adapter
// (client/staging/bridge-core/offline/sqlite-record-backend.ts, owned by B)
// and the Rust `SqliteRecordBackend` exchange records in one database file.
//
//   node --experimental-transform-types rust/interop/sqlite-cas-interop.mjs <dir> js-cas|js-final
//
// Orchestrated by rust/scripts/sqlite-interop.sh:
//   1. Rust writes <dir>/records.sqlite and <dir>/rust-record.json
//   2. js-cas:   TS reads the Rust row, rejects a stale CAS, commits a CAS,
//                then re-formats the envelope the way older TS builds did
//   3. Rust reads the TS-modified row and starts a CAS. Before its first CAS,
//      it launches js-race, which commits an encrypted change through the TS
//      store and adapter. Rust must retry and preserve both changes.
//   4. js-final: TS reads the Rust-committed row, rejects a stale CAS and
//                commits one more CAS
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [dir, mode] = process.argv.slice(2);
if (!dir || !['js-cas', 'js-race', 'js-final'].includes(mode)) {
  throw new Error('usage: sqlite-cas-interop.mjs <dir> js-cas|js-race|js-final');
}
const adapter = await import(new URL('../../client/staging/bridge-core/offline/sqlite-record-backend.ts', import.meta.url));

// `timeout` is the busy wait; node:sqlite defaults to 0 (fail at once on a held lock).
const db = new DatabaseSync(join(dir, 'records.sqlite'), { timeout: 5000 });
const backend = new adapter.SqliteRecordBackend({
  async execute(sql, params = []) {
    return db.prepare(sql).all(...params);
  },
});
const { id } = JSON.parse(readFileSync(join(dir, 'rust-record.json'), 'utf8'));
const recordId = 'interop-channel';
const isCurrent = () => true;
let checks = 0;
const ok = (value, message) => { assert.ok(value, message); checks += 1; };

async function openFixtureStore() {
  const { EncryptedLocalStore } = await import(new URL('../../client/js/core/local-first/store.ts', import.meta.url));
  const key = await webcrypto.subtle.importKey('raw', new Uint8Array(32).fill(5), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return new EncryptedLocalStore('alice', backend, {
    kind: 'fixture', durable: false, getOrCreate: async () => key, delete: async () => undefined,
  });
}

async function commitDuringRustCas() {
  const store = await openFixtureStore();
  const committed = await store.updateJson('history', recordId, current => {
    assert.deepEqual(current, { from: 'rust', n: 1 });
    return { ...current, tsDuringRustCas: true };
  });
  assert.deepEqual(committed, { from: 'rust', n: 1, tsDuringRustCas: true });
  checks += 2;
}

async function checkPhysicalCas() {
  const current = await backend.get(id);
  ok(current && current.userId === 'alice', 'row readable by the TS adapter');
  ok(typeof current.envelope.iv === 'string' && typeof current.envelope.ct === 'string', 'envelope intact');
  const stale = { ...current, updatedAt: current.updatedAt + 1000 };
  ok(await backend.compareAndSwap(id, stale, current, isCurrent) === false, 'stale expected record loses');
  const next = { ...current, updatedAt: current.updatedAt + 1 };
  ok(await backend.compareAndSwap(id, current, next, isCurrent) === true, 'CAS over the other implementation\'s row commits');
  ok(await backend.compareAndSwap(id, current, next, isCurrent) === false, 'a replayed CAS loses');
  const stored = await backend.get(id);
  ok(stored.updatedAt === next.updatedAt && stored.envelope.ct === current.envelope.ct, 'committed row readable');
  return next;
}

try {
  if (mode === 'js-race') {
    await commitDuringRustCas();
  } else if (mode === 'js-cas') {
    const next = await checkPhysicalCas();
    // Older TS builds stored a pretty-printed envelope with extra fields.
    db.prepare('UPDATE local_first_records SET envelope = ? WHERE id = ?')
      .run(JSON.stringify({ ...next.envelope, legacy: true }, null, 2), id);
    writeFileSync(join(dir, 'js-cas.json'), JSON.stringify({ id, updatedAt: next.updatedAt }));
  } else {
    await checkPhysicalCas();
    const store = await openFixtureStore();
    assert.deepEqual(await store.getJson('history', recordId), { from: 'rust', n: 2, tsDuringRustCas: true });
    checks += 1;
  }
} finally {
  db.close();
}
console.log(`SQLITE_CAS_INTEROP ${mode} checks=${checks} OK`);
