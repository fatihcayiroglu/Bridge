// Records Controller Pass host-session traces for the Rust port
// (rust/bridge-controller-pass). Each scenario is a list of operations run
// against session.ts; after every operation the trace stores the result (or the
// thrown message), the session status and how many times input was released.
// The Rust crate replays the same operations and must match every step.
//
//   node --experimental-strip-types client/staging/bridge-core/controller-pass/tools/gen-rust-vectors.mjs
//
// Deterministic: the fuzzed scenarios come from a fixed-seed generator.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControllerPassHostSession } from '../session.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../../../../../rust/bridge-controller-pass/vectors/session.json');

const target = { processId: 431, processStarted: 'start-11', executablePath: 'C:/Games/TestGame.exe' };
const viewer = { peerId: 'bob', streamId: 'stream_1' };
const env = { streamLive: true, foregroundTarget: target };
const W = { kind: 'key', code: 'KeyW', pressed: true };

function run(scenario) {
  let now = scenario.start ?? 10_000;
  let released = 0;
  let grants = 0;
  const session = new ControllerPassHostSession({
    hostId: 'alice', streamId: 'stream_1', nowMs: () => now,
    newGrantId: () => scenario.grantIds ? scenario.grantIds[grants++ % scenario.grantIds.length] : `grant_${++grants}`,
    releaseAllInput: () => { released += 1; if (scenario.releaseFails) throw new Error('Native release unavailable'); },
  });
  const steps = [];
  for (const op of scenario.ops) {
    let result;
    try {
      switch (op.op) {
        case 'set': now = op.ms; result = null; break;
        case 'add': now += op.ms; result = null; break;
        case 'request': result = { ...session.request(op.id, op.viewer) }; break;
        case 'approve': {
          const g = session.approve(op.host, op.id, op.target, op.ttl);
          result = { ...g, target: { ...g.target } };
          break;
        }
        case 'reject': session.reject(op.host, op.id); result = null; break;
        case 'pause': session.pause(op.host); result = null; break;
        case 'resume': session.resume(op.host); result = null; break;
        case 'revoke': session.revoke(op.host); result = null; break;
        case 'disconnect': session.onControllerDisconnected(op.peer); result = null; break;
        case 'close': session.close(); result = null; break;
        case 'sweep': session.sweep(); result = null; break;
        case 'input': result = session.authorizeInput(op.packet, op.viewer, op.env); break;
        default: throw new Error(`unknown op ${op.op}`);
      }
      steps.push({ ok: result, status: session.status, released });
    } catch (e) {
      steps.push({ error: e.message, status: session.status, released });
    }
  }
  return { name: scenario.name, releaseFails: !!scenario.releaseFails, grantIds: scenario.grantIds ?? null, start: scenario.start ?? 10_000, ops: scenario.ops, steps };
}

// The 18 contract cases of tests/session.test.mjs, as operation lists, plus edge cases.
const req = (id = 'req_1', v = viewer) => ({ op: 'request', id, viewer: v });
const appr = (ttl = 5000, host = 'alice', id = 'req_1', t = target) => ({ op: 'approve', host, id, target: t, ttl });
// `at` is the host clock when the packet is sent; scenarios know it statically.
const pkt = (grantId, sequence, at, input = W, extra = {}) =>
  ({ streamId: 'stream_1', controllerId: 'bob', grantId, sequence, sentAtMs: at, input, ...extra });
const inp = (packet, v = viewer, e = env) => ({ op: 'input', packet, viewer: v, env: e });
const T = 10_000;

