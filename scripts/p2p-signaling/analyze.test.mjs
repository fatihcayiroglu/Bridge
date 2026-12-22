// Tests for the P2P signaling-measurement tooling. These prove the TOOLING only:
// every run fixture below is SYNTHETIC and labelled so. Nothing here is a
// measurement; the real runs need external STUN/TURN and 25 clients.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { verdict, computeResults, loadRun, prerequisiteProblems, BUCKET_MAX } from './analyze.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');
const requireServer = createRequire(path.join(ROOT, 'server/package.json'));
const requireRoot = createRequire(path.join(ROOT, 'package.json'));
const TAP = fs.readFileSync(path.join(here, 'socket-tap.js'), 'utf8');

test('socket-tap records direction, event and peer through a REAL Socket.IO server/client, never the payload', async () => {
  const { Server } = requireServer('socket.io');
  const { io: realIo } = requireRoot('socket.io-client');
  const server = new Server(0, { cors: { origin: '*' } });
  const port = server.httpServer ? server.httpServer.address().port : server.engine.httpServer?.address().port;
  server.on('connection', (s) => {
    s.on('webrtc:offer', (p) => s.emit('webrtc:answer', { fromSocketId: 'peer-B', answer: { sdp: 'SECRET-SDP-ANSWER' } }));
    s.on('webrtc:ice-candidate', () => s.emit('webrtc:ice-candidate', { fromSocketId: 'peer-B', candidate: { candidate: 'candidate:SECRET 1 udp 203.0.113.9' } }));
  });
  const window = {};
  vm.runInNewContext(TAP, { window, Date, WeakSet, Set, Object });
  window.io = realIo; // the app's classic script assigns window.io after the init script
  const sock = window.io(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true });
  try {
    await new Promise((resolve, reject) => { sock.on('connect', resolve); sock.on('connect_error', reject); });
    const got = new Promise((resolve) => { let n = 0; sock.onAny(() => { if (++n === 2) resolve(); }); });
    sock.emit('webrtc:offer', { targetSocketId: 'peer-B', offer: { sdp: 'SECRET-SDP-OFFER' }, channelId: 'c1' });
    sock.emit('webrtc:ice-candidate', { targetSocketId: 'peer-B', candidate: { candidate: 'candidate:SECRET 1 udp 198.51.100.7' } });
    sock.emit('unrelated:event', { secret: 'x' });
    await got;
    // Records come from the vm realm; compare their JSON form.
    const recs = JSON.parse(JSON.stringify(window.__p2pSig.drain()));
    const sigs = recs.filter((r) => r.dir).map(({ dir, event, peer }) => ({ dir, event, peer }));
    assert.deepEqual(sigs, [
      { dir: 'tx', event: 'webrtc:offer', peer: 'peer-B' },
      { dir: 'tx', event: 'webrtc:ice-candidate', peer: 'peer-B' },
      { dir: 'rx', event: 'webrtc:answer', peer: 'peer-B' },
      { dir: 'rx', event: 'webrtc:ice-candidate', peer: 'peer-B' },
    ]);
    assert.ok(recs.some((r) => r.ev === 'socket-connect'));
    assert.doesNotMatch(JSON.stringify(recs), /SECRET|203\.0\.113|198\.51\.100|unrelated/);
    assert.equal(window.__p2pSig.records.length, 0, 'drain() clears');
  } finally {
    sock.close();
    await new Promise((r) => server.close(r));
  }
});

test('socket-tap reports a client without onAny instead of silently recording nothing', () => {
  const window = {};
  vm.runInNewContext(TAP, { window, Date, WeakSet, Set, Object });
  window.io = () => ({ emit() {} });
  window.io('x');
  assert.equal(window.__p2pSig.records[0].ev, 'tap-unsupported');
});

