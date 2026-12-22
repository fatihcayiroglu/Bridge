// Runs the production runtime with controlled storage boundaries, without a
// browser, installed packages, real accounts, or changes to production defaults.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const sourceUrl = process.env.BRIDGE_OUTBOX_RUNTIME_TEST_SOURCE
  ? pathToFileURL(process.env.BRIDGE_OUTBOX_RUNTIME_TEST_SOURCE)
  : new URL('../js/core/local-first/outbox-runtime.ts', import.meta.url);
const original = readFileSync(sourceUrl, 'utf8');
console.log('production outbox-runtime SHA256=' + createHash('sha256').update(original).digest('hex'));

// Node's strip-only parser cannot erase a parameter property. Expand that
// error-class declaration equivalently; runtime ownership logic stays intact.
const parsable = original.replace(/constructor\(readonly userId: string\) \{\s*(super\([^;]+\);)/, 'userId: string;\n  constructor(userId: string) {\n    $1\n    this.userId = userId;');
let code = stripTypeScriptTypes(parsable, { mode: 'strip' });
const imports = [...code.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"];\s*/gm)];
assert.deepEqual(imports.map(match => match[1]), ['../outbox-store.ts', './json-snapshot.ts', './indexeddb.ts', './outbox.ts']);
code = code.replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\s*/gm, '').replace(/^export /gm, '');

const repositoryUrl = new URL('../js/core/local-first/outbox.ts', import.meta.url);
const snapshotUrl = new URL('./json-snapshot.ts', repositoryUrl);
const repositorySource = readFileSync(repositoryUrl, 'utf8').replace(
  /constructor\(\s*readonly userId: string,\s*private readonly store: EncryptedLocalStore,\s*\) \{/,
  'constructor(userId: string, store: EncryptedLocalStore) {\n    this.userId = userId;\n    this.store = store;',
);
const repositoryCode = stripTypeScriptTypes(repositorySource, { mode: 'strip' })
  .replace("'./json-snapshot.ts'", JSON.stringify(snapshotUrl.href));
const { applyOutboxChanges, compareOutboxEntries } = await import(
  `data:text/javascript;base64,${Buffer.from(repositoryCode).toString('base64')}`
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(predicate) {
  for (let i = 0; i < 20 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(Boolean(predicate()), true, 'controlled asynchronous boundary was reached');
}
const entry = ackId => ({ userId: 'synthetic-account', ackId, createdAt: 1, state: 'queued', attempts: 0 });

function fixture(options = {}) {
  const repositories = [], stores = [], errors = [], writes = [];
  class RepositoryBoundary {
    constructor(userId, store) { this.index = repositories.length; this.userId = userId; this.store = store; repositories.push(this); }
    async migrateLegacy() { return options.migration?.(this.index) ?? { status: 'empty' }; }
    async restoreAfterRestart() {
      this.restoreStarted = true;
      this.rows = await (options.restore?.(this.index, this.userId) ?? []);
      return this.rows;
    }
    async write(rows) {
      writes.push(rows);
      await options.write?.(rows, this.index);
      this.rows = rows;
    }
    async applyChanges(changes) {
      const rows = applyOutboxChanges(this.rows, changes);
      await this.write(rows);
      return rows;
    }
  }
  const context = vm.createContext({
    Promise, Map, Error, String,
    clearLegacyOutbox() {}, readLegacyOutbox() { return []; },
    cloneLocalFirstJson: value => structuredClone(value),
    async createBrowserLocalFirstStore() {
      await options.open?.(stores.length);
      const store = { index: stores.length, closes: 0, close() { this.closes++; } }; stores.push(store);
      return { store, durable: false, backend: 'memory' };
    },
    EncryptedOutboxRepository: RepositoryBoundary, LOCAL_OUTBOX_MAX_ENTRIES: 100,
    applyOutboxChanges, compareOutboxEntries,
    document: { dispatchEvent(event) { errors.push(event.detail); } },
    CustomEvent: class { constructor(_type, options) { this.detail = options.detail; } },
  });
  vm.runInContext(code + '\nglobalThis.outboxApi={hydrateLocalFirstOutbox,closeLocalFirstOutboxRuntime,readLocalFirstOutbox,putLocalFirstOutboxEntry,flushLocalFirstOutbox,localFirstOutboxStorageStatus};', context, { filename: sourceUrl.pathname });
  return { api: context.outboxApi, repositories, stores, errors, writes };
}

test('an active initialization publishes its verified queue', async () => {
  const h = fixture({ restore: () => Promise.resolve([entry('active')]) });
  const rows = await h.api.hydrateLocalFirstOutbox('synthetic-account');
  assert.equal(rows[0].ackId, 'active'); assert.equal(h.errors.length, 0);
});

test('closing during restore prevents late decrypted-cache resurrection', async () => {
  const gate = deferred(); const h = fixture({ restore: () => gate.promise });
  const pending = h.api.hydrateLocalFirstOutbox('synthetic-account');
  await until(() => h.repositories[0]?.restoreStarted);
  h.api.closeLocalFirstOutboxRuntime('synthetic-account'); gate.resolve([entry('retired')]);
  const rows = await pending;
  assert.equal(rows.length, 0, 'a retired hydration must not return account data');
  assert.equal(h.api.readLocalFirstOutbox('synthetic-account').length, 0, 'closed cache stays empty');
  await until(() => h.stores[0].closes === 1);
});

test('a late old initialization cannot replace a newer same-account queue', async () => {
  const old = deferred(); const h = fixture({ restore: index => index === 0 ? old.promise : Promise.resolve([entry('current')]) });
  const retired = h.api.hydrateLocalFirstOutbox('synthetic-account'); await until(() => h.repositories[0]?.restoreStarted);
  h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); old.resolve([entry('old')]);
  assert.equal((await retired).length, 0);
  assert.equal(h.api.readLocalFirstOutbox('synthetic-account')[0].ackId, 'current');
});

test('a retired initializer cannot return the new session queue through its old caller', async () => {
  const old = deferred(); const h = fixture({ restore: index => index === 0 ? old.promise : Promise.resolve([entry('current')]) });
  const retired = h.api.hydrateLocalFirstOutbox('synthetic-account'); await until(() => h.repositories[0]?.restoreStarted);
  h.api.closeLocalFirstOutboxRuntime('synthetic-account'); await h.api.hydrateLocalFirstOutbox('synthetic-account');
  old.resolve([]); assert.equal((await retired).length, 0);
  assert.equal(h.api.readLocalFirstOutbox('synthetic-account')[0].ackId, 'current');
});

test('retired initialization errors do not publish account persistence events', async () => {
  const old = deferred(); const h = fixture({ restore: index => index === 0 ? old.promise : Promise.resolve([]) });
  const pending = h.api.hydrateLocalFirstOutbox('synthetic-account'); await until(() => h.repositories[0]?.restoreStarted);
  h.api.closeLocalFirstOutboxRuntime('synthetic-account'); old.reject(new Error('synthetic retired error'));
  await assert.rejects(pending, /synthetic retired error/);
  assert.equal(h.errors.length, 0);
  const status = await h.api.localFirstOutboxStorageStatus('synthetic-account'); assert.equal(status.lastPersistenceError, undefined);
});

test('a failed restore closes its opened store and a current failure remains visible and retryable', async () => {
  const h = fixture({ restore: index => index === 0 ? Promise.reject(new Error('synthetic restore failure')) : Promise.resolve([entry('retried')]) });
  await assert.rejects(h.api.hydrateLocalFirstOutbox('synthetic-account'), /synthetic restore failure/);
  assert.equal(h.stores[0].closes, 1); assert.equal(h.errors.length, 1);
  assert.equal((await h.api.hydrateLocalFirstOutbox('synthetic-account'))[0].ackId, 'retried');
});

test('migration conflicts still reject and close the opened store exactly once', async () => {
  const h = fixture({ migration: () => ({ status: 'conflict' }) });
  await assert.rejects(h.api.hydrateLocalFirstOutbox('synthetic-account'), error => error.name === 'LocalFirstOutboxMigrationConflictError' && error.userId === 'synthetic-account');
  assert.equal(h.stores[0].closes, 1); assert.equal(h.errors.length, 1);
});

test('an optimistic mutation is not overwritten by the initial restore snapshot', async () => {
  const gate = deferred(); const h = fixture({ restore: () => gate.promise });
  const pending = h.api.hydrateLocalFirstOutbox('synthetic-account'); await until(() => h.repositories[0]?.restoreStarted);
  assert.equal(h.api.putLocalFirstOutboxEntry(entry('optimistic')), true);
  gate.resolve([entry('restored')]); await pending; await h.api.flushLocalFirstOutbox('synthetic-account');
  assert.deepEqual(Array.from(h.api.readLocalFirstOutbox('synthetic-account'), row => row.ackId), ['optimistic', 'restored']);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(Array.from(h.writes[0], row => row.ackId), ['optimistic', 'restored']);
});

test('a retired queued-write failure does not recreate closed-session errors', async () => {
  const gate = deferred(); const h = fixture({ write: () => gate.promise });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('queued'));
  await until(() => h.writes.length === 1); h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  gate.reject(new Error('synthetic retired write failure')); await h.api.flushLocalFirstOutbox('synthetic-account');
  assert.equal(h.errors.length, 0); await until(() => h.stores[0].closes === 1);
});

test('a current queued-write failure still reports the error and keeps the optimistic row', async () => {
  const h = fixture({ write: () => Promise.reject(new Error('synthetic current write failure')) });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('queued'));
  await h.api.flushLocalFirstOutbox('synthetic-account');
  assert.equal(h.errors.length, 1); assert.equal(h.errors[0].message, 'synthetic current write failure');
  assert.equal(h.api.readLocalFirstOutbox('synthetic-account')[0].ackId, 'queued');
});

test('retirement drains accepted encrypted writes before closing their store', async () => {
  const gate = deferred(); const h = fixture({ write: () => gate.promise });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('queued'));
  await until(() => h.writes.length === 1); h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  assert.equal(h.stores[0].closes, 0); gate.resolve(); await h.api.flushLocalFirstOutbox('synthetic-account');
  await until(() => h.stores[0].closes === 1); assert.equal(h.writes[0][0].ackId, 'queued'); assert.equal(h.errors.length, 0);
});

