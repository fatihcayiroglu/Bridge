import test from 'node:test';
import assert from 'node:assert/strict';
import { ControllerPassHostSession } from '../session.ts';

const target = Object.freeze({ processId: 431, processStarted: 'start-11', executablePath: 'C:/Games/TestGame.exe' });
const viewer = Object.freeze({ peerId: 'bob', streamId: 'stream_1' });
const env = { streamLive: true, foregroundTarget: target };
let currentTime;
let released;
let nextGrant;
let session;

function setup() {
  currentTime = 10_000;
  released = 0;
  nextGrant = 0;
  session = new ControllerPassHostSession({
    hostId: 'alice', streamId: 'stream_1', nowMs: () => currentTime,
    newGrantId: () => `grant_${++nextGrant}`, releaseAllInput: () => { released += 1; },
  });
}
function approve(ttl = 5_000) {
  session.request('req_1', viewer);
  return session.approve('alice', 'req_1', target, ttl);
}
function packet(grant, sequence = 1, input = { kind: 'key', code: 'KeyW', pressed: true }) {
  return { streamId: 'stream_1', controllerId: 'bob', grantId: grant.id, sequence, sentAtMs: currentTime, input };
}
function reason(decision) { return decision.accepted ? 'accepted' : decision.reason; }

test('deny by default; request alone never enables input', () => {
  setup();
  session.request('req_1', viewer);
  assert.equal(session.status, 'pending');
  assert.equal(reason(session.authorizeInput({ ...packet({ id: 'fake' }) }, viewer, env)), 'not_active');
  assert.equal(released, 0);
});

test('host explicitly approves; only the authenticated controller can send events', () => {
  setup();
  const grant = approve();
  assert.equal(grant.controllerId, 'bob');
  assert.equal(session.status, 'active');
  assert.deepEqual(session.authorizeInput(packet(grant), viewer, env), {
    accepted: true, input: { kind: 'key', code: 'KeyW', pressed: true },
  });
  assert.equal(reason(session.authorizeInput(packet(grant, 2), { peerId: 'mallory', streamId: 'stream_1' }, env)), 'wrong_controller');
  assert.equal(reason(session.authorizeInput({ ...packet(grant, 2), grantId: 'forged' }, viewer, env)), 'wrong_controller');
  assert.equal(reason(session.authorizeInput({ ...packet(grant, 2), streamId: 'other' }, viewer, env)), 'wrong_session');
  assert.equal(reason(session.authorizeInput(packet(grant, 2), viewer, env)), 'accepted');
});

test('viewer cannot self-approve, reject, pause, resume or revoke', () => {
  setup();
  session.request('req_1', viewer);
  assert.throws(() => session.approve('bob', 'req_1', target, 4000), /host/);
  assert.throws(() => session.reject('bob', 'req_1'), /host/);
  const grant = session.approve('alice', 'req_1', target, 4000);
  assert.throws(() => session.pause('bob'), /host/);
  assert.throws(() => session.resume('bob'), /host/);
  assert.throws(() => session.revoke('bob'), /host/);
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'accepted');
});

test('requests expire; reject/cancel and one-pending-request rules', () => {
  setup();
  session.request('req_1', viewer);
  assert.throws(() => session.request('req_2', { peerId: 'joe', streamId: 'stream_1' }), /pending/);
  assert.throws(() => session.reject('alice', 'wrong'), /matching/);
  session.reject('alice', 'req_1');
  session.request('req_2', viewer);
  currentTime += 30_000;
  assert.throws(() => session.approve('alice', 'req_2', target, 5000), /No valid pending/);
  session.request('req_3', viewer);
  assert.equal(session.status, 'pending');
});

test('prevent wrong-stream and host self-control request', () => {
  setup();
  assert.throws(() => session.request('a', { peerId: 'joe', streamId: 'foreign' }), /Wrong stream/);
  assert.throws(() => session.request('a', { peerId: 'alice', streamId: 'stream_1' }), /self-control/);
  assert.throws(() => session.request('bad!', viewer), /Invalid/);
});

test('reject invalid target and excessive or zero grant duration', () => {
  setup();
  session.request('req_1', viewer);
  assert.throws(() => session.approve('alice', 'req_1', { ...target, processId: -1 }, 4000), /target/);
  assert.throws(() => session.approve('alice', 'req_1', target, 0), /lifetime/);
  assert.throws(() => session.approve('alice', 'req_1', target, 300001), /lifetime/);
  assert.equal(session.status, 'pending');
});

test('release all remote input on pause, reject while paused, host resume and revoke', () => {
  setup();
  const grant = approve();
  session.pause('alice');
  assert.equal(released, 1);
  session.pause('alice');
  assert.equal(released, 1);
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'paused');
  session.resume('alice');
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'accepted');
  session.revoke('alice');
  assert.equal(released, 2);
  assert.equal(session.status, 'idle');
  assert.equal(reason(session.authorizeInput(packet(grant, 2), viewer, env)), 'not_active');
});

test('periodic sweep expires inactive grants and pending requests', () => {
  setup();
  session.request('req_1', viewer);
  currentTime += 30000;
  session.sweep();
  assert.equal(session.status, 'idle');
  const grant = approve(1000);
  currentTime += 1000;
  session.sweep();
  assert.equal(session.status, 'idle');
  assert.equal(released, 1);
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'not_active');
});

