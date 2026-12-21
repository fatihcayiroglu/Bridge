// Opt-in raw ICE capture (ice-capture.js) and the owner-only evidence store
// (evidence-store.mjs). Browser behaviour is exercised here with a scripted
// RTCPeerConnection stand-in; e2e/tests/p2p-ice-capture.spec.ts runs the same
// script in real Chromium. No P2P measurement is made by these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openEvidenceDir, sealEvidence, assertNoCredentials, summarize, addressClass, EvidenceError } from './evidence-store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CAPTURE = fs.readFileSync(path.join(here, 'ice-capture.js'), 'utf8');
const SDP_PWD = 'Zx9pQ3wE7rT1yU5iO8pA2sD4'; // what an ICE password looks like; must never be captured
const UFRAG = 'k3Lm';

// Minimal scripted RTCPeerConnection: fires the events ice-capture listens to.
class FakePC {
  constructor(cfg) { this.cfg = cfg; this.listeners = {}; this.connectionState = 'new'; this.iceConnectionState = 'new'; this.iceGatheringState = 'new'; this.added = []; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }
  addIceCandidate(c) { this.added.push(c); return Promise.resolve(); }
  getStats() {
    return Promise.resolve(new Map([
      ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
      ['P', { id: 'P', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.021, requestsSent: 3, responsesReceived: 3, localCandidateId: 'L', remoteCandidateId: 'R' }],
      ['L', { id: 'L', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', address: '198.51.100.20', port: 50000, priority: 41885439, relayProtocol: 'tls', url: 'turns:turn.example:5349' }],
      ['R', { id: 'R', type: 'remote-candidate', candidateType: 'srflx', protocol: 'udp', address: '203.0.113.5', port: 61000, priority: 1686052607 }],
    ]));
  }
}
function browserContext(flag) {
  const window = { RTCPeerConnection: FakePC };
  if (flag !== undefined) window.__bridgeP2pDiag = flag;
  vm.runInNewContext(CAPTURE, { window, Date, Number, String, Map, Promise, RegExp });
  return window;
}
const plain = (x) => JSON.parse(JSON.stringify(x));

test('disabled by default: without the explicit flag nothing is wrapped or recorded', () => {
  for (const flag of [undefined, {}, { rawIce: 'true', runId: 'run-0001' }, { rawIce: true }, { rawIce: true, runId: 'x' }, { rawIce: true, runId: '../../etc' }]) {
    const w = browserContext(flag);
    assert.equal(w.RTCPeerConnection, FakePC, JSON.stringify(flag));
    assert.equal(w.__p2pRawIce, undefined);
  }
});

test('enabled: local candidates, gathering, states, remote candidates and the selected pair are captured as fields only', async () => {
  const w = browserContext({ rawIce: true, runId: 'run-0001' });
  assert.notEqual(w.RTCPeerConnection, FakePC);
  const pc = new w.RTCPeerConnection({ iceTransportPolicy: 'relay', iceServers: [{ urls: 'turn:turn.example:3478', username: 'u-secret', credential: 'c-secret' }] });
  pc.fire('icegatheringstatechange'); pc.iceGatheringState = 'gathering';
  pc.fire('icecandidate', { url: 'stun:stun.example:3478', candidate: {
    candidate: `candidate:842163049 1 udp 1677729535 203.0.113.7 54400 typ srflx raddr 10.0.0.5 rport 54400 generation 0 ufrag ${UFRAG} network-cost 999`,
    usernameFragment: UFRAG, type: 'srflx', protocol: 'udp', address: '203.0.113.7', port: 54400, priority: 1677729535,
    foundation: '842163049', component: 'rtp', relatedAddress: '10.0.0.5', relatedPort: 54400, tcpType: null } });
  pc.fire('icecandidate', { candidate: null });
  pc.fire('icecandidateerror', { errorCode: 701, url: 'turn:turn.example:3478', errorText: 'ignored' });
  await pc.addIceCandidate({ candidate: `candidate:1 1 tcp 1518280447 2001:db8::5 9 typ host tcptype active generation 0 ufrag ${UFRAG} network-id 1`, sdpMid: '0' });
  await pc.addIceCandidate({ candidate: '' });
  pc.iceConnectionState = 'connected'; pc.fire('iceconnectionstatechange');
  pc.connectionState = 'connected'; pc.fire('connectionstatechange');
  await new Promise((r) => setImmediate(r));
  const recs = plain(w.__p2pRawIce.drain());
  const by = (ev) => recs.filter((r) => r.ev === ev);
  assert.deepEqual(by('pc-created').map(({ t, ...r }) => r), [{ ev: 'pc-created', pc: 0, iceTransportPolicy: 'relay' }]);
  const { t, ...local } = by('local-candidate')[0];
  assert.deepEqual(local, { ev: 'local-candidate', pc: 0, url: 'stun:stun.example:3478', type: 'srflx', protocol: 'udp', address: '203.0.113.7', port: 54400,
    priority: 1677729535, foundation: '842163049', component: 'rtp', relatedAddress: '10.0.0.5', relatedPort: 54400, tcpType: null,
    relayProtocol: null, networkId: null, networkCost: 999 });
  assert.equal(by('gathering-complete').length, 1);
  assert.deepEqual(by('candidate-error').map(({ t, ...r }) => r), [{ ev: 'candidate-error', pc: 0, errorCode: 701, url: 'turn:turn.example:3478' }]);
  const { t: t2, ...remote } = by('remote-candidate')[0];
  assert.deepEqual(remote, { ev: 'remote-candidate', pc: 0, foundation: '1', component: 'rtp', protocol: 'tcp', priority: 1518280447, address: '2001:db8::5', port: 9,
    type: 'host', relatedAddress: null, relatedPort: null, tcpType: 'active', networkId: 1, networkCost: null });
  assert.equal(by('remote-end-of-candidates').length, 1);
  assert.deepEqual(by('ice-state').map((r) => r.state), ['connected']);
  const pair = by('selected-pair')[0];
  assert.equal(pair.reason, 'connected');
  assert.equal(pair.local.type, 'relay'); assert.equal(pair.local.relayProtocol, 'tls'); assert.equal(pair.remote.type, 'srflx');
  assert.equal(pair.rttMs, 21);
  // Credentials never captured: no ufrag, no candidate line, no ICE-server username/credential.
  const text = JSON.stringify(recs);
  for (const leak of [UFRAG, 'candidate:', 'u-secret', 'c-secret', 'usernameFragment', 'network-cost', 'ignored']) assert.ok(!text.includes(leak), leak);
  assert.doesNotThrow(() => recs.forEach((r) => assertNoCredentials(r)));
  // The app still gets the real call.
  assert.equal(pc.added.length, 2);
});

test('enabled: restartIce() calls and selected-pair changes are recorded (retries)', async () => {
  class RestartablePC extends FakePC {
    constructor(cfg) { super(cfg); this.restarts = 0; this.iceT = new FakePC(); }
    restartIce() { this.restarts++; }
    getSenders() { return [{ transport: { iceTransport: this.iceT } }]; }
    getReceivers() { return []; }
  }
  const window = { RTCPeerConnection: RestartablePC, __bridgeP2pDiag: { rawIce: true, runId: 'run-0009' } };
  vm.runInNewContext(CAPTURE, { window, Date, Number, String, Map, Promise, RegExp, WeakSet });
  const pc = new window.RTCPeerConnection({});
  pc.connectionState = 'connected'; pc.fire('connectionstatechange');
  pc.restartIce();
  assert.equal(pc.restarts, 1); // the real call still happens
  pc.iceT.fire('selectedcandidatepairchange');
  await new Promise((r) => setImmediate(r));
  const evs = plain(window.__p2pRawIce.drain()).map((r) => r.ev);
  assert.ok(evs.includes('ice-restart-requested'));
  assert.ok(evs.includes('selected-pair-change'));
  assert.equal(evs.filter((e) => e === 'selected-pair').length, 2); // on connected, and on the change
});

test('credential check rejects SDP, ICE credentials, raw candidate lines, tokens, cookies and ICE-server credentials', () => {
  const bad = [
    { sdp: 'x' }, { note: `v=0\r\no=- 1 2 IN IP4 127.0.0.1` }, { note: `a=ice-pwd:${SDP_PWD}` }, { note: 'a=ice-ufrag:abcd' },
    { line: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' }, { line: 'x typ host ufrag abcd' }, { usernameFragment: UFRAG },
    { iceServers: [] }, { cfg: { credential: 'c' } }, { username: 'u' }, { token: 't' },
    { h: 'Bearer abcdefghijklmnop' }, { c: 'sid=abc; Path=/' }, { j: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig' },
  ];
  for (const r of bad) assert.throws(() => assertNoCredentials(r), EvidenceError, JSON.stringify(r));
  assert.doesNotThrow(() => assertNoCredentials({ ev: 'local-candidate', type: 'relay', address: '198.51.100.1', port: 3478, url: 'turns:turn.example:5349?transport=tcp' }));
});

const tmpBase = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-evidence-'));

test('evidence directory is 0700, files are 0600, the run directory is never reused, and nothing is written for a bad record', () => {
  const base = tmpBase();
  const old = process.umask(0o022);
  try {
    const store = openEvidenceDir(path.join(base, 'ev'), 'run-0001');
    assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
    const file = store.append('client-c00.jsonl', [{ ev: 'local-candidate', type: 'host', address: '10.0.0.5', port: 1 }]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    store.append('client-c00.jsonl', [{ ev: 'gathering-complete' }]);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    assert.throws(() => store.append('client-c01.jsonl', [{ ev: 'ok' }, { sdp: 'v=0' }]), EvidenceError);
    assert.equal(fs.existsSync(path.join(store.dir, 'client-c01.jsonl')), false);
    assert.throws(() => store.append('../escape.jsonl', []), EvidenceError);
    assert.throws(() => openEvidenceDir(path.join(base, 'ev'), 'run-0001'), /already exists/);
    assert.throws(() => openEvidenceDir(path.join(base, 'ev'), 'bad id'), EvidenceError);
  } finally { process.umask(old); fs.rmSync(base, { recursive: true, force: true }); }
});

test('symlinked evidence files, loose modes and Git work trees are refused', () => {
  const base = tmpBase();
  try {
    const store = openEvidenceDir(path.join(base, 'ev'), 'run-0002');
    fs.writeFileSync(path.join(base, 'target'), '');
    fs.symlinkSync(path.join(base, 'target'), path.join(store.dir, 'link.jsonl'));
    assert.throws(() => store.append('link.jsonl', [{ ev: 'x' }]), EvidenceError);
    fs.unlinkSync(path.join(store.dir, 'link.jsonl'));
    const f = store.append('a.jsonl', [{ ev: 'x' }]);
    fs.chmodSync(f, 0o644);
    assert.throws(() => sealEvidence(store.dir), /0600/);
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    assert.throws(() => openEvidenceDir(path.join(repo, 'evidence'), 'run-0003'), /Git work tree/);
    // A delivered ZIP has no .git. Exercise ancestor discovery from several
    // levels below an actual disposable Git work tree.
    const nested = path.join(repo, 'scripts', 'p2p-signaling', 'raw-evidence');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    assert.throws(() => openEvidenceDir(nested, 'run-0004'), /Git work tree/);
    assert.equal(fs.existsSync(nested), false);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('seal() hashes every evidence file into a 0600 SHA256SUMS that verifies', () => {
  const base = tmpBase();
  try {
    const store = openEvidenceDir(base + '/ev', 'run-0005');
    store.append('a.jsonl', [{ ev: 'x' }]); store.append('b.jsonl', [{ ev: 'y' }]);
    const { files, manifestSha256 } = store.seal();
    assert.equal(files, 2);
    assert.match(manifestSha256, /^[0-9a-f]{64}$/);
    const sums = path.join(store.dir, 'SHA256SUMS');
    assert.equal(fs.statSync(sums).mode & 0o777, 0o600);
    execFileSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: store.dir });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('the sanitized summary keeps types, protocols, address classes and states, never an address or port', () => {
  const recs = [
    { ev: 'pc-created', iceTransportPolicy: 'all' },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: 'abcd-1234.local', port: 50001 },
    { ev: 'local-candidate', type: 'srflx', protocol: 'udp', address: '203.0.113.7', port: 54400 },
    { ev: 'local-candidate', type: 'relay', protocol: 'udp', address: '198.51.100.20', port: 50000 },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: '2001:db8::7', port: 50002 },
    { ev: 'remote-candidate', type: 'srflx', protocol: 'udp', address: '192.0.2.44', port: 61000 },
    { ev: 'gathering-complete' }, { ev: 'ice-state', state: 'connected' }, { ev: 'connection-state', state: 'connected' },
    { ev: 'candidate-error', errorCode: 701 },
    { ev: 'selected-pair', local: { type: 'relay', protocol: 'udp', relayProtocol: 'tls' }, remote: { type: 'srflx' } },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: '10.0.0.5', port: 1, networkId: 1, foundation: '111' },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: '192.168.1.9', port: 1, networkId: 2, foundation: '222' },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: 'fd00::9', port: 1, networkId: 2, foundation: '333' },
    { ev: 'local-candidate', type: 'host', protocol: 'udp', address: 'efgh-5678.local', port: 1, networkId: null, foundation: '444' },
    { ev: 'ice-state', pc: 0, state: 'disconnected' }, { ev: 'ice-state', pc: 0, state: 'checking' },
    { ev: 'ice-restart-requested', pc: 0 }, { ev: 'selected-pair-change', pc: 0 },
  ];
  const s = summarize(recs);
  assert.deepEqual(s.local, { 'host/udp': 6, 'srflx/udp': 1, 'relay/udp': 1 });
  assert.deepEqual(s.localNetworks, { ipv4: 2, ipv6: 1 });
  // Interfaces by host foundation, also for mDNS hosts (Chromium exposes no network-id).
  assert.deepEqual(s.localInterfaces, { 'ipv4-private': 2, 'ipv6-ula': 1, mdns: 1 });
  assert.equal(s.iceRestartsRequested, 1);
  assert.equal(s.iceRestartsObserved, 1);
  assert.equal(s.selectedPairChanges, 1);
  assert.deepEqual(s.srflxAddressClasses, { 'ipv4-public': 1 });
  assert.deepEqual(s.localAddressClasses, { 'host:mdns': 2, 'srflx:ipv4-public': 1, 'relay:ipv4-public': 1, 'host:ipv6-global': 1, 'host:ipv4-private': 2, 'host:ipv6-ula': 1 });
  assert.deepEqual(s.selectedPairs, { 'relay/udp->srflx': 1 });
  assert.deepEqual(s.relayProtocols, { tls: 1 });
  assert.equal(s.gatheringComplete, 1);
  const text = JSON.stringify(s);
  for (const leak of ['203.0.113.7', '198.51.100.20', '2001:db8', '192.0.2.44', 'abcd-1234', '54400', '50000', '10.0.0.5', '192.168.1.9', 'fd00::9', 'efgh-5678', '"111"', '"444"']) assert.ok(!text.includes(leak), leak);
});

test('address classes', () => {
  const cases = { '10.1.2.3': 'ipv4-private', '172.20.0.1': 'ipv4-private', '192.168.1.1': 'ipv4-private', '100.64.0.1': 'ipv4-cgnat',
    '127.0.0.1': 'ipv4-loopback', '169.254.1.1': 'ipv4-link-local', '8.8.8.8': 'ipv4-public', '::1': 'ipv6-loopback',
    'fe80::1': 'ipv6-link-local', 'fd00::1': 'ipv6-ula', '2606:4700::1': 'ipv6-global', 'x.local': 'mdns', '': 'none', 'nonsense': 'other' };
  for (const [a, c] of Object.entries(cases)) assert.equal(addressClass(a), c, a);
});
