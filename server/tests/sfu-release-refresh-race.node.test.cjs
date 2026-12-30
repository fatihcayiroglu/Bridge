'use strict';
// Real production TypeScript registry source in an isolated VM, with gated
// fake Redis commands. These tests prove JS command ordering, not real Redis
// Lua execution or live service behaviour.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const SOURCE = process.env.BRIDGE_SFU_SOURCE_ROOT || path.join(__dirname, '..');
const source = fs.readFileSync(path.join(SOURCE, 'lib/sfuRegistry.ts'), 'utf8');

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const pause = () => new Promise(resolve => setImmediate(resolve));

function fixture({ standalone = false } = {}) {
  const rooms = new Map();
  const history = [];
  const holds = [];
  let connectionGate = null;
  const redis = {
    on() {}, async connect() {
      if (connectionGate) {
        const gate = connectionGate;
        gate.entered.resolve();
        await gate.hold.promise;
      }
    }, destroy() {}, async quit() {},
    async get(key) { return rooms.get(key) ?? null; },
    async keys(pattern) { return [...rooms.keys()].filter(k => k.startsWith(pattern.slice(0, -1))); },
    async ttl() { return 3600; },
    async eval(script, { keys, arguments: argv }) {
      const key = keys[0];
      if (script.includes("tostring(now), 'NX')")) return 0;
      if (script.includes("redis.call('TIME')")) {
        if (script.includes("'takeover'")) {
          rooms.set(key, argv[6]); history.push(['claim', key]); return ['owned', argv[0]];
        }
        // The awaited fake command observes Redis when it actually executes,
        // not when the JS call was first scheduled.
        const hold = holds.shift();
        if (hold) {
          hold.entered.resolve();
          await hold.gate.promise;
        }
        const val = rooms.get(key);
        if (!val || val === argv[6]) {
          rooms.set(key, argv[6]); history.push(['reassert', key]); return 1;
        }
        history.push(['stale-reassert', key]); return 0;
      }
      if (script.includes("redis.call('DEL'")) {
        if (rooms.get(key) === argv[0]) rooms.delete(key);
        history.push(['release', key]); return 1;
      }
      throw new Error('unexpected script');
    },
  };
  const exports = {};
  const mod = { exports };
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(js, {
    module: mod, exports,
    require: id => {
      if (id === 'crypto') return require('node:crypto');
      if (id === './logger') return { __esModule: true, default: { info() {}, warn() {}, error() {} } };
      if (id === './_optional-require') return { tryRequire: () => ({ createClient: () => redis }) };
      if (id === './envNumbers') return { envSafeInt: (_, fallback) => fallback };
      // As the module answers without REDIS_SENTINELS; following a master has its own suite.
      if (id === './redisSentinel') return { followMaster: () => ({}), leaveSilentMaster() {} };
      throw Error('unexpected require: ' + id);
    },
    process: { env: { INSTANCE_ID: 'node-test', ...(standalone ? {} : { REDIS_URL: 'redis://fake' }) }, pid: 201 },
    setTimeout, clearTimeout, setInterval, clearInterval, Promise, AbortController, Date, Map, Set,
  }, { filename: 'sfuRegistry.ts' });
  return { registry: mod.exports, rooms, history, redis,
    holdConnect() {
      const entered = deferred(), hold = deferred();
      connectionGate = { entered, hold };
      return { entered: entered.promise, release: () => hold.resolve() };
    },
    holdRefresh() {
      const entered = deferred(), gate = deferred();
      holds.push({ entered, gate });
      return { entered: entered.promise, release: () => gate.resolve(), reject: e => gate.reject(e) };
    },
    async close() { for (const h of holds) h.gate.resolve(); await mod.exports._closeForTest(); },
  };
}
const K = name => 'bridge:sfu:room:' + name;

test('release waits for in-flight refresh before deleting the room', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('held');
  const hold = h.holdRefresh();
  const renewing = h.registry.refreshRoom('held', claim.leaseToken);
  await hold.entered;
  let released = false;
  const release = h.registry.releaseRoom('held', claim.leaseToken).then(() => { released = true; });
  try {
    await pause();
    assert.equal(released, false, 'release may not overtake pending refresh');
  } finally { hold.release(); }
  await Promise.all([renewing, release]);
  assert.equal(h.rooms.has(K('held')), false, 'no orphan room after both finish');
  assert.deepEqual(h.history.slice(-2).map(x => x[0]), ['reassert', 'release']);
});

