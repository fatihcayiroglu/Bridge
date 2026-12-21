// Standalone production-code regression tests, runnable without mediasoup,
// PostgreSQL, Chromium or Jest. Requires the project's TypeScript dev dependency.
//   cd server && node --test tests/mediasoup-worker-crash-quarantine.node.test.cjs
// This transpiles the REAL workers.ts and stubs only its external dependencies.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function createHarness() {
  const sourcePath = process.env.BRIDGE_SFU_SOURCE || path.join(__dirname, '../socket/handlers/mediasoup/workers.ts');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
  const timers = new Map();
  let clock = 0;
  let serial = 0;
  const timeout = (cb, delay) => {
    const id = ++serial;
    timers.set(id, { cb, at: clock + delay });
    return { id, unref() {} };
  };
  const interval = (cb, delay) => {
    const handle = timeout(cb, delay);
    timers.get(handle.id).repeatMs = delay;
    return handle;
  };
  const clear = (timer) => { if (timer) timers.delete(timer.id); };
  const advance = async (ms) => {
    clock += ms;
    for (let attempts = 0; attempts < 30; attempts++) {
      const due = [...timers].filter(([, timer]) => timer.at <= clock);
      if (due.length === 0) break;
      for (const [id, timer] of due) {
        timers.delete(id);
        if (timer.repeatMs) {
          timer.at += timer.repeatMs;
          timers.set(id, timer);
        }
        await timer.cb();
        await Promise.resolve();
      }
    }
    await Promise.resolve(); await Promise.resolve();
  };
  const made = [];
  let failNext = false;
  let createWorkerCalled = 0;
  const createWorker = async () => {
    createWorkerCalled++;
    if (failNext) { failNext = false; throw Error('synthetic createWorker failure'); }
    const worker = {
      handlers: new Map(), closed: false,
      on(name, cb) { this.handlers.set(name, cb); },
      close() { this.closed = true; },
      createRouter: async () => ({}),
      die() { this.handlers.get('died')?.(Error('synthetic worker death')); },
    };
    made.push(worker);
    return worker;
  };
  const exports = {};
  const requireExternal = (id) => {
    if (id === 'mediasoup') return { createWorker };
    if (id.endsWith('/logger')) return { __esModule: true,
      default: { info() {}, warn() {}, error() {} } };
    if (id === './config') return { config: { numWorkers: 1, rtcMinPort: 40000, rtcMaxPort: 49999 } };
    if (id.endsWith('/envNumbers')) return { envSafeInt(_key, def) { return def; } };
    throw Error(`unexpected import ${id}`);
  };
  vm.runInNewContext(js, {
    module: { exports }, exports, require: requireExternal, process: { env: { NODE_ENV: 'test' } },
    setTimeout: timeout, clearTimeout: clear, setInterval: interval, clearInterval: clear,
  }, { filename: 'workers.ts' });
  const sfu = exports;
  const module = { createWorker };
  return { sfu, module, made, advance, failNextCreate() { failNext = true; },
    get calls() { return createWorkerCalled; }, resetTimers() { timers.clear(); } };
}

test('crash immediately quarantines the only worker before the retry delay', async () => {
  const h = createHarness(); const { sfu } = h;
  assert.equal(await sfu.initMediasoup(h.module, undefined, 1), true);
  const dead = sfu.sfuWorkers[0]; dead.die();
  assert.equal(sfu.isSFUReady(), false);
  assert.throws(() => sfu.getNextWorkerWithIndex(), /Tüm worker/);
  assert.equal(h.calls, 1);
  await h.advance(2000);
  assert.equal(sfu.isSFUReady(), true);
  assert.notEqual(sfu.sfuWorkers[0], dead);
});

test('surviving worker receives new rooms while a peer worker is dead', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 2);
  const alive = sfu.sfuWorkers[1]; sfu.sfuWorkers[0].die();
  for (let i = 0; i < 5; i++) assert.equal(sfu.getNextWorkerWithIndex().worker, alive);
  assert.equal(sfu.isSFUReady(), true);
});

test('restart failure leaves dead worker blocked and schedules a bounded retry', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 1);
  const dead = sfu.sfuWorkers[0]; h.failNextCreate(); dead.die();
  await h.advance(2000);
  assert.equal(sfu.isSFUReady(), false);
  assert.throws(() => sfu.getNextWorkerWithIndex(), /Tüm worker/);
  await h.advance(3999);
  assert.equal(sfu.isSFUReady(), false);
  await h.advance(1);
  assert.equal(sfu.isSFUReady(), true);
  assert.notEqual(sfu.sfuWorkers[0], dead);
});

test('duplicate death and stale callbacks cannot trigger another restart', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 1);
  const dead = sfu.sfuWorkers[0]; dead.die(); dead.die();
  await h.advance(2000);
  const replacement = sfu.sfuWorkers[0]; dead.die();
  await h.advance(4000);
  assert.equal(sfu.sfuWorkers[0], replacement);
  assert.equal(h.calls, 2);
});

