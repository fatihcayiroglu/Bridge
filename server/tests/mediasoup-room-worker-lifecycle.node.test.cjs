// Production modules (workers.ts + rooms.ts) are transpiled unchanged and run
// together with isolated native-worker and registry fakes. No Jest dependency.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function harness() {
  const base = process.env.BRIDGE_SFU_SOURCE_ROOT || path.join(__dirname, '..');
  const registry = {
    NODE_LEASE_MS: 30000, NODE_HEARTBEAT_MS: 10000,
    claimed: [], released: [],
    async claimRoom(id) { this.claimed.push(id); return { owned: true, owner: 'local', leaseToken: 'fake-lease-' + this.claimed.length }; },
    async releaseRoom(id) { this.released.push(id); },
    async refreshRoom() { return true; },
  };
  const workers = [];
  function router() {
    const handlers = new Map();
    return {
      closed: false, rtpCapabilities: { codecs: [] },
      on(event, cb) { handlers.set(event, cb); },
      emitWorkerClose() { handlers.get('workerclose')?.(); },
      close() { this.closed = true; },
    };
  }
  function worker() {
    const handlers = new Map();
    const w = {
      closed: false, handlers,
      on(event, cb) { handlers.set(event, cb); },
      async createRouter() { return router(); },
      close() { this.closed = true; },
      die() { this.closed = true; handlers.get('died')?.(Error('worker died')); },
    };
    workers.push(w); return w;
  }
  const mediasoup = { async createWorker() { return worker(); } };
  const config = { numWorkers: 1, rtcMinPort: 40000, rtcMaxPort: 49999, mediaCodecs: [] };
  const logger = { warns: [], info() {}, warn(...args) { this.warns.push(args); }, error() {} };
  // The REAL shutdown drain (lib/shutdownDrain.ts), transpiled like the room modules.
  const drainFile = path.join(base, 'lib/shutdownDrain.ts');
  const drain = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(drainFile, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { module: { exports: drain }, exports: drain, Promise, Set }, { filename: drainFile });
  let sfu;
  const modules = {};
  function load(name) {
    if (modules[name]) return modules[name];
    const file = path.join(base, 'socket/handlers/mediasoup', name + '.ts');
    const source = fs.readFileSync(file, 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText;
    const exports = {};
    const requireExternal = (id) => {
      if (id === 'mediasoup') return mediasoup;
      if (id === './workers') return sfu || load('workers');
      if (id === './config') return { config };
      // Pure module (which codecs everyone in a room receives): loaded for real, like workers.
      if (id === './codecs') return load('codecs');
      if (id.endsWith('/logger')) return { __esModule: true, default: logger };
      if (id.endsWith('/routineMediaLog')) return { logRoutineMediaInfo() {} };
      if (id.endsWith('/sfuRegistry')) return registry;
      if (id.endsWith('/envNumbers')) return { envSafeInt(_name, fallback) { return fallback; } };
      if (id.endsWith('/shutdownDrain')) return drain;
      throw Error('unexpected external dependency: ' + id);
    };
    vm.runInNewContext(js, {
      module: { exports }, exports, require: requireExternal,
      process: { env: { NODE_ENV: 'test' } },
      setTimeout, clearTimeout, setInterval, clearInterval, Date, Map, Error, Promise,
    }, { filename: file });
    modules[name] = exports;
    return exports;
  }
  sfu = load('workers');
  const rooms = load('rooms');
  return {
    sfu, rooms, registry, workers, router, drain, logger,
    async init() { assert.equal(await sfu.initMediasoup(mediasoup, undefined, 1), true); return workers[0]; },
    dispose() { rooms._resetRoomsForTest(); sfu._resetWorkersForTest(); },
  };
}

async function deferredRoom(h, channel) {
  const w = h.workers[0];
  let complete;
  w.createRouter = () => new Promise(resolve => { complete = resolve; });
  const request = h.rooms.getOrCreateRoom(channel);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof complete, 'function');
  return { request, complete, oldWorker: w };
}

test('worker dies during createRouter: no dead room publication or leaked ownership', async t => {
  const h = harness(); t.after(() => h.dispose());
  const w = await h.init();
  const { request, complete } = await deferredRoom(h, 'channel-a');
  const r = h.router();
  w.die(); complete(r);
  await assert.rejects(request, /worker|SFU|router|unavailable|changed/i);
  assert.equal(r.closed, true, 'router allocated on a dead worker must close');
  assert.equal(h.rooms.sfuRooms.has('channel-a'), false);
  assert.equal(h.sfu.getWorkerLoad(0), 0);
  assert.deepEqual(h.registry.released, ['channel-a']);
});

test('worker identity is changed during createRouter: do not publish stale router', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const { request, complete } = await deferredRoom(h, 'channel-b');
  const r = h.router();
  h.sfu.sfuWorkers[0] = { closed: false, close() {}, on() {} };
  complete(r);
  await assert.rejects(request, /worker|SFU|router|unavailable|changed/i);
  assert.equal(r.closed, true);
  assert.equal(h.rooms.sfuRooms.has('channel-b'), false);
  assert.deepEqual(h.registry.released, ['channel-b']);
});

test('workerclose from cleaned old room does not release a new room lease or decrement its load', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const old = await h.rooms.getOrCreateRoom('same');
  h.rooms.cleanupRoom('same');
  const current = await h.rooms.getOrCreateRoom('same');
  const before = h.registry.released.length;
  assert.equal(h.sfu.getWorkerLoad(0), 1);
  old.router.emitWorkerClose();
  assert.equal(h.registry.released.length, before, 'late event must not release new room');
  assert.equal(h.sfu.getWorkerLoad(0), 1, 'late event must not decrement new room');
  assert.equal(h.rooms.sfuRooms.get('same'), current);
});

