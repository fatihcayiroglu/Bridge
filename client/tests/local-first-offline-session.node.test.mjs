// Production offline-grant logic with synthetic storage and controlled awaits.
// No browser, network, real accounts, or installed dependencies are required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const sourceUrl = new URL('../js/core/local-first/offline-session.ts', import.meta.url);
const original = readFileSync(sourceUrl, 'utf8');
console.log('production offline-session SHA256=' + createHash('sha256').update(original).digest('hex'));
let code = stripTypeScriptTypes(original, { mode: 'strip' });
const imports = [...code.matchAll(/^import[^;]+from\s+['"]([^'"]+)['"];\s*/gm)];
assert.deepEqual(imports.map(match => match[1]), ['./indexeddb.ts', './erased-accounts.ts', './crypto.ts']);
code = code.replace(/^import[^;]+from\s+['"][^'"]+['"];\s*/gm, '').replace(/^export /gm, '');
const erasedSource = readFileSync(new URL('../js/core/local-first/erased-accounts.ts', import.meta.url), 'utf8');
console.log('production erased-accounts SHA256=' + createHash('sha256').update(erasedSource).digest('hex'));
const erasedCode = stripTypeScriptTypes(erasedSource, { mode: 'strip' }).replace(/^export /gm, '');

const NOW = 1_800_000_000_000;
const USER = { _id: 'synthetic-offline-account', username: 'synthetic' };
const token = (id = USER._id, suffix = 'synthetic') =>
  `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id })).toString('base64url')}.${suffix}`;
const digest = value => createHash('sha256').update(value).digest('hex');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(predicate) {
  for (let i = 0; i < 30 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(Boolean(predicate()), true, 'controlled asynchronous boundary was reached');
}
const plain = value => JSON.parse(JSON.stringify(value));

function fixture(options = {}) {
  const rows = new Map(), stores = [], events = [], persisted = new Map();
  const context = vm.createContext({
    atob, Promise, Map, Set,
    localStorage: { getItem: key => persisted.get(key) ?? null, setItem: (key, value) => persisted.set(key, value) },
    async openExistingBrowserLocalFirstStore(userId) {
      const index = stores.length;
      const store = {
        userId, closes: 0, close() { this.closes++; },
        async getJson(namespace, id) {
          assert.equal(namespace, 'session'); assert.equal(id, 'offline-grant');
          // Like a completed read/decryption: deletion cannot retract its snapshot.
          const snapshot = rows.has(userId) ? structuredClone(rows.get(userId)) : null;
          events.push('read'); await options.read?.(userId); return snapshot;
        },
        async putJson(namespace, id, value, now, isCurrent) {
          assert.equal(namespace, 'session'); assert.equal(id, 'offline-grant');
          await options.write?.(userId);
          if (isCurrent()) rows.set(userId, structuredClone(value));
        },
        async delete(namespace, id, isCurrent) {
          assert.equal(namespace, 'session'); assert.equal(id, 'offline-grant');
          events.push('delete'); await options.deletion?.(userId);
          if (isCurrent()) rows.delete(userId);
        },
      };
      stores.push(store); events.push('open');
      await options.open?.(userId, index);
      return options.noKey ? null : store;
    },
    async createBrowserLocalFirstStore(userId) {
      return { store: await context.openExistingBrowserLocalFirstStore(userId), durable: true };
    },
    async localDigestHex(value) { events.push('digest'); await options.digest?.(value); return digest(value); },
  });
  vm.runInContext(`(() => { ${erasedCode}\nglobalThis.erasureApi = {isLocalAccountErased, markLocalAccountErased}; })();`, context);
  context.isLocalAccountErased = context.erasureApi.isLocalAccountErased;
  vm.runInContext(code + '\nglobalThis.offlineApi = {recordOfflineSession,clearOfflineSession,unlockOfflineSession,OFFLINE_SESSION_MAX_AGE_MS};', context, { filename: sourceUrl.pathname });
  const api = context.offlineApi;
  function seed(userId = USER._id, value = {}) {
    rows.set(userId, { v: 1, userId, tokenDigest: digest(token(userId)), validatedAt: NOW,
      expiresAt: NOW + api.OFFLINE_SESSION_MAX_AGE_MS, user: { ...USER, _id: userId }, ...value });
  }
  seed();
  return { api, rows, stores, events, seed, erase: id => context.erasureApi.markLocalAccountErased(id) };
}

test('an ordinary recorded grant unlocks only its allowlisted profile and retains seven days', async () => {
  const h = fixture();
  await h.api.recordOfflineSession({ ...USER, email: 'synthetic@example.test' }, token(), NOW);
  assert.equal(h.api.OFFLINE_SESSION_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(h.rows.get(USER._id).expiresAt, NOW + h.api.OFFLINE_SESSION_MAX_AGE_MS);
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(), NOW + 1)), { ok: true, user: USER, validatedAt: NOW });
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('expiry and clock-skew boundaries remain unchanged', async () => {
  const h = fixture();
  assert.equal((await h.api.unlockOfflineSession(token(), NOW + h.api.OFFLINE_SESSION_MAX_AGE_MS - 1)).ok, true);
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(), NOW + h.api.OFFLINE_SESSION_MAX_AGE_MS)), { ok: false, reason: 'expired' });
  assert.equal((await h.api.unlockOfflineSession(token(), NOW - 5 * 60_000)).ok, true);
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(), NOW - 5 * 60_000 - 1)), { ok: false, reason: 'clock' });
});