const contract = [
  { name: 'deny by default', ops: [req(), inp(pkt('fake', 1, T))] },
  { name: 'only the authenticated controller', ops: [req(), appr(), inp(pkt('grant_1', 1, T)),
    inp(pkt('grant_1', 2, T), { peerId: 'mallory', streamId: 'stream_1' }),
    inp(pkt('grant_1', 2, T, W, { grantId: 'forged' })), inp(pkt('grant_1', 2, T, W, { streamId: 'other' })),
    inp(pkt('grant_1', 2, T))] },
  { name: 'viewer cannot act as host', ops: [req(), appr(4000, 'bob'), { op: 'reject', host: 'bob', id: 'req_1' },
    appr(4000), { op: 'pause', host: 'bob' }, { op: 'resume', host: 'bob' }, { op: 'revoke', host: 'bob' }, inp(pkt('grant_1', 1, T))] },
  { name: 'request expiry and one pending request', ops: [req(), req('req_2', { peerId: 'joe', streamId: 'stream_1' }),
    { op: 'reject', host: 'alice', id: 'wrong' }, { op: 'reject', host: 'alice', id: 'req_1' }, req('req_2'),
    { op: 'add', ms: 30_000 }, appr(5000, 'alice', 'req_2'), req('req_3')] },
  { name: 'wrong stream and self-control', ops: [req('a', { peerId: 'joe', streamId: 'foreign' }),
    req('a', { peerId: 'alice', streamId: 'stream_1' }), req('bad!')] },
  { name: 'invalid target and lifetimes', ops: [req(), appr(4000, 'alice', 'req_1', { ...target, processId: -1 }),
    appr(4000, 'alice', 'req_1', { ...target, processStarted: '' }), appr(4000, 'alice', 'req_1', { ...target, executablePath: 'x'.repeat(4097) }),
    appr(0), appr(300_001), appr(999), appr(300_000)] },
  { name: 'pause releases once; resume; revoke', ops: [req(), appr(), { op: 'pause', host: 'alice' }, { op: 'pause', host: 'alice' },
    inp(pkt('grant_1', 1, T)), { op: 'resume', host: 'alice' }, inp(pkt('grant_1', 1, T)), { op: 'revoke', host: 'alice' },
    inp(pkt('grant_1', 2, T))] },
  { name: 'sweep expires requests and grants', ops: [req(), { op: 'add', ms: 30_000 }, { op: 'sweep' }, req(), appr(1000),
    { op: 'add', ms: 1000 }, { op: 'sweep' }, inp(pkt('grant_1', 1, T + 31_000))] },
  { name: 'malformed packet, viewer, environment', ops: [req(), appr(), inp(null), inp(pkt('grant_1', 1, T), null),
    inp(pkt('grant_1', 1, T), viewer, null)] },
  { name: 'hard expiry', ops: [req(), appr(1000), { op: 'set', ms: 11_000 }, inp(pkt('grant_1', 1, 11_000))] },
  { name: 'stale and future timestamps', ops: [req(), appr(), inp(pkt('grant_1', 1, T - 751)), inp(pkt('grant_1', 2, T + 201)),
    inp(pkt('grant_1', 3, T - 750)), inp(pkt('grant_1', 4, T + 200)), inp(pkt('grant_1', 5, T))] },
  { name: 'replay protection', ops: [req(), appr(), inp(pkt('grant_1', 3, T)), inp(pkt('grant_1', 3, T)),
    inp(pkt('grant_1', 2, T)), inp(pkt('grant_1', 4, T))] },
  { name: 'escape shortcuts and malformed input', ops: [req(), appr(), ...[
    { kind: 'key', code: 'MetaLeft', pressed: true }, { kind: 'key', code: 'ControlLeft', pressed: true },
    { kind: 'key', code: 'Tab', pressed: true }, { kind: 'mouse-move', dx: 100000, dy: 0 },
    { kind: 'key', code: 'KeyW', pressed: 'yes' }, { kind: 'mouse-button', button: 'side', pressed: true },
    { kind: 'key', code: 'KeyW', pressed: true, clipboard: 'secret' }, null, ['KeyW'],
    { kind: 'mouse-move', dx: 150, dy: -150 }, { kind: 'mouse-move', dx: 151, dy: 0 }, { kind: 'mouse-move', dx: 1.5, dy: 0 },
    { kind: 'mouse-button', button: 'middle', pressed: false }, { kind: 'key', code: 'F4', pressed: true },
    { kind: 'key', code: 'Digit7', pressed: false }, { kind: 'key', code: 'ArrowLeft', pressed: true }, { kind: 'key' },
    { kind: 'mouse-move', dx: 3 }, 'KeyW', 7, { kind: 'Key', code: 'KeyW', pressed: true },
  ].map((input, i) => inp(pkt('grant_1', 10 + i, T, input)))] },
  { name: 'target change and focus loss', ops: [req(), appr(),
    inp(pkt('grant_1', 1, T), viewer, { ...env, foregroundTarget: { ...target, processStarted: 'reused-pid' } }), req(), appr(),
    inp(pkt('grant_2', 1, T), viewer, { ...env, foregroundTarget: null }), req(), appr(),
    inp(pkt('grant_3', 1, T), viewer, { ...env, foregroundTarget: { ...target, executablePath: 'C:/Other.exe' } })] },
  { name: 'disconnect, stream end, account switch', ops: [req(), appr(), { op: 'disconnect', peer: 'unrelated' },
    inp(pkt('grant_1', 1, T)), { op: 'disconnect', peer: 'bob' }, req(), appr(),
    inp(pkt('grant_2', 1, T), viewer, { ...env, streamLive: false }), req('new'), { op: 'close' }] },
  { name: 'rate limit and recovery', ops: [req(), appr(), ...Array.from({ length: 91 }, (_, i) => inp(pkt('grant_1', i + 1, T))),
    inp(pkt('grant_1', 91, T)), { op: 'add', ms: 1001 }, inp(pkt('grant_1', 92, T + 1001))] },
  { name: 'approved target is a copy', ops: [req(), appr(5000), inp(pkt('grant_1', 1, T))] },
  { name: 'release failure still ends the grant', releaseFails: true, grantIds: ['unique'], ops: [req(), appr(4000),
    { op: 'revoke', host: 'alice' }, req(), appr(4000), { op: 'pause', host: 'alice' }, { op: 'resume', host: 'alice' },
    { op: 'close' }, req()] },
  { name: 'pending request of a disconnected viewer is dropped', ops: [req(), { op: 'disconnect', peer: 'bob' }, req('req_9')] },
  { name: 'resume after expiry ends the grant', ops: [req(), appr(1000), { op: 'pause', host: 'alice' }, { op: 'add', ms: 1000 },
    { op: 'resume', host: 'alice' }, { op: 'pause', host: 'alice' }] },
  { name: 'clock running backwards', ops: [req(), { op: 'add', ms: -1 }, appr(), req('r2'), { op: 'add', ms: 1 }, appr(5000, 'alice', 'req_1'),
    { op: 'add', ms: -5 }, inp(pkt('grant_1', 1, T - 5))] },
  { name: 'invalid grant id from the host generator', grantIds: ['bad id'], ops: [req(), appr(), req('r2')] },
  { name: 'odd packet fields', ops: [req(), appr(), inp(pkt('grant_1', 1.5, T)), inp(pkt('grant_1', 2.0, T)),
    inp(pkt('grant_1', -1, T)), inp(pkt('grant_1', 9007199254740992, T)), inp(pkt('grant_1', 3, 'soon')),
    inp({ ...pkt('grant_1', 4, T), controllerId: 7 }), inp([pkt('grant_1', 5, T)]), inp('packet'),
    inp(pkt('grant_1', 6, T), { peerId: 'bob', streamId: 'stream_2' })] },
];