test('malformed packet or viewer cannot crash the host input gate', () => {
  setup();
  const grant = approve();
  assert.equal(reason(session.authorizeInput(null, viewer, env)), 'invalid_input');
  assert.equal(reason(session.authorizeInput(packet(grant), null, env)), 'wrong_session');
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, null)), 'stream_closed');
  assert.equal(session.status, 'closed');
});

test('hard expiry revokes and releases input', () => {
  setup();
  const grant = approve(1000);
  currentTime = grant.expiresAtMs;
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'expired');
  assert.equal(released, 1);
  assert.equal(session.status, 'idle');
});

test('stale and future packet timestamps fail closed', () => {
  setup();
  const grant = approve();
  assert.equal(reason(session.authorizeInput({ ...packet(grant), sentAtMs: currentTime - 751 }, viewer, env)), 'stale');
  assert.equal(reason(session.authorizeInput({ ...packet(grant), sentAtMs: currentTime + 201 }, viewer, env)), 'stale');
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'accepted');
});

test('out of order or duplicate sequence numbers cannot replay input', () => {
  setup();
  const grant = approve();
  assert.equal(reason(session.authorizeInput(packet(grant, 3), viewer, env)), 'accepted');
  assert.equal(reason(session.authorizeInput(packet(grant, 3), viewer, env)), 'replayed');
  assert.equal(reason(session.authorizeInput(packet(grant, 2), viewer, env)), 'replayed');
  assert.equal(reason(session.authorizeInput(packet(grant, 4), viewer, env)), 'accepted');
});

test('reject desktop escape shortcuts, malformed input and oversized movement', () => {
  setup();
  const grant = approve();
  let index = 10;
  for (const input of [
    { kind: 'key', code: 'MetaLeft', pressed: true },
    { kind: 'key', code: 'ControlLeft', pressed: true },
    { kind: 'key', code: 'Tab', pressed: true },
    { kind: 'mouse-move', dx: 100000, dy: 0 },
    { kind: 'key', code: 'KeyW', pressed: 'yes' },
    { kind: 'mouse-button', button: 'side', pressed: true },
    { kind: 'key', code: 'KeyW', pressed: true, clipboard: 'secret' },
    null,
    ['KeyW'],
  ]) {
    assert.equal(reason(session.authorizeInput(packet(grant, index++, input), viewer, env)), 'invalid_input');
  }
});

test('process identity change or focus loss revokes and releases input', () => {
  setup();
  const grant = approve();
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, { ...env, foregroundTarget: { ...target, processStarted: 'reused-pid' } })), 'target_changed');
  assert.equal(released, 1);
  const grant2 = approve();
  assert.equal(reason(session.authorizeInput(packet(grant2), viewer, { ...env, foregroundTarget: null })), 'target_changed');
  assert.equal(released, 2);
});

test('stream termination, disconnect and account switch release all input', () => {
  setup();
  const first = approve();
  session.onControllerDisconnected('unrelated');
  assert.equal(reason(session.authorizeInput(packet(first), viewer, env)), 'accepted');
  session.onControllerDisconnected('bob');
  assert.equal(released, 1);
  const second = approve();
  assert.equal(reason(session.authorizeInput(packet(second), viewer, { ...env, streamLive: false })), 'stream_closed');
  assert.equal(released, 2);
  assert.equal(session.status, 'closed');
  assert.throws(() => session.request('new', viewer), /not accepting/);
  session.close();
  assert.equal(released, 2);
});

test('hard rate limit per second and recovery after window passes', () => {
  setup();
  const grant = approve(5000);
  for (let index = 1; index <= 90; index++) {
    assert.equal(reason(session.authorizeInput(packet(grant, index), viewer, env)), 'accepted');
  }
  assert.equal(reason(session.authorizeInput(packet(grant, 91), viewer, env)), 'rate_limited');
  assert.equal(reason(session.authorizeInput(packet(grant, 91), viewer, env)), 'replayed');
  currentTime += 1001;
  assert.equal(reason(session.authorizeInput(packet(grant, 92), viewer, env)), 'accepted');
});

test('host cannot corrupt approved target via mutable argument', () => {
  setup();
  const mutable = { ...target };
  session.request('req_1', viewer);
  const grant = session.approve('alice', 'req_1', mutable, 5000);
  mutable.processId = 999;
  assert.equal(grant.target.processId, 431);
  assert.equal(reason(session.authorizeInput(packet(grant), viewer, env)), 'accepted');
});

test('release failure never leaves an active grant', () => {
  currentTime = 10000;
  let failedRelease = 0;
  const s = new ControllerPassHostSession({ hostId: 'alice', streamId: 'stream_1', nowMs: () => currentTime,
    newGrantId: () => 'unique', releaseAllInput: () => { failedRelease++; throw new Error('Native release unavailable'); } });
  s.request('req_1', viewer);
  s.approve('alice', 'req_1', target, 4000);
  assert.throws(() => s.revoke('alice'), /Native release unavailable/);
  assert.equal(s.status, 'idle');
  assert.equal(failedRelease, 1);
});