// ── SYNTHETIC fixtures (not measurements) ─────────────────────────────────────
function synthetic(run, { clients = 25, relay = true, policy = 'relay', overridden = [], buckets = [150], throttle = 0, iceFailed = false, interfaces,
  nodeCount = 2, srflx = 'ipv4-public', selected = relay ? 'relay/udp->relay' : 'srflx/udp->srflx', families = ['ipv4-public', 'ipv6-global'], ice = true } = {}) {
  const browser = [];
  for (let c = 0; c < clients; c++) {
    const client = `c${String(c).padStart(2, '0')}`;
    browser.push({ t: 1_000, client, pc: 0, ev: 'created', cfg: { iceTransportPolicy: policy } });
    browser.push({ t: 1_100, client, pc: 0, ev: 'cand', type: relay ? 'relay' : 'host', protocol: 'udp' });
    browser.push({ t: 1_200, client, dir: 'tx', event: 'webrtc:ice-candidate', peer: 'p' });
    browser.push({ t: 1_250, client, ev: 'socket-connect' });
    if (iceFailed && c === 0) browser.push({ t: 1_300, client, pc: 0, ev: 'ice', state: 'failed' });
  }
  const redis = buckets.map((b, i) => ({ t: 2_000 + i, user: 'u1', bucket: b }));
  const nodeLines = Array.from({ length: throttle }, () => '{"level":40,"msg":"[RateLimit] Socket global throttled: user=u1"}');
  const header = { run, synthetic: true, testUserIds: ['u1'], limits: { effective: [], overridden }, interfaces };
  const iceSummary = ice ? {
    peerConnections: clients, policies: { [policy]: clients }, gatheringComplete: clients,
    local: { 'host/udp': clients, ...(srflx ? { 'srflx/udp': clients } : {}), ...(relay ? { 'relay/udp': clients } : {}) },
    localAddressClasses: Object.fromEntries(families.map((f) => [`srflx:${f}`, 1])),
    srflxAddressClasses: srflx ? { [srflx]: clients } : {}, selectedPairs: { [selected]: clients },
  } : null;
  return { header, browser, redis, nodeLines, nodeCount, iceSummary };
}

test('SYNTHETIC: P6–P8 PASS only within the bucket, with the margin reported', () => {
  for (const run of ['P6', 'P7', 'P8']) {
    const v = verdict(synthetic(run, { buckets: [120, 180] }));
    assert.equal(v.status, 'PASS', run);
    assert.match(v.reasons[0], /margin 20 /);
  }
});

test('SYNTHETIC: any throttle line is FAIL; a peak over 200 is FAIL with a client effect and REVIEW without', () => {
  assert.equal(verdict(synthetic('P7', { throttle: 1 })).status, 'FAIL');
  assert.equal(verdict(synthetic('P7', { buckets: [BUCKET_MAX + 1], iceFailed: true })).status, 'FAIL');
  assert.equal(verdict(synthetic('P7', { buckets: [BUCKET_MAX + 1] })).status, 'REVIEW');
  assert.equal(verdict(synthetic('P2', { throttle: 2 })).status, 'FAIL');
});

test('SYNTHETIC: missing prerequisites are BLOCKED, never PASS', () => {
  assert.equal(verdict(synthetic('P7', { clients: 24 })).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P8', { relay: false })).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P8', { policy: 'all' })).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P3', { interfaces: [{ name: 'eth0', family: 'IPv4', internal: false }] })).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P3', { interfaces: [{ name: 'eth0', family: 'IPv4' }, { name: 'eth1', family: 'IPv6' }] })).status, 'OBSERVED');
  assert.equal(verdict(synthetic('P3', { interfaces: [{ name: 'eth0', family: 'IPv4' }, { name: 'eth1', family: 'IPv6' }], families: ['ipv4-public', 'mdns'] })).status, 'BLOCKED');
  const noTap = synthetic('P7'); noTap.browser = noTap.browser.filter((r) => !r.dir);
  assert.equal(verdict(noTap).status, 'BLOCKED');
});