test('workerclose delivered twice removes and releases room only once', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const old = await h.rooms.getOrCreateRoom('one');
  old.router.emitWorkerClose(); old.router.emitWorkerClose();
  assert.equal(h.rooms.sfuRooms.has('one'), false);
  assert.deepEqual(h.registry.released, ['one']);
  assert.equal(h.sfu.getWorkerLoad(0), 0);
});

test('normal workerclose removes its peers and frees room ownership', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const room = await h.rooms.getOrCreateRoom('occupied');
  const peer = { producers: new Map(), consumers: new Map(), sendTransport: null, recvTransport: null };
  room.peers.set('sock', peer);
  h.rooms.sfuPeers.set('sock', peer);
  room.router.emitWorkerClose();
  assert.equal(h.rooms.sfuRooms.has('occupied'), false);
  assert.equal(h.rooms.sfuPeers.has('sock'), false);
  assert.deepEqual(h.registry.released, ['occupied']);
  assert.equal(h.sfu.getWorkerLoad(0), 0);
});

test('cleanup with synchronous workerclose releases once', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const room = await h.rooms.getOrCreateRoom('sync-close');
  const oldClose = room.router.close.bind(room.router);
  room.router.close = () => { oldClose(); room.router.emitWorkerClose(); };
  h.rooms.cleanupRoom('sync-close');
  assert.deepEqual(h.registry.released, ['sync-close']);
  assert.equal(h.sfu.getWorkerLoad(0), 0);
  assert.equal(h.rooms.sfuRooms.has('sync-close'), false);
});


test('administratively closed worker without died event cannot receive a room', async t => {
  const h = harness(); t.after(() => h.dispose());
  const w = await h.init();
  w.close();
  assert.equal(h.sfu.isSFUReady(), false);
  assert.throws(() => h.sfu.getNextWorkerWithIndex(), /Tüm worker|kullanılabilir|hazır/i);
});

test('router close throwing does not leave a ghost room or strand its lease', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const room = await h.rooms.getOrCreateRoom('throw-close');
  room.router.close = () => { throw Error('native router is already closed'); };
  assert.doesNotThrow(() => h.rooms.cleanupRoom('throw-close'));
  assert.equal(h.rooms.sfuRooms.has('throw-close'), false);
  assert.deepEqual(h.registry.released, ['throw-close']);
  assert.equal(h.sfu.getWorkerLoad(0), 0);
});


// ── MEDIA-11 FO-04: room ownership must be handed back BEFORE a graceful shutdown exits ──
function gatedRelease(h) {
  const gate = {};
  h.registry.releaseRoom = function (id) {
    this.released.push(id);
    return new Promise((resolve, reject) => { gate.resolve = resolve; gate.reject = reject; });
  };
  return gate;
}

test('FO-04: the workerclose (SIGTERM) ownership release is awaited by the shutdown drain', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const room = await h.rooms.getOrCreateRoom('fo04-workerclose');
  const gate = gatedRelease(h);
  room.router.emitWorkerClose();                      // mediasoup's own SIGTERM handler closed the worker
  assert.equal(h.drain.pendingShutdownWork(), 1, 'the release must be registered with the shutdown drain');
  let drained = false;
  const d = h.drain.drainShutdownWork().then(() => { drained = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(drained, false, 'shutdown must not finish while the Redis ownership release is in flight');
  gate.resolve();
  await d;
  assert.equal(drained, true);
  assert.deepEqual(h.registry.released, ['fo04-workerclose']);
  assert.equal(h.drain.pendingShutdownWork(), 0);
});

test('FO-04: the cleanupRoom ownership release is awaited by the shutdown drain', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  await h.rooms.getOrCreateRoom('fo04-cleanup');
  const gate = gatedRelease(h);
  h.rooms.cleanupRoom('fo04-cleanup');
  assert.equal(h.drain.pendingShutdownWork(), 1);
  let drained = false;
  const d = h.drain.drainShutdownWork().then(() => { drained = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(drained, false);
  gate.resolve();
  await d;
  assert.equal(drained, true);
});

test('FO-04: a failed ownership release is logged and never blocks or crashes the shutdown drain', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const room = await h.rooms.getOrCreateRoom('fo04-failed');
  const gate = gatedRelease(h);
  room.router.emitWorkerClose();
  gate.reject(Error('redis unavailable'));
  await h.drain.drainShutdownWork();                  // resolves; the rejection was handled
  assert.equal(h.drain.pendingShutdownWork(), 0);
  assert.ok(h.logger.warns.some(([fields]) => fields && fields.event === 'sfu.registry.release_failed'),
    'the failed release must be logged, not swallowed');
});

test('FO-04: a late workerclose of an already-replaced room registers no release work', async t => {
  const h = harness(); t.after(() => h.dispose());
  await h.init();
  const old = await h.rooms.getOrCreateRoom('fo04-same');
  h.rooms.cleanupRoom('fo04-same');
  await h.drain.drainShutdownWork();
  await h.rooms.getOrCreateRoom('fo04-same');
  const before = h.drain.pendingShutdownWork();
  old.router.emitWorkerClose();
  assert.equal(h.drain.pendingShutdownWork(), before, 'a stale event must not release (or track) the new room lease');
});
