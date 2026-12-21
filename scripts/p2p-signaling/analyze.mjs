// scripts/p2p-signaling/analyze.mjs
//
// Computes the results of docs/P2P_SIGNALING_RUNNER_PROCEDURE.md §6 and the §7
// verdict for ONE run directory produced on the external runner:
//
//   run-header.json        {run:"P1".."P8", commit, browser, coturn, interfaces:[{name,family,internal}],
//                           clockOffsetsMs:{...}, limits:{effective:[...], overridden:[...]},
//                           testUserIds:[...], clients:[...]}
//   browser-<client>.jsonl page.js events ({ev:'created'|'cand'|'ice'|'conn',pc,...}) and
//                          socket-tap.js records ({dir,event,peer} | {ev:'socket-connect'|...});
//                          every line carries {client}
//   redis-buckets.jsonl    {t,user,bucket}
//   node-*.log             the Bridge nodes' JSON logs, unmodified (two nodes required)
//   ice-summary.json       SANITIZED summary of the opt-in raw ICE capture
//                          (`node evidence-store.mjs summarize <evidenceDir>`): types, protocols,
//                          address CLASSES, states, selected-pair types. The raw evidence itself
//                          stays in the owner-only evidence directory and is never read here.
//
// It never measures anything itself. With missing prerequisites it reports BLOCKED
// or INVALID, never PASS. Usage: node scripts/p2p-signaling/analyze.mjs <runDir> [--json]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUCKET_MAX = 200;
export const BUCKET_WINDOW_MS = 60_000;
const SIGNALING = ['webrtc:offer', 'webrtc:answer', 'webrtc:ice-candidate'];
const MIN_CLIENTS = { P6: 25, P7: 25, P8: 25 };
const NEEDS_RELAY = new Set(['P2', 'P3', 'P8']);
const RATE_LIMIT_ENV = /^(RL_|MAX_WS_|MAX_UNAUTH_WS_|MAX_VOICE_PEERS)/;

const readJsonl = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line, i) => {
  try { return JSON.parse(line); } catch { throw new Error(`${path.basename(file)}:${i + 1}: not JSON`); }
});

export function loadRun(dir) {
  const header = JSON.parse(fs.readFileSync(path.join(dir, 'run-header.json'), 'utf8'));
  const files = fs.readdirSync(dir);
  const browser = files.filter((f) => /^browser-.+\.jsonl$/.test(f)).flatMap((f) => readJsonl(path.join(dir, f)));
  const redis = files.includes('redis-buckets.jsonl') ? readJsonl(path.join(dir, 'redis-buckets.jsonl')) : [];
  const nodeFiles = files.filter((f) => /^node-.+\.log$/.test(f));
  const nodeLines = nodeFiles.flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean));
  const iceSummary = files.includes('ice-summary.json') ? JSON.parse(fs.readFileSync(path.join(dir, 'ice-summary.json'), 'utf8')) : null;
  return { header, browser, redis, nodeLines, nodeCount: nodeFiles.length, iceSummary };
}

