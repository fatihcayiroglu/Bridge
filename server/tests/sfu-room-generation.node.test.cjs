'use strict';
// Executes the real registry and room TypeScript modules with an isolated,
// atomic Redis command double. This is NOT a live Redis/mediasoup acceptance.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const SOURCE = process.env.BRIDGE_SFU_SOURCE_ROOT || path.join(__dirname, '..');
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture() {
  const records = new Map();
  const ttls = new Map();
  const seenScripts = [];
  const redis = {
    async connect() {}, on() {}, destroy() {},
    async get(key) { return records.get(key) ?? null; },
    async keys(pattern) { return [...records.keys()].filter(k => k.startsWith(pattern.slice(0, -1))); },
    async ttl(key) { return ttls.get(key) ?? -1; },
    gateNextRelease: null,
    async eval(script, { keys, arguments: argv }) {
      seenScripts.push(script);
      const [roomKey] = keys;
      let current = records.get(roomKey);
      const parseOwner = value => {
        if (!value) return null;
        try { const o = JSON.parse(value); return (o && typeof o.n === 'string' && typeof o.g === 'string') ? o.n : value; }
        catch { return value; }
      };
      if (script.includes("tostring(now), 'NX')")) return 0;
      if (script.includes("redis.call('TIME')")) {
        const me = argv[0];
        const intended = argv[6] ?? me;
        if (script.includes("'takeover'")) {
          if (!current || parseOwner(current) === me) {
            records.set(roomKey, intended); ttls.set(roomKey, 3600);
            return ['owned', me];
          }
          // Emulate another live node's lease.
          return ['remote', parseOwner(current)];
        }
        if (!current || current === intended || (!argv[6] && parseOwner(current) === me)) {
          records.set(roomKey, intended); ttls.set(roomKey, 3600); return 1;
        }
        return 0;
      }
      if (script.includes("redis.call('DEL'")) {
        if (this.gateNextRelease) {
          const gate = this.gateNextRelease;
          this.gateNextRelease = null;
          await gate.promise;
          current = records.get(roomKey);
        }
        if (current === argv[0]) { records.delete(roomKey); return 1; }
        return 0;
      }
      throw Error('Unexpected Redis script');
    },
  };
  const log = { info() {}, warn() {}, error() {} };
  const transpile = (sourcePath) => ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  let registry;
  function moduleFrom(src, requireExternal) {
    const out = { exports: {} };
    vm.runInNewContext(transpile(src), {
      module: out, exports: out.exports, require: requireExternal,
      process: { env: { NODE_ENV: 'test', REDIS_URL: 'redis://fake', INSTANCE_ID: 'node-A' }, pid: 1000 },
      setTimeout, clearTimeout, setInterval, clearInterval, Map, Date, Error, Promise, AbortController,
    }, { filename: src });
    return out.exports;
  }
  registry = moduleFrom(path.join(SOURCE, 'lib/sfuRegistry.ts'), id => {
    if (id === 'crypto') return require('node:crypto');
    if (id === './logger') return { __esModule: true, default: log };
    if (id === './_optional-require') return { tryRequire: () => ({ createClient: () => redis }) };
    if (id === './envNumbers') return { envSafeInt: (_key, fallback) => fallback };
    // As the module answers without REDIS_SENTINELS; following a master has its own suite.
    if (id === './redisSentinel') return { followMaster: () => ({}), leaveSilentMaster() {} };
    throw Error('unexpected registry dependency ' + id);
  });
  const worker = {
    closed: false,
    async createRouter() {
      const events = new Map();
      return { closed: false, rtpCapabilities: { codecs: [] },
        on(name, callback) { events.set(name, callback); },
        close() { this.closed = true; },
        emitWorkerClose() { events.get('workerclose')?.(); },
      };
    },
  };
  let load = 0;
  const workers = {
    getNextWorkerWithIndex: () => ({ worker, index: 0 }),
    incrementWorkerLoad: () => { load++; },
    decrementWorkerLoad: () => { load--; },
    isWorkerAvailableForRoom: w => w === worker && !w.closed,
  };
  const drain = moduleFrom(path.join(SOURCE, 'lib/shutdownDrain.ts'), id => {
    throw Error('unexpected drain dependency ' + id);
  });
  // The real codecs module: pure, no dependencies at run time.
  const codecs = moduleFrom(path.join(SOURCE, 'socket/handlers/mediasoup/codecs.ts'), id => {
    throw Error('unexpected codecs dependency ' + id);
  });
  const rooms = moduleFrom(path.join(SOURCE, 'socket/handlers/mediasoup/rooms.ts'), id => {
    if (id === './workers') return workers;
    if (id === './config') return { config: { mediaCodecs: [], webRtcTransport: {} } };
    if (id === './codecs') return codecs;
    if (id.endsWith('/logger')) return { __esModule: true, default: log };
    if (id.endsWith('/routineMediaLog')) return { logRoutineMediaInfo() {} };
    if (id.endsWith('/sfuRegistry')) return registry;
    if (id.endsWith('/shutdownDrain')) return drain;
    throw Error('unexpected room dependency ' + id);
  });
  return { registry, redis, rooms, records, ttls, seenScripts, getLoad: () => load,
    async close() { rooms._resetRoomsForTest(); await registry._closeForTest(); } };
}
const K = ch => 'bridge:sfu:room:' + ch;