test('an old successful write cannot clear a newer initialization error', async () => {
  const oldWrite = deferred();
  let opens = 0;
  const h = fixture({ write: () => oldWrite.promise, open: async () => { if (++opens === 2) throw new Error('synthetic new-session error'); } });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('old-write'));
  await until(() => h.writes.length === 1); h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  await assert.rejects(h.api.hydrateLocalFirstOutbox('synthetic-account'), /synthetic new-session error/);
  oldWrite.resolve(); await h.api.flushLocalFirstOutbox('synthetic-account');
  const status = await h.api.localFirstOutboxStorageStatus('synthetic-account');
  assert.equal(status.lastPersistenceError, 'synthetic new-session error'); assert.equal(h.errors.length, 1);
});

test('same-account reopen waits for accepted encrypted writes before restoring the queue', async () => {
  const oldWrite = deferred(); let durable = [];
  const h = fixture({ restore: async () => durable, write: async rows => { await oldWrite.promise; durable = rows; } });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('accepted-before-logout'));
  await until(() => h.writes.length === 1); h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  let settled = false; const reopened = h.api.hydrateLocalFirstOutbox('synthetic-account').then(rows => { settled = true; return rows; });
  await until(() => h.stores.length === 2); await new Promise(resolve => setImmediate(resolve));
  const completedBeforeWrite = settled; oldWrite.resolve(); const rows = await reopened;
  assert.equal(completedBeforeWrite, false, 'reopen must not hydrate the pre-write durable snapshot');
  assert.equal(rows[0]?.ackId, 'accepted-before-logout');
});

