'use strict';
// Executes the REAL production SFU registry module in isolated Node VM
// contexts, with a deterministic atomic Redis command double. This is not a
// live Redis integration test; the double explicitly models the Lua node
// nonce ownership contract and distinguishes old and new scripts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const SOURCE = process.env.BRIDGE_SFU_SOURCE_ROOT || path.join(__dirname, '..');
const scriptSource = fs.readFileSync(path.join(SOURCE, 'lib/sfuRegistry.ts'), 'utf8');

function harness() {
  const nodes = new Map();
  const rooms = new Map();
  const ttl = new Map();
  let redisCalls = 0;
  const client = {
    on() {}, async connect() {}, destroy() {}, async quit() {},
    async get(key) { return rooms.get(key) || null; },
    async keys(pattern) { return [...rooms.keys()].filter(k => k.startsWith(pattern.slice(0, -1))); },
    async ttl(key) { return ttl.get(key) || -1; },
    async eval(script, { keys, arguments: args }) {
      redisCalls++;
      if (script.includes("tostring(now), 'NX')")) return 0;
      if (script.includes("redis.call('TIME')")) {
        const nodeKey = keys[2];
        const existingBoot = nodes.get(nodeKey);
        const nextBoot = args[4];
        // The command double models the exact Lua ownership guard. V49 has
        // no such guard: it overwrites foreign boot nonces instead.
        const hasGuard = script.includes("redis.error_reply('SFU_NODE_ID_CONFLICT')");
        if (existingBoot && existingBoot !== nextBoot && hasGuard) {
          throw new Error('SFU_NODE_ID_CONFLICT');
        }
        nodes.set(nodeKey, nextBoot);
        const roomKey = keys[0];
        const old = rooms.get(roomKey);
        const oldOwner = old ? JSON.parse(old).n : null;
        const expected = args[6];
        if (script.includes("'takeover'")) {
          if (!old || oldOwner === args[0]) {
            rooms.set(roomKey, expected);
            ttl.set(roomKey, 3600);
            return ['owned', args[0]];
          }
          return ['remote', oldOwner];
        }
        if (!old || old === expected) {
          rooms.set(roomKey, expected);
          ttl.set(roomKey, 3600);
          return 1;
        }
        return 0;
      }
      if (script.includes("redis.call('DEL'")) {
        if (rooms.get(keys[0]) === args[0]) { rooms.delete(keys[0]); return 1; }
        return 0;
      }
      throw Error('unexpected Lua script');
    },
  };
  function load(instanceId) {
    const out = { exports: {} };
    const js = ts.transpileModule(scriptSource, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText;
    vm.runInNewContext(js, {
      module: out, exports: out.exports,
      process: { env: { INSTANCE_ID: instanceId, REDIS_URL: 'redis://fake', NODE_ENV: 'test' }, pid: 1000 },
      require: id => {
        if (id === 'crypto') return require('node:crypto');
        if (id === './logger') return { __esModule: true, default: { warn() {}, error() {}, info() {} } };
        if (id === './_optional-require') return { tryRequire: () => ({ createClient: () => client }) };
        if (id === './envNumbers') return { envSafeInt: (_, fallback) => fallback };
        // As the module answers without REDIS_SENTINELS; following a master has its own suite.
        if (id === './redisSentinel') return { followMaster: () => ({}), leaveSilentMaster() {} };
        throw Error('unknown dependency ' + id);
      },
      setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Date, Promise, Error,
    }, { filename: 'sfuRegistry.ts' });
    return out.exports;
  }
  return { load, nodes, rooms, ttl, calls: () => redisCalls };
}
const K = channel => 'bridge:sfu:room:' + channel;
const NK = id => 'bridge:sfu:node:' + id;

// Two processes can have the same configured INSTANCE_ID, but each starts
// with a distinct BOOT_NONCE. A second process must not steal or extend the
// first process's room simply because both advertise the same public node ID.
test('second live process with same INSTANCE_ID cannot overwrite active room generation', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-A');
  const claim = await first.claimRoom('same');
  const stored = h.rooms.get(K('same'));
  const nonce = h.nodes.get(NK('node-A'));
  await assert.rejects(second.claimRoom('same'), /SFU_NODE_ID_CONFLICT/);
  assert.equal(h.rooms.get(K('same')), stored);
  assert.equal(h.nodes.get(NK('node-A')), nonce);
  assert.equal(await first.refreshRoom('same', claim.leaseToken), true);
});

test('identity collision is rejected even when the channel is not allocated yet', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-A');
  await first.claimRoom('a');
  await assert.rejects(second.claimRoom('b'), /SFU_NODE_ID_CONFLICT/);
  assert.equal(h.rooms.has(K('b')), false);
});

test('a collided process cannot renew or resurrect an owned room', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-A');
  const a = await first.claimRoom('pulse');
  h.ttl.set(K('pulse'), 4);
  await assert.rejects(second.refreshRoom('pulse', a.leaseToken), /SFU_NODE_ID_CONFLICT/);
  assert.equal(h.ttl.get(K('pulse')), 4);
  assert.equal(await first.refreshRoom('pulse', a.leaseToken), true);
  assert.equal(h.ttl.get(K('pulse')), 3600);
});

test('one process may claim successive generations without changing its boot identity', async () => {
  const h = harness(); const first = h.load('node-A');
  const a = await first.claimRoom('rotation');
  const nonce = h.nodes.get(NK('node-A'));
  const b = await first.claimRoom('rotation');
  assert.notEqual(a.leaseToken, b.leaseToken);
  assert.equal(h.nodes.get(NK('node-A')), nonce);
  await first.releaseRoom('rotation', a.leaseToken);
  assert.equal(h.rooms.get(K('rotation')), b.leaseToken);
  await first.releaseRoom('rotation', b.leaseToken);
  assert.equal(h.rooms.has(K('rotation')), false);
});

test('different node identifiers can independently claim their rooms', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-B');
  assert.equal((await first.claimRoom('a')).owned, true);
  assert.equal((await second.claimRoom('b')).owned, true);
  assert.notEqual(h.nodes.get(NK('node-A')), h.nodes.get(NK('node-B')));
});

test('expired boot lease permits takeover with the same public node ID', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-A');
  await first.claimRoom('old');
  h.nodes.delete(NK('node-A')); // simulate expiry of a dead process's lease
  const claim = await second.claimRoom('new');
  assert.equal(claim.owned, true);
  assert.equal(h.rooms.get(K('new')), claim.leaseToken);
});

test('repeated refused claims never disturb the legitimate owner', async () => {
  const h = harness(); const first = h.load('node-A'); const second = h.load('node-A');
  const c = await first.claimRoom('original');
  for (let i = 0; i < 3; i++) await assert.rejects(second.claimRoom('original'), /SFU_NODE_ID_CONFLICT/);
  assert.equal(await first.getRoomOwner('original'), 'node-A');
  assert.equal(await first.refreshRoom('original', c.leaseToken), true);
  assert.equal(h.rooms.get(K('original')), c.leaseToken);
});