// Regression: V48's comparison by node ID cannot distinguish successive rooms.
test('old release cannot delete the next generation owned by same node', async t => {
  const h = fixture(); t.after(() => h.close());
  const first = await h.registry.claimRoom('one');
  assert.equal(first.owned, true);
  assert.equal(typeof first.leaseToken, 'string');
  const second = await h.registry.claimRoom('one');
  assert.equal(second.owned, true);
  assert.notEqual(first.leaseToken, second.leaseToken);
  await h.registry.releaseRoom('one', first.leaseToken);
  assert.equal(h.records.has(K('one')), true);
  assert.equal(await h.registry.getRoomOwner('one'), 'node-A');
  await h.registry.releaseRoom('one', second.leaseToken);
  assert.equal(h.records.has(K('one')), false);
});

test('old generation heartbeat cannot renew the new room lease', async t => {
  const h = fixture(); t.after(() => h.close());
  const first = await h.registry.claimRoom('pulse');
  const next = await h.registry.claimRoom('pulse');
  h.ttls.set(K('pulse'), 7);
  assert.equal(await h.registry.refreshRoom('pulse', first.leaseToken), false);
  assert.equal(h.ttls.get(K('pulse')), 7);
  assert.equal(await h.registry.refreshRoom('pulse', next.leaseToken), true);
  assert.equal(h.ttls.get(K('pulse')), 3600);
});

test('room cleanup delayed release does not remove a replacement local room', async t => {
  const h = fixture(); t.after(() => h.close());
  const prior = await h.rooms.getOrCreateRoom('shared');
  const first = h.records.get(K('shared'));
  const gate = deferred(); h.redis.gateNextRelease = gate;
  h.rooms.cleanupRoom('shared');
  const next = await h.rooms.getOrCreateRoom('shared');
  const current = h.records.get(K('shared'));
  assert.notEqual(first, current, 'new room needs a unique lease value');
  assert.notEqual(prior, next);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.records.get(K('shared')), current, 'old async release may not delete new room');
  assert.equal(h.getLoad(), 1);
});

test('delayed cleanup heartbeat from an old room cannot extend new room', async t => {
  const h = fixture(); t.after(() => h.close());
  const old = await h.rooms.getOrCreateRoom('heartbeat');
  const oldToken = old._leaseToken;
  h.rooms.cleanupRoom('heartbeat');
  const next = await h.rooms.getOrCreateRoom('heartbeat');
  h.ttls.set(K('heartbeat'), 7);
  assert.equal(await h.registry.refreshRoom('heartbeat', oldToken), false);
  assert.equal(h.ttls.get(K('heartbeat')), 7);
  assert.equal(await h.registry.refreshRoom('heartbeat', next._leaseToken), true);
});

test('room ownership metadata preserves node routing without exposing generation', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('route');
  assert.equal(claim.owned, true);
  assert.equal(await h.registry.getRoomOwner('route'), 'node-A');
  assert.deepEqual(JSON.parse(JSON.stringify(await h.registry.listAllRooms())), [{ channelId: 'route', nodeId: 'node-A' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(await h.registry.listLocalRooms())), ['route']);
  assert.match(h.records.get(K('route')), /node-A/);
  assert.notEqual(h.records.get(K('route')), 'node-A');
});

test('remote lease cannot be released or refreshed with local generation', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('foreign');
  h.records.set(K('foreign'), JSON.stringify({ n: 'node-B', g: 'foreign-generation' }));
  await h.registry.releaseRoom('foreign', claim.leaseToken);
  assert.equal(await h.registry.getRoomOwner('foreign'), 'node-B');
  assert.equal(await h.registry.refreshRoom('foreign', claim.leaseToken), false);
});

test('missing generation is rejected before any Redis release or refresh', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('required');
  await assert.rejects(h.registry.releaseRoom('required'), /token|required|generation/i);
  await assert.rejects(h.registry.refreshRoom('required'), /token|required|generation/i);
  assert.equal(h.records.get(K('required')), claim.leaseToken);
});

test('legacy plain-node records remain readable during migration', async t => {
  const h = fixture(); t.after(() => h.close());
  h.records.set(K('legacy'), 'legacy-node');
  assert.equal(await h.registry.getRoomOwner('legacy'), 'legacy-node');
  assert.deepEqual(JSON.parse(JSON.stringify(await h.registry.listAllRooms())), [{ channelId: 'legacy', nodeId: 'legacy-node' }]);
});

test('Redis command contracts use exact value rather than node ID for write and compare', async t => {
  const h = fixture(); t.after(() => h.close());
  const claim = await h.registry.claimRoom('cas');
  await h.registry.refreshRoom('cas', claim.leaseToken);
  await h.registry.releaseRoom('cas', claim.leaseToken);
  const [claimScript, refreshScript, releaseScript] = h.seenScripts;
  assert.match(claimScript, /SET.*KEYS\[1\].*ARGV\[7\]/);
  assert.match(refreshScript, /owner == ARGV\[7\]/);
  assert.match(releaseScript, /GET.*KEYS\[1\].*== ARGV\[1\]/);
});