test('switching accounts does not wait for another account write or expose its queue', async () => {
  const oldWrite = deferred(); const other = { ...entry('other-account-row'), userId: 'other-account' };
  const h = fixture({ restore: async (_index, userId) => userId === 'other-account' ? [other] : [], write: () => oldWrite.promise });
  await h.api.hydrateLocalFirstOutbox('synthetic-account'); h.api.putLocalFirstOutboxEntry(entry('old-account-row'));
  await until(() => h.writes.length === 1); h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  const otherRows = await h.api.hydrateLocalFirstOutbox('other-account');
  assert.equal(otherRows.length, 1); assert.equal(otherRows[0].userId, 'other-account');
  assert.equal(h.api.readLocalFirstOutbox('synthetic-account').length, 0);
  oldWrite.resolve(); await h.api.flushLocalFirstOutbox('synthetic-account');
  assert.equal(h.api.readLocalFirstOutbox('other-account')[0].ackId, 'other-account-row');
});

test('late hydration after logout remains isolated from a newly active account', async () => {
  const oldRestore = deferred();
  const h = fixture({ restore: async (_index, userId) => userId === 'synthetic-account' ? oldRestore.promise : [{ ...entry('new-account'), userId }] });
  const old = h.api.hydrateLocalFirstOutbox('synthetic-account'); await until(() => h.repositories[0]?.restoreStarted);
  h.api.closeLocalFirstOutboxRuntime('synthetic-account');
  await h.api.hydrateLocalFirstOutbox('other-account'); oldRestore.resolve([entry('retired-account')]);
  assert.equal((await old).length, 0); assert.equal(h.api.readLocalFirstOutbox('synthetic-account').length, 0);
  assert.equal(h.api.readLocalFirstOutbox('other-account')[0].userId, 'other-account');
});