test('other-account and token-mismatch grants still fail closed', async () => {
  const h = fixture();
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(USER._id, 'different'), NOW)), { ok: false, reason: 'token-mismatch' });
  h.seed(USER._id, { userId: 'synthetic-other', user: { _id: 'synthetic-other' } });
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(), NOW)), { ok: false, reason: 'other-account' });
});

test('missing token, account, key and grant controls deny without creating a key', async () => {
  const h = fixture();
  assert.equal((await h.api.unlockOfflineSession(null, NOW)).reason, 'no-token');
  assert.equal((await h.api.unlockOfflineSession('invalid', NOW)).reason, 'no-account');
  assert.equal(h.stores.length, 0);
  assert.equal((await fixture({ noKey: true }).api.unlockOfflineSession(token(), NOW)).reason, 'no-device-key');
  h.rows.clear(); assert.equal((await h.api.unlockOfflineSession(token(), NOW)).reason, 'no-grant');
});

for (const boundary of ['open', 'read', 'digest']) {
  test(`clear retires a pending unlock at the ${boundary} boundary even after clear settles`, async () => {
    const gate = deferred(); let reached = false;
    const h = fixture({ [boundary]: async () => { if (!reached) { reached = true; await gate.promise; } } });
    const pending = h.api.unlockOfflineSession(token(), NOW);
    await until(() => reached);
    await h.api.clearOfflineSession(USER._id);
    assert.equal(h.rows.has(USER._id), false, 'clear completed durable deletion in the fixture');
    // Opening may not have read yet. Revalidation is allowed for NEW callers,
    // but must not revive the unlock that began before clear.
    await h.api.recordOfflineSession(USER, token(), NOW + 1);
    assert.equal((await h.api.unlockOfflineSession(token(), NOW + 2)).ok, true);
    gate.resolve();
    assert.deepEqual(plain(await pending), { ok: false, reason: 'no-grant' }, 'cleared unlock must not return a stale or replacement profile');
    assert.ok(h.stores.every(store => store.closes === 1));
  });

  test(`erasure during the ${boundary} boundary denies a previously captured grant`, async () => {
    const gate = deferred(); let reached = false;
    const h = fixture({ [boundary]: async () => { reached = true; await gate.promise; } });
    const pending = h.api.unlockOfflineSession(token(), NOW);
    await until(() => reached); h.erase(USER._id); gate.resolve();
    assert.deepEqual(plain(await pending), { ok: false, reason: 'erased' });
    assert.equal(h.stores[0].closes, 1);
  });
}

