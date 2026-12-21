// Native offline tests of the actual sync owner, with controlled encrypted-log
// and socket boundaries. No real account, network, IndexedDB or browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
const sourceUrl = process.env.BRIDGE_OPERATION_SYNC_TEST_SOURCE
  ? pathToFileURL(process.env.BRIDGE_OPERATION_SYNC_TEST_SOURCE)
  : new URL('../js/core/local-first/message-operation-sync.ts', import.meta.url);
const original = readFileSync(sourceUrl, 'utf8');
console.log('production message-operation-sync SHA256=' + createHash('sha256').update(original).digest('hex'));
let code = stripTypeScriptTypes(original, { mode: 'strip' });
assert.deepEqual([...code.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"];\s*/gm)].map(m => m[1]),
  ['../bridge-registry.ts', '../logger.ts', './operation-runtime.ts']);
code = code.replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\s*/gm, '').replace(/^export /gm, '');
function deferred() { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; }
async function until(fn) { for (let i = 0; i < 30 && !fn(); i++) await new Promise(r => setImmediate(r)); assert.ok(fn(), 'controlled boundary reached'); }
async function settle() { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); }
function fixture(options = {}) {
  let user = 'account-a', connected = true, nextTimer = 0;
  const rows = new Map(), calls = [], events = [], emitted = [], timers = new Map(), warnings = [];
  const key = (u, id) => u + '/' + id;
  // Same desired-state collapse the real EncryptedOperationLog.enqueue applies:
  // a fresh operation supersedes queued predecessors of the same desired key.
  const desiredKey = r => r.kind + '|' + r.channelId + '|' + r.targetId
    + (r.kind === 'reaction-state' ? '|' + r.payload.emoji : '');
  const copy = v => v == null ? v : structuredClone(v);
  const record = (type, userId, opId, state) => { const call = { type, userId, opId, state }; calls.push(call); return call; };
  const socket = { emit(event, payload) { emitted.push({ user, event, payload }); } };
  const context = vm.createContext({
    Promise, Map, Set, String, Number, Error, Date, Math,
    BridgeRegistry: { call(name) { return name === 'getMe' ? (user ? { _id: user } : null) : connected; }, get() { return socket; } },
    createLogger: () => ({ warn(...args) { warnings.push(args); } }),
    document: { dispatchEvent(e) { events.push({ type: e.type, detail: e.detail }); } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, () => { timers.delete(id); fn(); }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async enqueueLocalFirstOperation(input) {
      const call = record('enqueue', input.userId, input.opId); await options.enqueue?.(call);
      const candidateKey = desiredKey(input);
      for (const row of rows.values()) {
        if (row.userId === input.userId && row.opId !== input.opId
          && row.state === 'queued' && desiredKey(row) === candidateKey) {
          Object.assign(row, { state: 'superseded', supersededBy: input.opId });
        }
      }
      const row = { ...input, state: 'queued', attempts: 0 }; rows.set(key(input.userId, input.opId), row); return copy(row);
    },
    async getLocalFirstOperation(u, id) {
      const row = copy(rows.get(key(u, id)) ?? null), call = record('get', u, id); await options.get?.(call); return row;
    },
    async listActiveLocalFirstOperations(u) {
      const list = [...rows.values()].filter(r => r.userId === u && ['queued', 'sending'].includes(r.state)).map(copy);
      const call = record('list', u); await options.list?.(call); return list;
    },
    async transitionLocalFirstOperation(u, id, state, patch = {}) {
      const call = record('transition', u, id, state); await options.transition?.(call);
      const row = rows.get(key(u, id)); if (!row) throw Error('synthetic missing operation');
      Object.assign(row, { state }, patch); if (patch.incrementAttempts) row.attempts++;
      return copy(row);
    },
    async compactLocalFirstOperations(u) { record('compact', u); },
    closeLocalFirstOperationRuntime(u) { record('close', u); },
    resetLocalFirstOperationRuntimeForTests() {},
  });
  vm.runInContext(code + '\nglobalThis.api={resolveMessageOperation,rejectMessageOperation,replayMessageOperations,queueDeleteMessageOperation,handleMessageOperationSocketDisconnected,closeMessageOperationSync};', context);
  return { api: context.api, rows, calls, events, emitted, timers, warnings,
    user(value) { user = value; },
    connected(value) { connected = value; },
    seed(u = 'account-a', id = 'op', state = 'sending') {
      rows.set(key(u, id), { userId: u, opId: id, state, attempts: state === 'sending' ? 1 : 0, kind: 'delete-message', channelId: 'channel', targetId: id, payload: {} });
    },
    row(u = 'account-a', id = 'op') { return rows.get(key(u, id)); },
  };
}

for (const method of ['resolveMessageOperation', 'rejectMessageOperation']) {
  for (const replacement of ['account-a', 'account-b']) test(method + ': logout during lookup prevents a new retired-account transition (' + replacement + ')', async () => {
    const gate = deferred(); const h = fixture({ get: () => gate.promise }); h.seed();
    const pending = h.api[method]('op', 'FORBIDDEN'); await until(() => h.calls.some(c => c.type === 'get'));
    h.api.closeMessageOperationSync(); h.user(replacement); gate.resolve(); await pending; await settle();
    assert.equal(h.calls.filter(c => c.type === 'transition').length, 0);
    assert.equal(h.events.length, 0); assert.equal(h.calls.filter(c => c.type === 'compact').length, 0);
  });
  test(method + ': an accepted verdict completing after logout has no stale UI or replay effects', async () => {
    const gate = deferred(); const h = fixture({ transition: () => gate.promise }); h.seed();
    const pending = h.api[method]('op', 'FORBIDDEN'); await until(() => h.calls.some(c => c.type === 'transition'));
    h.api.closeMessageOperationSync(); h.user('account-b'); gate.resolve(); await pending; await settle();
    assert.equal(h.calls.filter(c => c.type === 'transition').length, 1, 'accepted durable write may settle');
    assert.equal(h.events.length, 0); assert.equal(h.calls.filter(c => c.type === 'compact').length, 0);
    assert.equal(h.calls.filter(c => c.type === 'list').length, 0, 'old verdict cannot initiate a new-account replay');
  });
}
test('account replacement during an ACK lookup is fenced even before explicit close', async () => {
  const gate = deferred(); const h = fixture({ get: () => gate.promise }); h.seed();
  const pending = h.api.resolveMessageOperation('op'); await until(() => h.calls.length === 1);
  h.user('account-b'); gate.resolve(); await pending; await settle();
  assert.equal(h.events.length, 0); assert.equal(h.calls.filter(c => c.type === 'transition').length, 0);
});
test('disconnect snapshot finishing after logout cannot reopen the retired account', async () => {
  const gate = deferred(); const h = fixture({ list: () => gate.promise }); h.seed();
  const pending = h.api.handleMessageOperationSocketDisconnected(); await until(() => h.calls.length === 1);
  h.api.closeMessageOperationSync(); h.user('account-b'); gate.resolve(); await pending;
  assert.equal(h.calls.filter(c => c.type === 'transition').length, 0); assert.equal(h.events.length, 0);
});
for (const method of ['handleMessageOperationSocketDisconnected', 'replayMessageOperations']) {
  test(method + ': retirement during requeue stops stale events and later rows', async () => {
    const gate = deferred(); const h = fixture({ transition: () => gate.promise }); h.seed(); h.seed('account-a', 'op2');
    const pending = h.api[method](true); await until(() => h.calls.some(c => c.type === 'transition'));
    h.api.closeMessageOperationSync(); h.user('account-b'); gate.resolve(); await pending;
    assert.equal(h.calls.filter(c => c.type === 'transition').length, 1); assert.equal(h.events.length, 0); assert.equal(h.emitted.length, 0);
  });
}
test('a timeout write finishing after logout cannot publish a stale timeout', async () => {
  let gated = false; const gate = deferred();
  const h = fixture({ transition: c => gated && c.state === 'queued' ? gate.promise : undefined });
  await h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  gated = true; h.events.length = 0; [...h.timers.values()][0]();
  await until(() => h.calls.filter(c => c.type === 'transition').length === 2);
  h.api.closeMessageOperationSync(); h.user('account-b'); gate.resolve(); await settle();
  assert.equal(h.events.length, 0); assert.equal(h.timers.size, 0);
});
test('an old replay completion cannot clear the new session single-flight promise', async () => {
  const oldGate = deferred(), newGate = deferred();
  const h = fixture({ list: c => c.userId === 'account-a' ? oldGate.promise : newGate.promise });
  const old = h.api.replayMessageOperations(); await until(() => h.calls.length === 1);
  h.api.closeMessageOperationSync(); h.user('account-b');
  const current = h.api.replayMessageOperations(); await until(() => h.calls.length === 3);
  oldGate.resolve(); await old;
  const same = h.api.replayMessageOperations(); const ownsPromise = same === current;
  newGate.resolve(); await Promise.all([current, same]);
  assert.equal(ownsPromise, true); assert.equal(h.calls.filter(c => c.type === 'list' && c.userId === 'account-b').length, 1);
});
test('an enqueue accepted before logout cannot launch a replay for the new account', async () => {
  const gate = deferred(); const h = fixture({ enqueue: () => gate.promise });
  const pending = h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  await until(() => h.calls.length === 1); h.api.closeMessageOperationSync(); h.user('account-b');
  gate.resolve(); const result = await pending;
  assert.equal(result.dispatched, false); assert.equal(h.calls.filter(c => c.type === 'list').length, 0); assert.equal(h.events.length, 0);
});
test('a queue caller waiting on replay cannot read the retired runtime after logout', async () => {
  const gate = deferred(); const h = fixture({ list: () => gate.promise });
  const pending = h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  await until(() => h.calls.some(c => c.type === 'list')); h.api.closeMessageOperationSync(); h.user('account-b');
  gate.resolve(); const result = await pending;
  assert.equal(result.dispatched, false); assert.equal(h.calls.filter(c => c.type === 'get').length, 0);
  assert.equal(h.calls.filter(c => c.type === 'list' && c.userId === 'account-b').length, 0);
});
test('a queue lookup completing after logout cannot launch a new-account second pass', async () => {
  const gate = deferred(); const h = fixture({ get: () => gate.promise }); h.connected(false);
  const pending = h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  await until(() => h.calls.some(c => c.type === 'get')); h.api.closeMessageOperationSync(); h.user('account-b'); h.connected(true);
  gate.resolve(); const result = await pending;
  assert.equal(result.dispatched, false); assert.equal(h.calls.filter(c => c.type === 'list').length, 0);
});
test('ordinary ACK is terminal and lifecycle events contain identity only', async () => {
  const h = fixture(); h.seed(); await h.api.resolveMessageOperation('op'); await settle();
  assert.equal(h.row().state, 'applied'); const applied = h.events.find(e => e.type.endsWith('applied'));
  assert.deepEqual(Object.keys(applied.detail).sort(), ['channelId', 'kind', 'opId', 'targetId']);
  const before = h.events.length; await h.api.rejectMessageOperation('op', 'FORBIDDEN'); assert.equal(h.events.length, before);
});
test('real rejection retains the server code and cannot be resurrected by an ACK', async () => {
  const h = fixture(); h.seed(); await h.api.rejectMessageOperation('op', 'FORBIDDEN'); await settle();
  assert.equal(h.row().state, 'rejected'); assert.equal(h.row().lastError, 'FORBIDDEN');
  await h.api.resolveMessageOperation('op'); assert.equal(h.row().state, 'rejected');
});
test('same-session timeout and disconnect still requeue and report actual outcomes', async () => {
  const h = fixture(); await h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  [...h.timers.values()][0](); await settle(); assert.ok(h.events.some(e => e.type.endsWith('timeout')));
  await h.api.handleMessageOperationSocketDisconnected(); assert.equal(h.row().state, 'queued'); assert.ok(h.events.some(e => e.type.endsWith('queued')));
  h.api.closeMessageOperationSync();
});
test('a tracked ACK with temporarily quiet getMe still belongs to its original account', async () => {
  const h = fixture(); await h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  h.user(null); await h.api.resolveMessageOperation('op'); await settle(); assert.equal(h.row().state, 'applied');
});
test('an ACK timeout while the socket stays connected must not strand the desired-state key', async () => {
  // Measured defect: the timeout used to leave the row in "sending" while the
  // connection stayed up. runReplay treats every "sending" row as occupying its
  // desired-state key, so the retry the timeout UI invites ("tekrar
  // deneyebilirsin") was enqueued but could never dispatch behind the stranded
  // row until a full disconnect/reconnect cycle happened.
  const h = fixture();
  await h.api.queueDeleteMessageOperation({ opId: 'op', channelId: 'channel', messageId: 'message' });
  assert.equal(h.row().state, 'sending');

  // The confirmation is lost while the connection itself stays up.
  [...h.timers.values()][0]();
  await settle();

  // The timed-out operation must leave the in-flight state and stay durable.
  assert.equal(h.row().state, 'queued', 'timed-out operation must become replayable');
  assert.equal(h.row().lastError, 'ack-timeout');
  assert.ok(h.events.some(e => e.type.endsWith('timeout')), 'timeout is still reported');

  // The user's retry (same desired key, fresh nonce) must actually dispatch.
  const retried = await h.api.queueDeleteMessageOperation({ opId: 'op-retry', channelId: 'channel', messageId: 'message' });
  assert.equal(retried.dispatched, true, 'same-key retry must dispatch after the timeout');
  assert.ok(h.emitted.some(e => e.payload.clientNonce === 'op-retry'), 'retry must be emitted');
  assert.equal(h.row('account-a', 'op-retry').state, 'sending');
  h.api.closeMessageOperationSync();
});