test('SYNTHETIC: external-network, multi-node and Redis prerequisites are BLOCKED, never PASS', () => {
  const reason = (o) => verdict(synthetic('P7', o));
  assert.match(reason({ ice: false }).reasons.join(), /ice-summary\.json/);
  assert.match(reason({ srflx: 'ipv4-private' }).reasons.join(), /STUN not reachable/);
  assert.match(reason({ srflx: null }).reasons.join(), /STUN not reachable/);
  assert.match(reason({ nodeCount: 1 }).reasons.join(), /two Bridge nodes/);
  for (const o of [{ ice: false }, { srflx: null }, { nodeCount: 1 }]) assert.equal(reason(o).status, 'BLOCKED');
  const noRedis = synthetic('P7'); noRedis.redis = [];
  assert.equal(verdict(noRedis).status, 'BLOCKED');
  const noUsers = synthetic('P7'); noUsers.header.testUserIds = [];
  assert.equal(verdict(noUsers).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P8', { selected: 'srflx/udp->srflx' })).status, 'BLOCKED');
  assert.equal(verdict(synthetic('P2', { relay: false })).status, 'BLOCKED');
});

test('SYNTHETIC: signaling sent but never received counts as dropped and turns a high peak into FAIL', () => {
  const run = synthetic('P4', { clients: 2, buckets: [10] });
  run.browser = [
    { t: 1, client: 'a', ev: 'socket-connect', sid: 'SA' }, { t: 1, client: 'b', ev: 'socket-connect', sid: 'SB' },
    { t: 2, client: 'a', dir: 'tx', event: 'webrtc:ice-candidate', peer: 'SB' },
    { t: 3, client: 'a', dir: 'tx', event: 'webrtc:ice-candidate', peer: 'SB' },
    { t: 4, client: 'b', dir: 'rx', event: 'webrtc:ice-candidate', peer: 'SA' },
    { t: 5, client: 'a', dir: 'tx', event: 'webrtc:offer', peer: 'S-unknown' },
  ];
  const r = computeResults(run);
  assert.equal(r.clientEffects.signalingDropped, 1);
  assert.equal(r.clientEffects.signalingToUnknownPeer, 1);
  const high = synthetic('P7', { buckets: [BUCKET_MAX + 5] });
  high.browser.push({ t: 1, client: 'c00', ev: 'socket-connect', sid: 'S0' }, { t: 1, client: 'c01', ev: 'socket-connect', sid: 'S1' },
    { t: 9, client: 'c00', dir: 'tx', event: 'webrtc:offer', peer: 'S1' });
  assert.equal(verdict(high).status, 'FAIL');
});

test('SYNTHETIC: a run under raised rate limits (e.g. the E2E server) is INVALID', () => {
  const v = verdict(synthetic('P7', { overridden: ['RL_SOCK_EVENT_MAX=20000 (varsayılan 200)'] }));
  assert.equal(v.status, 'INVALID');
  const noHeader = synthetic('P7'); delete noHeader.header.limits;
  assert.equal(verdict(noHeader).status, 'INVALID');
  assert.deepEqual(prerequisiteProblems(synthetic('P7', { overridden: ['TURN_HOST=x'] })).invalid, []);
});

test('SYNTHETIC: results count candidates, signaling per minute, peaks and client effects; loadRun reads the documented layout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-synthetic-'));
  try {
    const run = synthetic('P4', { clients: 2, buckets: [10, 42], iceFailed: true });
    fs.writeFileSync(path.join(dir, 'run-header.json'), JSON.stringify(run.header));
    for (const c of ['c00', 'c01']) fs.writeFileSync(path.join(dir, `browser-${c}.jsonl`), run.browser.filter((r) => r.client === c).map((r) => JSON.stringify(r)).join('\n'));
    fs.writeFileSync(path.join(dir, 'redis-buckets.jsonl'), run.redis.map((r) => JSON.stringify(r)).join('\n'));
    fs.writeFileSync(path.join(dir, 'node-a.log'), '{"msg":"unrelated"}\n');
    const r = computeResults(loadRun(dir));
    assert.deepEqual(r.candidatesPerPc, { 'c00#0': { 'relay/udp': 1 }, 'c01#0': { 'relay/udp': 1 } });
    assert.deepEqual(r.signalingPerClientMinute.c00, { 0: { 'tx webrtc:ice-candidate': 1 } });
    assert.equal(r.peakBucketMax, 42);
    assert.equal(r.clientEffects.iceFailed, 1);
    assert.equal(r.clientEffects.socketReconnects, 0);
    assert.deepEqual(r.throttledPerUser, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