test('clear intent retires an unlock before deletion finishes or fails', async () => {
  const reading = deferred(), deleting = deferred(); let read = false, deletion = false;
  const h = fixture({ read: async () => { read = true; await reading.promise; },
    deletion: async () => { deletion = true; await deleting.promise; } });
  const pending = h.api.unlockOfflineSession(token(), NOW); await until(() => read);
  const clearing = h.api.clearOfflineSession(USER._id); await until(() => deletion);
  reading.resolve();
  assert.equal((await pending).ok, false, 'clear intent takes effect before durable deletion');
  deleting.reject(new Error('synthetic storage failure')); await clearing;
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('an unlock started while clear is pending cannot use its pre-deletion grant', async () => {
  const gate = deferred(); let deletion = false;
  const h = fixture({ deletion: async () => { deletion = true; await gate.promise; } });
  const clearing = h.api.clearOfflineSession(USER._id); await until(() => deletion);
  const result = await h.api.unlockOfflineSession(token(), NOW);
  gate.resolve(); await clearing;
  assert.deepEqual(plain(result), { ok: false, reason: 'no-grant' });
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('clear retires every concurrent unlock and leaves another account independent', async () => {
  const gate = deferred(); let reads = 0;
  const h = fixture({ read: async () => { reads++; await gate.promise; } });
  const other = 'synthetic-other'; h.seed(other);
  const a = h.api.unlockOfflineSession(token(), NOW), b = h.api.unlockOfflineSession(token(), NOW);
  const c = h.api.unlockOfflineSession(token(other), NOW);
  await until(() => reads === 3); await h.api.clearOfflineSession(USER._id); gate.resolve();
  assert.equal((await a).ok, false); assert.equal((await b).ok, false);
  assert.equal((await c).ok, true, 'another account remains independent');
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('an already erased account never opens storage', async () => {
  const h = fixture(); h.erase(USER._id);
  assert.deepEqual(plain(await h.api.unlockOfflineSession(token(), NOW)), { ok: false, reason: 'erased' });
  assert.equal(h.stores.length, 0);
});

test('a failed read closes its store and an independent retry remains possible', async () => {
  let fail = true;
  const h = fixture({ read: async () => { if (fail) throw new Error('synthetic read failure'); } });
  assert.equal((await h.api.unlockOfflineSession(token(), NOW)).reason, 'corrupt');
  fail = false; assert.equal((await h.api.unlockOfflineSession(token(), NOW)).ok, true);
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('an older delayed writer still cannot recreate a grant after clear', async () => {
  const gate = deferred(); let writing = false;
  const h = fixture({ write: async () => { writing = true; await gate.promise; } });
  const pending = h.api.recordOfflineSession(USER, token(), NOW + 1); await until(() => writing);
  await h.api.clearOfflineSession(USER._id); gate.resolve(); await pending;
  assert.equal((await h.api.unlockOfflineSession(token(), NOW + 2)).reason, 'no-grant');
  assert.ok(h.stores.every(store => store.closes === 1));
});

test('a newer validated grant still supersedes a delayed clear and permits a new unlock', async () => {
  const gate = deferred(); let deleting = false;
  const h = fixture({ deletion: async () => { deleting = true; await gate.promise; } });
  const clearing = h.api.clearOfflineSession(USER._id); await until(() => deleting);
  const refreshed = token(USER._id, 'synthetic-refreshed');
  await h.api.recordOfflineSession(USER, refreshed, NOW + 1);
  assert.equal((await h.api.unlockOfflineSession(refreshed, NOW + 2)).ok, true);
  gate.resolve(); await clearing;
  assert.equal((await h.api.unlockOfflineSession(refreshed, NOW + 3)).ok, true);
  assert.ok(h.stores.every(store => store.closes === 1));
});