test('a refresh started after release cannot resurrect a deleted room', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('closed');
  await h.registry.releaseRoom('closed', claim.leaseToken);
  assert.equal(await h.registry.refreshRoom('closed', claim.leaseToken), false);
  assert.equal(h.rooms.has(K('closed')), false);
});

test('release waits for both pending refresh operations', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('twice');
  const h1 = h.holdRefresh(), h2 = h.holdRefresh();
  const r1 = h.registry.refreshRoom('twice', claim.leaseToken);
  const r2 = h.registry.refreshRoom('twice', claim.leaseToken);
  await Promise.all([h1.entered, h2.entered]);
  let done = false;
  const release = h.registry.releaseRoom('twice', claim.leaseToken).then(() => { done = true; });
  try {
    h1.release();
    await r1; await pause();
    assert.equal(done, false, 'still waiting for the second refresh');
  } finally { h2.release(); }
  await Promise.all([r2, release]);
  assert.equal(h.rooms.has(K('twice')), false);
});

test('a failed pending refresh does not prevent eventual release', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('error');
  const hold = h.holdRefresh();
  const renewing = h.registry.refreshRoom('error', claim.leaseToken);
  const rejection = assert.rejects(renewing, /Redis refresh error/);
  await hold.entered;
  let done = false;
  const release = h.registry.releaseRoom('error', claim.leaseToken).then(() => { done = true; });
  try {
    await pause(); assert.equal(done, false);
  } finally { hold.reject(new Error('Redis refresh error')); }
  await rejection;
  await release;
  assert.equal(h.rooms.has(K('error')), false);
});

test('release fences a refresh even while its Redis connection is still pending', async t => {
  const h = fixture(); t.after(() => h.close());
  const token = JSON.stringify({ n: 'node-test', g: 'pending-connect' });
  h.rooms.set(K('connecting'), token);
  const gate = h.holdConnect();
  const renewing = h.registry.refreshRoom('connecting', token);
  await gate.entered;
  let released = false;
  const release = h.registry.releaseRoom('connecting', token).then(() => { released = true; });
  try {
    await pause();
    assert.equal(released, false, 'release must see a refresh waiting for _getRedis');
  } finally { gate.release(); }
  await Promise.all([renewing, release]);
  assert.equal(h.rooms.has(K('connecting')), false);
});

test('releasing one room does not wait on refreshes for another room', async t => {
  const h = fixture(); t.after(() => h.close());
  const a = await h.registry.claimRoom('a');
  const b = await h.registry.claimRoom('b');
  const hold = h.holdRefresh();
  const renewing = h.registry.refreshRoom('a', a.leaseToken);
  await hold.entered;
  try {
    await h.registry.releaseRoom('b', b.leaseToken);
    assert.equal(h.rooms.has(K('b')), false);
    assert.equal(h.rooms.has(K('a')), true);
  } finally { hold.release(); }
  await renewing;
  await h.registry.releaseRoom('a', a.leaseToken);
});

test('a new claim can refresh normally after releasing the old generation', async t => {
  const h = fixture(); t.after(() => h.close());
  const old = await h.registry.claimRoom('cycle');
  await h.registry.releaseRoom('cycle', old.leaseToken);
  const next = await h.registry.claimRoom('cycle');
  assert.notEqual(next.leaseToken, old.leaseToken);
  assert.equal(await h.registry.refreshRoom('cycle', next.leaseToken), true);
  assert.equal(await h.registry.refreshRoom('cycle', old.leaseToken), false);
  await h.registry.releaseRoom('cycle', next.leaseToken);
  assert.equal(h.rooms.has(K('cycle')), false);
});

test('a stale generation release never deletes the next generation', async t => {
  const h = fixture(); t.after(() => h.close());
  const a = await h.registry.claimRoom('replace');
  const b = await h.registry.claimRoom('replace');
  await h.registry.releaseRoom('replace', a.leaseToken);
  assert.equal(h.rooms.get(K('replace')), b.leaseToken);
  await h.registry.releaseRoom('replace', b.leaseToken);
  assert.equal(h.rooms.has(K('replace')), false);
});

test('single-node mode remains usable without a Redis server', async t => {
  const h = fixture({ standalone: true }); t.after(() => h.close());
  const a = await h.registry.claimRoom('local');
  assert.equal(a.owned, true);
  assert.equal(await h.registry.refreshRoom('local', a.leaseToken), true);
  await h.registry.releaseRoom('local', a.leaseToken);
});