test('active room indices remain stable when a lower-index worker is idle', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 2);
  const first = sfu.sfuWorkers[0];
  const activeLast = sfu.sfuWorkers[1];
  // The live room stores _workerIndex=1 in rooms.ts. A splice at zero would
  // move this worker to slot 0 without updating the existing room's index.
  sfu.incrementWorkerLoad(1);
  await h.advance(30000);
  assert.equal(sfu.sfuWorkers.length, 2, 'must not reindex an active room');
  assert.equal(sfu.sfuWorkers[0], first);
  assert.equal(sfu.sfuWorkers[1], activeLast);
  assert.equal(sfu.getWorkerLoad(1), 1);
  assert.equal(first.closed, false);
  assert.equal(activeLast.closed, false);
  // Once the room is genuinely released, the trailing idle worker can close.
  sfu.decrementWorkerLoad(1);
  await h.advance(30000);
  assert.equal(sfu.sfuWorkers.length, 1);
  assert.equal(sfu.sfuWorkers[0], first);
  assert.equal(activeLast.closed, true);
  assert.equal(sfu.getWorkerLoad(0), 0);
  first.die();
  assert.equal(sfu.isSFUReady(), false);
  await h.advance(2000);
  assert.equal(sfu.isSFUReady(), true);
  assert.notEqual(sfu.sfuWorkers[0], first);
});

test('three-worker scale-down never shifts a live room on the final worker', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 3);
  const last = sfu.sfuWorkers[2];
  sfu.incrementWorkerLoad(2);
  await h.advance(30000);
  assert.equal(sfu.sfuWorkers.length, 3);
  assert.equal(sfu.sfuWorkers[2], last);
  assert.equal(sfu.getWorkerLoad(2), 1);
});

test('failed initial pool creation closes prior workers and does not advertise readiness', async () => {
  const h = createHarness(); const { sfu } = h;
  const create = h.module.createWorker;
  let attempt = 0;
  h.module.createWorker = async (...args) => {
    if (++attempt === 2) throw Error('second worker failed');
    return create(...args);
  };
  assert.equal(await sfu.initMediasoup(h.module, undefined, 2), false);
  assert.equal(attempt, 2);
  assert.equal(h.made[0].closed, true, 'partially started native worker must be closed');
  assert.equal(sfu.sfuWorkers.length, 0);
  assert.equal(sfu.isSFUReady(), false);
  assert.throws(() => sfu.getNextWorkerWithIndex(), /henüz hazır/);
});

test('repeated initialization does not leak extra native workers', async () => {
  const h = createHarness(); const { sfu } = h;
  assert.equal(await sfu.initMediasoup(h.module, undefined, 1), true);
  const original = sfu.sfuWorkers[0];
  assert.equal(await sfu.initMediasoup(h.module, undefined, 1), false);
  assert.equal(sfu.sfuWorkers.length, 1);
  assert.equal(sfu.sfuWorkers[0], original);
  assert.equal(h.calls, 1);
});

test('parallel initializations never publish half-built worker pools', async () => {
  const h = createHarness(); const { sfu } = h;
  let finish;
  h.module.createWorker = () => new Promise(resolve => { finish = resolve; });
  const first = sfu.initMediasoup(h.module, undefined, 1);
  assert.equal(sfu.isSFUReady(), false);
  assert.throws(() => sfu.getNextWorkerWithIndex(), /hazır|başlatıl/);
  assert.equal(await sfu.initMediasoup(h.module, undefined, 1), false);
  const worker = { on() {}, close() { this.closed = true; }, createRouter: async () => ({}) };
  finish(worker);
  assert.equal(await first, true);
  assert.equal(sfu.sfuWorkers.length, 1);
  assert.equal(sfu.sfuWorkers[0], worker);
});

test('scaling does not reshuffle slots during a pending worker replacement', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 2);
  sfu.sfuWorkers[1].die();
  await h.advance(1000);
  // A normal idle pool would scale down at this tick. Quarantined slot
  // indexes must remain stable until the replacement completes.
  await h.advance(29000);
  assert.equal(sfu.sfuWorkers.length, 2);
  assert.equal(sfu.isSFUReady(), true);
});

test('an obsolete async replacement is closed rather than published after reset', async () => {
  const h = createHarness(); const { sfu } = h;
  await sfu.initMediasoup(h.module, undefined, 1);
  const dead = sfu.sfuWorkers[0];
  let finish;
  h.module.createWorker = () => new Promise(resolve => { finish = resolve; });
  // The workers.ts module captured `createWorker` through the supplied mediasoup object.
  dead.die();
  await h.advance(2000);
  sfu._resetWorkersForTest();
  const late = { on() {}, close() { this.closed = true; }, closed: false };
  finish(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sfu.isSFUReady(), false);
  assert.equal(sfu.sfuWorkers.length, 0);
  assert.equal(late.closed, true);
});

test('invalid worker counts do not allocate or advertise a partial SFU', async () => {
  for (const count of [0, -1, 1.5, 9]) {
    const h = createHarness(); const { sfu } = h;
    assert.equal(await sfu.initMediasoup(h.module, undefined, count), false);
    assert.equal(h.calls, 0);
    assert.equal(sfu.sfuWorkers.length, 0);
    assert.equal(sfu.isSFUReady(), false);
  }
});

test('a failed initial pool can be retried cleanly', async () => {
  const h = createHarness(); const { sfu } = h;
  const originalCreate = h.module.createWorker;
  let calls = 0;
  h.module.createWorker = async () => {
    if (++calls === 2) throw Error('transient second-worker failure');
    return originalCreate();
  };
  assert.equal(await sfu.initMediasoup(h.module, undefined, 2), false);
  assert.equal(sfu.sfuWorkers.length, 0);
  assert.equal(h.made[0].closed, true);
  h.module.createWorker = originalCreate;
  assert.equal(await sfu.initMediasoup(h.module, undefined, 2), true);
  assert.equal(sfu.sfuWorkers.length, 2);
  assert.equal(sfu.isSFUReady(), true);
});