/** Prerequisites of §2/§2a/§7 that decide BLOCKED or INVALID before any verdict. */
export function prerequisiteProblems({ header, browser, redis = [], nodeCount = 0, iceSummary = null }) {
  const blocked = [];
  const invalid = [];
  const run = header.run;
  if (!/^P[1-8]$/.test(String(run))) invalid.push(`unknown run id ${run}`);
  const overridden = (header.limits && header.limits.overridden) || null;
  if (!Array.isArray(overridden)) invalid.push('run header lacks limits.overridden (the server limits.overridden log line)');
  else if (overridden.some((o) => RATE_LIMIT_ENV.test(String(o)))) invalid.push(`rate or socket limits overridden: ${overridden.filter((o) => RATE_LIMIT_ENV.test(String(o))).join(', ')}`);
  const clients = new Set(browser.map((r) => r.client).filter(Boolean));
  if (MIN_CLIENTS[run] && clients.size < MIN_CLIENTS[run]) blocked.push(`${run} needs ${MIN_CLIENTS[run]} clients, logs have ${clients.size}`);
  // External network evidence comes from the sanitized raw-ICE summary, not from the header.
  const ice = iceSummary;
  const keys = (o) => Object.keys((o) || {});
  if (!ice) blocked.push('no ice-summary.json: the opt-in raw ICE capture was not enabled or not summarized');
  else {
    if (!keys(ice.srflxAddressClasses).some((c) => c === 'ipv4-public' || c === 'ipv6-global')) blocked.push('no server-reflexive candidate with a public address: STUN not reachable from outside');
    if (NEEDS_RELAY.has(run) && !keys(ice.local).some((k) => k.startsWith('relay/'))) blocked.push(`${run} needs TURN, no relay candidate was gathered`);
    if (run === 'P8') {
      const policies = keys(ice.policies);
      if (!ice.peerConnections || policies.length !== 1 || policies[0] !== 'relay') blocked.push('P8 needs iceTransportPolicy "relay" on every peer connection');
      const pairs = keys(ice.selectedPairs);
      if (!pairs.length || pairs.some((k) => !k.startsWith('relay/'))) blocked.push('P8 needs every selected candidate pair to be relayed');
    }
    if (run === 'P3') {
      const fams = new Set(keys(ice.localAddressClasses).map((k) => k.split(':')[1]).filter((c) => /^(ipv4-(private|public|cgnat)|ipv6-(global|ula))$/.test(c)).map((c) => c.slice(0, 4)));
      if (!fams.has('ipv4') || !fams.has('ipv6')) blocked.push('P3 needs IPv4 and IPv6 candidates (host candidates hidden by mDNS do not count)');
    }
  }
  if (run === 'P3') {
    const ifs = (header.interfaces || []).filter((i) => !i.internal);
    const fams = new Set(ifs.map((i) => i.family));
    if (new Set(ifs.map((i) => i.name)).size < 2 || !fams.has('IPv4') || !fams.has('IPv6')) blocked.push('P3 needs a client with 2 interfaces and IPv4 + IPv6');
  }
  if (nodeCount < 2) blocked.push(`two Bridge nodes are required, logs from ${nodeCount}`);
  const users = header.testUserIds || [];
  if (!users.length) blocked.push('run header lists no testUserIds');
  else {
    const sampled = new Set(redis.map((r) => r.user));
    const missing = users.filter((u) => !sampled.has(u));
    if (missing.length) blocked.push(`no Redis bucket samples for ${missing.length} test user(s)`);
  }
  if (!browser.some((r) => r.dir)) blocked.push('no signaling records (socket-tap.js not injected or no peers)');
  return { blocked, invalid };
}