// Fuzzed scenarios: random operation mixes with a fixed seed.
let seed = 0x9e3779b9;
const rnd = () => { seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0; return seed / 2 ** 32; };
const pick = a => a[Math.floor(rnd() * a.length)];
const peers = ['bob', 'joe', 'alice', 'mallory'];
const inputs = [W, W, { kind: 'key', code: 'KeyA', pressed: false }, { kind: 'key', code: 'Space', pressed: false }, { kind: 'mouse-move', dx: 12, dy: -40 },
  { kind: 'mouse-button', button: 'left', pressed: true }, { kind: 'key', code: 'AltLeft', pressed: true },
  { kind: 'mouse-move', dx: 400, dy: 0 }, null];
function fuzz(n) {
  const scenarios = [];
  for (let s = 0; s < n; s++) {
    let clock = 10_000;
    let seq = 0;
    // Closing ends the session for good; only some scenarios may do it.
    const closes = rnd() < 0.2;
    // Every scenario starts from a live grant; the mix below then attacks and tears it down.
    const ops = [req(), appr(300_000)];
    // Mostly the real flow (bob asks, alice approves req_1), with hostile or broken variants mixed in.
    for (let i = 0; i < 60; i++) {
      const r = rnd();
      if (r < 0.08) { const ms = pick([1, 10, 10, 150, 150, 700, 999, 1000, 1001, 30_000]); clock += ms; ops.push({ op: 'add', ms }); }
      else if (r < 0.16) ops.push(req(pick(['req_1', 'req_1', 'req_1', 'req_2', 'bad!']), { peerId: pick(['bob', 'bob', 'bob', ...peers]), streamId: pick(['stream_1', 'stream_1', 'stream_1', 'other']) }));
      else if (r < 0.24) ops.push(appr(pick([1000, 2000, 5000, 5000, 5000, 0, 400_000]), pick(['alice', 'alice', 'alice', 'bob']), pick(['req_1', 'req_1', 'req_1', 'req_2', 'x'])));
      else if (r < 0.40) ops.push({ op: pick(['pause', 'resume', 'revoke', 'reject']), host: pick(['alice', 'alice', 'bob']), id: pick(['req_1', 'x']) });
      else if (r < 0.44) ops.push({ op: closes && rnd() < 0.1 ? 'close' : pick(['sweep', 'sweep', 'disconnect']), peer: pick(peers) });
      else {
        const grantId = pick(['g', 'g', 'g', 'g', 'old']);
        const sentAt = clock + pick([0, 0, 0, -100, -751, 201]);
        // Rising sequence numbers, with occasional replays and jumps.
        seq = rnd() < 0.1 ? Math.max(0, seq - Math.floor(rnd() * 3)) : seq + 1 + (rnd() < 0.05 ? 50 : 0);
        const p = pkt(grantId, seq, sentAt, pick(inputs), rnd() < 0.1 ? { controllerId: 'joe' } : {});
        const e = rnd() < 0.05 ? { ...env, foregroundTarget: null } : rnd() < 0.03 ? { ...env, streamLive: false } : env;
        ops.push(inp(p, rnd() < 0.08 ? { peerId: 'joe', streamId: 'stream_1' } : viewer, e));
      }
    }
    // One fixed grant id, so packets target whichever grant is live.
    scenarios.push({ name: `fuzz ${s}`, releaseFails: rnd() < 0.1, grantIds: ['g'], ops });
  }
  return scenarios;
}

const vectors = [...contract, ...fuzz(250)].map(run);
mkdirSync(dirname(out), { recursive: true });
// One scenario per line: compact, and diffs stay readable per scenario.
writeFileSync(out, '[\n' + vectors.map(v => JSON.stringify(v)).join(',\n') + '\n]\n');
console.log(`wrote ${vectors.length} scenarios, ${vectors.reduce((n, v) => n + v.steps.length, 0)} steps to ${out}`);