/** §6 results. */
export function computeResults({ header, browser, redis, nodeLines, iceSummary }) {
  const perPc = new Map();
  for (const r of browser.filter((x) => x.ev === 'cand')) {
    const k = `${r.client}#${r.pc}`;
    const m = perPc.get(k) || {};
    const key = `${r.type}/${r.protocol}`;
    m[key] = (m[key] || 0) + 1;
    perPc.set(k, m);
  }
  const sig = browser.filter((r) => r.dir && SIGNALING.includes(r.event));
  const perClientMinute = {};
  for (const r of sig) {
    const minute = Math.floor(r.t / 60_000);
    const c = (perClientMinute[r.client] ||= {});
    const m = (c[minute] ||= {});
    const key = `${r.dir} ${r.event}`;
    m[key] = (m[key] || 0) + 1;
  }
  const users = new Set(header.testUserIds || []);
  const peak = {};
  for (const r of redis) if (!users.size || users.has(r.user)) peak[r.user] = Math.max(peak[r.user] || 0, Number(r.bucket) || 0);
  const throttled = {};
  for (const line of nodeLines) {
    const m = /Socket global throttled: user=([^\s"]+)/.exec(line);
    if (m && (!users.size || users.has(m[1]))) throttled[m[1]] = (throttled[m[1]] || 0) + 1;
  }
  // Peer-connection recreation is not derivable: page.js 'created' does not record the remote peer.
  const effects = { iceFailed: 0, iceRestarts: 0, socketReconnects: 0 };
  const lastIce = new Map();
  for (const r of [...browser].sort((a, b) => a.t - b.t)) {
    const k = `${r.client}#${r.pc}`;
    if (r.ev === 'ice') {
      if (r.state === 'failed') effects.iceFailed++;
      if (r.state === 'checking' && lastIce.get(k) === 'disconnected') effects.iceRestarts++;
      lastIce.set(k, r.state);
    }
    if (r.ev === 'socket-connect') effects.socketReconnects++;
  }
  // Drops: one client's tx to socket P must arrive as rx at the client owning P.
  const owner = new Map();
  for (const r of browser) if (r.ev === 'socket-connect' && r.sid) owner.set(r.sid, r.client);
  const sidOf = new Map();
  for (const r of browser) if (r.ev === 'socket-connect' && r.sid) sidOf.set(r.client, r.sid);
  const flow = new Map();
  for (const r of sig) {
    const self = sidOf.get(r.client);
    if (!self || !r.peer) continue;
    const k = r.dir === 'tx' ? `${self}>${r.peer}|${r.event}` : `${r.peer}>${self}|${r.event}`;
    const f = flow.get(k) || { tx: 0, rx: 0 };
    f[r.dir]++;
    flow.set(k, f);
  }
  let dropped = 0; let unmatched = 0;
  for (const [k, f] of flow) {
    const to = k.split('|')[0].split('>')[1];
    if (!owner.has(to)) { unmatched += f.tx; continue; }
    dropped += Math.max(0, f.tx - f.rx);
  }
  effects.signalingDropped = dropped;
  effects.signalingToUnknownPeer = unmatched;
  // Socket connects beyond the first per client (a client may hold more than one socket).
  effects.socketReconnects = Math.max(0, effects.socketReconnects - new Set(browser.filter((r) => r.ev === 'socket-connect').map((r) => r.client)).size);
  const peakMax = Math.max(0, ...Object.values(peak));
  return { iceSummary: iceSummary || null, candidatesPerPc: Object.fromEntries(perPc), signalingPerClientMinute: perClientMinute, peakBucketPerUser: peak, peakBucketMax: peakMax, peakRatio: peakMax / BUCKET_MAX, throttledPerUser: throttled, clientEffects: effects };
}

/** §7 verdict for one run. Only P6–P8 can PASS; any throttle line is FAIL. */
export function verdict(run) {
  const { blocked, invalid } = prerequisiteProblems(run);
  if (invalid.length) return { status: 'INVALID', reasons: invalid };
  if (blocked.length) return { status: 'BLOCKED', reasons: blocked };
  const results = computeResults(run);
  const throttleTotal = Object.values(results.throttledPerUser).reduce((a, b) => a + b, 0);
  if (throttleTotal > 0) return { status: 'FAIL', reasons: [`${throttleTotal} throttled signaling events`], results };
  const { signalingToUnknownPeer, ...effects } = results.clientEffects;
  const effectTotal = Object.values(effects).reduce((a, b) => a + b, 0);
  if (results.peakBucketMax > BUCKET_MAX) {
    return effectTotal > 0
      ? { status: 'FAIL', reasons: [`peak bucket ${results.peakBucketMax} > ${BUCKET_MAX} with client effects`], results }
      : { status: 'REVIEW', reasons: [`peak bucket ${results.peakBucketMax} > ${BUCKET_MAX}, no client effect recorded`], results };
  }
  if (['P6', 'P7', 'P8'].includes(run.header.run)) {
    return { status: 'PASS', reasons: [`margin ${BUCKET_MAX - results.peakBucketMax} events per ${BUCKET_WINDOW_MS / 1000} s`], results };
  }
  return { status: 'OBSERVED', reasons: ['P1–P5 inform the estimate; acceptance is decided by P6–P8'], results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: analyze.mjs <runDir> [--json]'); process.exit(2); }
  const v = verdict(loadRun(dir));
  if (process.argv.includes('--json')) console.log(JSON.stringify(v, null, 2));
  else console.log(`${v.status}: ${v.reasons.join('; ')}`);
  process.exitCode = v.status === 'PASS' || v.status === 'OBSERVED' ? 0 : 1;
}
