#!/usr/bin/env node
// scripts/multinode/load-ceilings.mjs — P9-06 / X-P9-G: stepped load with recorded ceilings.
//
// Starts a disposable lab (real PostgreSQL + Redis + one or more Bridge nodes behind the routing proxy, from
// lib/cluster.mjs) and measures three scenarios in increasing steps until a step breaks its service objective:
//
//   1. connections — N authenticated Socket.IO connections opened at once: connect+auth time and failures;
//   2. realtime    — N senders in one channel, one message per sender per second, plus one listener:
//                    send→ack latency, send→delivery latency at the listener, losses;
//   3. history     — N concurrent HTTP reads of a channel's message history: latency and errors.
//
// A step PASSES when errors ≤ 1% and p95 ≤ the scenario's objective. The CEILING is the last passing step.
// Results are JSON lines (one per step) plus a summary; the hardware is recorded with them, because a ceiling
// only means something for the machine it was measured on.
//
// Rate limits: the lab loads the repo's canonical E2E limits (scripts/e2e-server.js) so per-user/IP abuse limits
// do not end the run before capacity does. These are CAPACITY numbers, not abuse-policy numbers.
//
// History runs after realtime, which leaves the channel with real messages to read.
//
// Usage (inside the lab environment, repo root as cwd):
//   node scripts/multinode/load-ceilings.mjs <workDir> [--nodes=A] [--steps=connections:50,100,200,400 ...]

import { cpus, totalmem, platform, release } from 'node:os';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const fromRepo = (file) => import(pathToFileURL(resolve(file)).href);
const { Cluster } = await fromRepo('scripts/multinode/lib/cluster.mjs');
const { RoutingProxy } = await fromRepo('scripts/multinode/lib/proxy.mjs');
const { connectSocket, makeServer, mutate, register, request, rnd } = await fromRepo('scripts/multinode/lib/client.mjs');

// ── Pure helpers (unit-tested in load-ceilings.test.mjs) ───────────────────────────────────────────────────────
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarize(samplesMs, attempts, failures) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const round = (v) => (v === null ? null : Math.round(v * 10) / 10);
  return {
    attempts, failures, errorRate: attempts ? failures / attempts : 0,
    p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), p99: round(percentile(sorted, 99)),
    max: round(sorted.length ? sorted[sorted.length - 1] : null),
  };
}

/** A step passes when errors ≤ maxErrorRate and p95 ≤ p95Ms (a step with no successful sample fails). */
export function stepPasses(summary, objective) {
  return summary.p95 !== null && summary.errorRate <= objective.maxErrorRate && summary.p95 <= objective.p95Ms;
}

/** Last passing step before the first failing one (later steps are not run once one fails). */
export function ceilingOf(results) {
  let ceiling = null;
  for (const r of results) { if (!r.pass) break; ceiling = r.step; }
  return ceiling;
}

export function parseSteps(argv, defaults) {
  const out = { ...defaults };
  for (const arg of argv) {
    const m = /^--steps=(connections|realtime|history|mixed):(\d+(?:,\d+)*)$/.exec(arg);
    if (m) out[m[1]] = m[2].split(',').map(Number);
  }
  for (const [k, v] of Object.entries(out)) {
    if (!Array.isArray(v) || !v.length || v.some((n) => !Number.isSafeInteger(n) || n < 1 || n > 5000)) throw new RangeError(`invalid steps for ${k}`);
  }
  return out;
}

export const OBJECTIVES = {
  connections: { p95Ms: 2000, maxErrorRate: 0.01 },
  realtime: { p95Ms: 500, maxErrorRate: 0.01 },
  history: { p95Ms: 500, maxErrorRate: 0.01 },
};
export const CONNECT_WAVE = 80;
export const DEFAULT_STEPS = { connections: [50, 100, 200, 400, 800], realtime: [5, 10, 20, 40, 80], history: [10, 20, 40, 80, 160] };
export const MIXED_STEPS = { mixed: [10, 20, 40, 80] };
export const MIXED_OBJECTIVES = { p95Ms: 1000, maxErrorRate: 0.01 };

/** Worst-case composite of scenario summaries: total attempts/failures, worst p95/max, and the parts. */
export function combineSummaries(summaries) {
  const parts = Array.isArray(summaries) ? summaries : [];
  const attempts = parts.reduce((n, s) => n + (s?.attempts ?? 0), 0);
  const failures = parts.reduce((n, s) => n + (s?.failures ?? 0), 0);
  const p95s = parts.map((s) => s?.p95).filter((v) => v !== null && v !== undefined);
  const maxes = parts.map((s) => s?.max).filter((v) => v !== null && v !== undefined);
  return {
    attempts, failures,
    errorRate: attempts ? failures / attempts : 0,
    p95: p95s.length ? Math.max(...p95s) : null,
    max: maxes.length ? Math.max(...maxes) : null,
    components: parts.map((s, i) => ({
      index: i, attempts: s?.attempts ?? 0, failures: s?.failures ?? 0,
      errorRate: s?.errorRate ?? 0, p95: s?.p95 ?? null, max: s?.max ?? null,
    })),
  };
}

/** A soak is stable only when every expected window passed and the window count matches exactly. */
export function summarizeSoak(results, expectedWindows) {
  const parts = Array.isArray(results) ? results : [];
  const expected = Number.isFinite(expectedWindows) ? expectedWindows : parts.length;
  const windows = parts.map((r, i) => ({
    window: r?.window ?? i + 1,
    p95: r?.p95 ?? null,
    errorRate: r?.errorRate ?? 0,
    pass: r?.pass === true,
    attempts: r?.attempts ?? 0,
    failures: r?.failures ?? 0,
  }));
  const stable = windows.length === expected && windows.length > 0 && windows.every((w) => w.pass);
  const p95s = windows.map((w) => w.p95).filter((v) => v !== null && v !== undefined);
  const errorRates = windows.map((w) => w.errorRate);
  return {
    kind: 'soak',
    windows: windows.length,
    expectedWindows: expected,
    stable,
    passed: stable,
    minP95: p95s.length ? Math.min(...p95s) : null,
    maxErrorRate: errorRates.length ? Math.max(...errorRates) : 0,
    windowsDetail: windows,
  };
}

/** Resident memory of a process in MiB from Linux's /proc, or null where it cannot be read. */
export function rssMiB(pid, read = (path) => readFileSync(path, 'utf8')) {
  try {
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(read(`/proc/${pid}/status`));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

/**
 * How the nodes' memory moved over a soak: from the first window after warm-up to the last. A steady server ends
 * near where it started; a leak grows with every window.
 */
export function memoryDrift(windows, warmup = 1) {
  const seen = (Array.isArray(windows) ? windows : []).map((w) => w?.rssMiB).filter((v) => Number.isFinite(v));
  if (seen.length <= warmup) return null;
  const after = seen.slice(warmup);
  const first = after[0];
  const last = after.at(-1);
  return { firstMiB: first, lastMiB: last, peakMiB: Math.max(...after), growthMiB: last - first, perHourMiB: null };
}

export function checkpointDocument(summary) {
  return {
    kind: 'checkpoint',
    version: 1,
    created: new Date().toISOString(),
    hardware: summary?.hardware ?? null,
    objectives: summary?.objectives ?? OBJECTIVES,
    labLimits: summary?.labLimits ?? null,
    topology: summary?.topology ?? null,
    scenarios: summary?.scenarios ?? {},
  };
}

export function parseCheckpoint(text) {
  let doc;
  try { doc = JSON.parse(text); }
  catch (err) { throw new Error(`checkpoint is not valid JSON: ${err.message}`); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.kind !== 'checkpoint') {
    throw new TypeError('checkpoint kind must be "checkpoint"');
  }
  if (doc.version !== 1) throw new RangeError(`unsupported checkpoint version ${JSON.stringify(doc.version)}`);
  if (!doc.scenarios || typeof doc.scenarios !== 'object' || Array.isArray(doc.scenarios)) {
    throw new TypeError('checkpoint scenarios must be an object');
  }
  return doc;
}

export function completedScenarios(checkpoint) {
  if (!checkpoint || checkpoint.kind !== 'checkpoint' || !checkpoint.scenarios || typeof checkpoint.scenarios !== 'object' || Array.isArray(checkpoint.scenarios)) {
    throw new TypeError('completedScenarios expects a parsed checkpoint');
  }
  return Object.entries(checkpoint.scenarios)
    .filter(([, s]) => s && s.complete === true)
    .map(([name]) => name);
}

export function parseRunOptions(argv) {
  const opts = { checkpoint: null, resume: null, soakMinutes: null, soakWindowSeconds: 60, soakSenders: null, noS3: false };
  for (const arg of argv) {
    if (arg === '--no-s3') { opts.noS3 = true; continue; }
    let m = /^--checkpoint=(.+)$/.exec(arg);
    if (m) { opts.checkpoint = m[1]; continue; }
    m = /^--resume=(.+)$/.exec(arg);
    if (m) { opts.resume = m[1]; continue; }
    m = /^--soak-minutes=(\d+(?:\.\d+)?)$/.exec(arg);
    if (m) { opts.soakMinutes = Number(m[1]); continue; }
    m = /^--soak-window-seconds=(\d+)$/.exec(arg);
    if (m) { opts.soakWindowSeconds = Number(m[1]); continue; }
    m = /^--soak-senders=(\d+)$/.exec(arg);
    if (m) { opts.soakSenders = Number(m[1]); continue; }
  }
  if (opts.soakMinutes !== null && (!Number.isFinite(opts.soakMinutes) || opts.soakMinutes <= 0)) throw new RangeError('--soak-minutes must be > 0');
  if (!Number.isInteger(opts.soakWindowSeconds) || opts.soakWindowSeconds < 1) throw new RangeError('--soak-window-seconds must be a positive integer');
  if (opts.soakSenders !== null && (!Number.isInteger(opts.soakSenders) || opts.soakSenders < 1)) throw new RangeError('--soak-senders must be a positive integer');
  return opts;
}

// ── Scenarios ──────────────────────────────────────────────────────────────────────────────────────────────────
async function freePort() {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = socket.address().port;
  await new Promise((ok) => socket.close(ok));
  return port;
}

async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

// Seeding is setup, not a measured scenario: modest concurrency, and a 429 ("busy", e.g. the per-IP registration
// lock) is honoured with a short wait like a real client would. A 5xx is never retried — it fails the run.
async function registerPolitely(origin, prefix) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await register(origin, `${prefix}${rnd().slice(0, 4)}`); }
    catch (err) {
      if (!/^register 429 /.test(String(err?.message)) || attempt >= 8) throw err;
      await sleep(250 * (attempt + 1));
    }
  }
}

async function users(origin, n, prefix) {
  return inBatches(Array.from({ length: n }, (_, i) => i), 5, () => registerPolitely(origin, prefix));
}

/**
 * The server answers a send with `message:ack`, or refuses it with an event that carries the same ackId
 * (`error:timeout` for a held/timed-out member). Resolves { ok, payload, refusedBy } or null on silence.
 */
function ackOrRefusal(socket, ackId, ms) {
  return new Promise((resolve) => {
    const events = ['message:ack', 'error:timeout'];
    const handlers = new Map();
    const done = (value) => { clearTimeout(timer); for (const [e, h] of handlers) socket.off(e, h); resolve(value); };
    for (const e of events) {
      const h = (p) => { if (p?.ackId === ackId) done(e === 'message:ack' && !p.error ? { ok: true, payload: p } : { ok: false, payload: p, refusedBy: e }); };
      handlers.set(e, h);
      socket.on(e, h);
    }
    const timer = setTimeout(() => done(null), ms);
  });
}

/**
 * Members join at a realistic pace: 2 per second stays under the default raid threshold (30 accounts in 10 s).
 * Joining 80 brand-new accounts in a few seconds IS a raid, and Bridge correctly holds such a cohort from posting
 * (lib/raidProtection.ts, balanced mode) — a capacity run must not measure that protection instead.
 */
async function joinPaced(origin, owner, serverId, members) {
  const inv = await mutate(origin, 'POST', '/api/servers/invites', owner.token, { serverId });
  if (inv.status >= 300) throw new Error(`invite ${inv.status}`);
  for (const m of members) {
    const u = await mutate(origin, 'POST', `/api/servers/invites/${inv.body.code}/use`, m.token, {});
    if (u.status >= 300) throw new Error(`invite use ${u.status} ${JSON.stringify(u.body)}`);
    await sleep(500);
  }
}

async function scenarioConnections(origin, pool, n) {
  const subset = pool.slice(0, n);
  const samples = [];
  let failures = 0;
  const sockets = [];
  // Waves of at most CONNECT_WAVE simultaneous handshakes (under the per-IP pre-auth guard, max 100), while every
  // earlier connection STAYS OPEN: the step measures connect+auth time with N connections held by one node.
  await inBatches(subset, CONNECT_WAVE, async (u) => {
    const t0 = performance.now();
    try { sockets.push(await connectSocket(origin, u.token, { timeoutMs: 10_000 })); samples.push(performance.now() - t0); }
    catch { failures += 1; }
  });
  for (const s of sockets) s.close();
  await sleep(500);
  return summarize(samples, n, failures);
}

async function runRealtimeTrafficSockets(senders, listener, room, seconds) {
  listener.emit('channel:join', room.channelId);
  for (const s of senders) s.emit('channel:join', room.channelId);
  await sleep(1000);
  // Probe: how long until the node acknowledges ONE message (e.g. while it is still busy after a mass disconnect).
  const probeStart = performance.now();
  const probeAckId = rnd();
  const probe = await (() => {
    const ack = ackOrRefusal(senders[0], probeAckId, 60_000);
    senders[0].emit('message:send', { channelId: room.channelId, serverId: room.serverId, content: `probe ${rnd()}`, ackId: probeAckId });
    return ack;
  })();
  const firstAckMs = probe?.ok ? Math.round(performance.now() - probeStart) : null;
  const probeRefusal = probe && !probe.ok ? `${probe.refusedBy}: ${JSON.stringify(probe.payload).slice(0, 120)}` : null;
  const rateLimited = [];
  for (const s of senders) s.on('error:ratelimit', (e) => { if (rateLimited.length < 5) rateLimited.push(JSON.stringify(e).slice(0, 160)); });
  const sentAt = new Map();
  const delivery = [];
  listener.on('message:new', (m) => {
    const t0 = sentAt.get(m?.content);
    if (t0 !== undefined) { delivery.push(performance.now() - t0); sentAt.delete(m.content); }
  });
  const ackSamples = [];
  const reasons = new Set();
  const serverErrors = [];
  for (const s of senders) s.on('error', (e) => { if (serverErrors.length < 5) serverErrors.push(JSON.stringify(e).slice(0, 160)); });
  let failures = 0;
  let attempts = 0;
  const tasks = [];
  for (let sec = 0; sec < seconds; sec += 1) {
    for (const s of senders) {
      attempts += 1;
      const content = `load ${rnd()}`;
      const ackId = rnd();
      const t0 = performance.now();
      sentAt.set(content, t0);
      const ack = ackOrRefusal(s, ackId, 8_000);
      s.emit('message:send', { channelId: room.channelId, serverId: room.serverId, content, ackId });
      tasks.push(ack.then((a) => {
        if (a?.ok) { ackSamples.push(performance.now() - t0); return; }
        failures += 1;
        const why = a ? `refused by ${a.refusedBy}: ${JSON.stringify(a.payload).slice(0, 120)}` : 'no answer within 8 s';
        if (reasons.size < 5) reasons.add(why);
      }));
    }
    await sleep(1000);
  }
  await Promise.all(tasks);
  await sleep(1500);
  const lost = sentAt.size; // acknowledged or not, never delivered to the listener
  const ack = summarize(ackSamples, attempts, failures);
  const deliver = summarize(delivery, attempts, lost);
  return { ack, deliver, firstAckMs,
    ...(probeRefusal ? { probeRefusal } : {}), ...(reasons.size ? { failureReasons: [...reasons] } : {}), ...(serverErrors.length ? { socketErrors: serverErrors } : {}),
    ...(rateLimited.length ? { rateLimited } : {}) };
}

async function runRealtimeTraffic(origin, owner, members, room, n, seconds) {
  const senders = await Promise.all(members.slice(0, n).map((u) => connectSocket(origin, u.token, { timeoutMs: 10_000 })));
  const listener = await connectSocket(origin, owner.token, { timeoutMs: 10_000 });
  const traffic = await runRealtimeTrafficSockets(senders, listener, room, seconds);
  for (const s of [...senders, listener]) s.close();
  return traffic;
}

/** The step's verdict uses the worse of ack and delivery. */
function realtimeVerdict(traffic) {
  const { ack, deliver, ...rest } = traffic;
  return { ...ack, delivery: deliver, p95: Math.max(ack.p95 ?? Infinity, deliver.p95 ?? Infinity), errorRate: Math.max(ack.errorRate, deliver.errorRate),
    firstAckMs: traffic.firstAckMs, ...(rest.probeRefusal ? { probeRefusal: rest.probeRefusal } : {}), ...(rest.failureReasons?.length ? { failureReasons: rest.failureReasons } : {}), ...(rest.socketErrors?.length ? { socketErrors: rest.socketErrors } : {}),
    ...(rest.rateLimited?.length ? { rateLimited: rest.rateLimited } : {}) };
}

async function scenarioRealtime(origin, owner, members, room, n, seconds) {
  return realtimeVerdict(await runRealtimeTraffic(origin, owner, members, room, n, seconds));
}

async function scenarioMixed(origin, owner, members, room, n, seconds) {
  // Connections + realtime + history at once: n sender sockets (also the connection wave), a listener, and n history readers.
  const subset = members.slice(0, n);
  const connectionSamples = [];
  let connectionFailures = 0;
  const connections = [];
  await inBatches(subset, CONNECT_WAVE, async (u) => {
    const t0 = performance.now();
    try { connections.push(await connectSocket(origin, u.token, { timeoutMs: 10_000 })); connectionSamples.push(performance.now() - t0); }
    catch { connectionFailures += 1; }
  });
  const listener = await connectSocket(origin, owner.token, { timeoutMs: 10_000 });
  const historyPromise = scenarioHistory(origin, owner, room, n, seconds);
  const trafficPromise = runRealtimeTrafficSockets(connections, listener, room, seconds);
  const [history, traffic] = await Promise.all([historyPromise, trafficPromise]);
  for (const s of [...connections, listener]) s.close();
  const connectionsSummary = summarize(connectionSamples, n, connectionFailures);
  const ack = realtimeVerdict(traffic);
  const combined = combineSummaries([connectionsSummary, ack, history]);
  return { ...combined, components: { connections: connectionsSummary, realtime: ack, history }, firstAckMs: ack.firstAckMs, ...(ack.probeRefusal ? { probeRefusal: ack.probeRefusal } : {}) };
}

async function scenarioHistory(origin, owner, room, n, seconds) {
  const path = `/api/channels/${room.channelId}/messages?limit=50`;
  const samples = [];
  let failures = 0;
  let attempts = 0;
  const end = Date.now() + seconds * 1000;
  await Promise.all(Array.from({ length: n }, async () => {
    while (Date.now() < end) {
      attempts += 1;
      const t0 = performance.now();
      try {
        const r = await request(origin, 'GET', path, { token: owner.token });
        if (r.status === 200) samples.push(performance.now() - t0); else failures += 1;
      } catch { failures += 1; }
    }
  }));
  return summarize(samples, attempts, failures);
}

// ── Runner ─────────────────────────────────────────────────────────────────────────────────────────────────────
async function main() {
  const [workDir, ...rest] = process.argv.slice(2);
  if (!workDir) throw new Error('usage: load-ceilings.mjs <workDir> [--nodes=A,B] [--steps=...] [--soak-minutes=..] [--soak-window-seconds=..] [--soak-senders=..] [--checkpoint=..] [--resume=..]');
  const nodes = (rest.find((a) => a.startsWith('--nodes='))?.slice(8) ?? 'A').split(',');
  const steps = parseSteps(rest, DEFAULT_STEPS);
  const opts = parseRunOptions(rest);
  const script = readFileSync(resolve('scripts/e2e-server.js'), 'utf8');
  const limits = Object.fromEntries([...script.matchAll(/^[ \t]+((?:RL_[A-Z0-9_]+|MAX_REG_PER_HOUR|MAX_WS_PER_[A-Z]+)): process\.env\.E2E_[A-Z0-9_]+ \|\| '(\d+)',\r?$/gm)].map(([, k, v]) => [k, v]));
  if (!limits.RL_SETTINGS_MAX) throw new Error('canonical E2E limits not found');
  // Every simulated client shares ONE source IP here, so per-IP connection guards (MAX_WS_PER_IP, and the pre-auth
  // MAX_UNAUTH_WS_PER_IP that has no E2E value) would measure the DoS guard, not capacity. Lifted in this disposable
  // lab only and reported in the summary; product defaults are unchanged (10 and 3).
  // The server refuses values above its own validated maximums (1000 and 100), so the lab uses exactly those.
  Object.assign(limits, { MAX_WS_PER_IP: '1000', MAX_UNAUTH_WS_PER_IP: '100' });
  const basePort = await freePort();
  // One node: clients talk to it directly. The lab's routing proxy and PostgreSQL fault proxy are Node TCP proxies
  // running INSIDE this (busy) harness process; measured 2026-11-25 they made every DB round trip wait on the
  // harness's own event loop, so a capacity run bypasses both. Multi-node runs keep the routing proxy.
  const direct = nodes.length === 1;
  const origin = direct ? `http://127.0.0.1:${basePort + 1}` : `http://127.0.0.1:${basePort}`;
  const hardware = { cpus: cpus().length, cpuModel: cpus()[0]?.model, memGiB: Math.round(totalmem() / 2 ** 30), platform: `${platform()} ${release()}`, nodes };
  console.log(JSON.stringify({ kind: 'hardware', ...hardware }));
  const cluster = new Cluster({ nodes, basePort, workDir: mkdtempSync(`${workDir}/load-lab.`),
    pgPort: await freePort(), pgProxyPort: await freePort(), redisPort: await freePort(), s3Port: await freePort(),
    env: { BASE_URL: origin, ALLOWED_ORIGINS: origin, ACCESS_TOKEN_TTL: '6h', MEDIASOUP_WORKERS: '1', LOG_LEVEL: 'warn', ...limits } });
  cluster.extraEnv.DATABASE_URL = cluster.directDatabaseUrl; // nodes connect to PostgreSQL directly
  const proxy = direct ? null : new RoutingProxy({ port: basePort, host: '127.0.0.1', mode: 'round-robin',
    nodes: nodes.map((name) => ({ name, host: '127.0.0.1', port: cluster.nodePort(name) })) });
  const objectives = steps.mixed ? { ...OBJECTIVES, mixed: MIXED_OBJECTIVES } : OBJECTIVES;
  const summary = { kind: 'summary', hardware, objectives, labLimits: limits, topology: { directToNode: direct, database: 'direct' }, ceilings: {} };
  if (opts.checkpoint || opts.resume || opts.soakMinutes !== null) summary.scenarios = {};
  const prior = opts.resume ? parseCheckpoint(readFileSync(resolve(opts.resume), 'utf8')) : null;
  if (prior) console.log(JSON.stringify({ kind: 'resume', skipped: completedScenarios(prior) }));
  const writeCheckpoint = () => {
    if (!opts.checkpoint) return;
    writeFileSync(resolve(opts.checkpoint), JSON.stringify(checkpointDocument(summary), null, 2));
  };
  try {
    await cluster.startPostgres();
    await cluster.startRedis();
    // Without an S3 server here (--no-s3, one node only), files stay on the node's disk; messages never touch them.
    if (opts.noS3) {
      if (nodes.length !== 1) throw new Error('--no-s3 needs exactly one node: several nodes share their files through S3');
      Object.assign(cluster.extraEnv, { CDN_PROVIDER: 'local', PRIVATE_STORAGE_PROVIDER: 'local', BRIDGE_MULTI_NODE: 'false' });
      summary.topology.storage = 'local disk (--no-s3)';
    } else {
      await cluster.startS3();
    }
    cluster.migrate();
    for (const n of nodes) await cluster.startNode(n);
    await proxy?.start();
    const mixedSteps = steps.mixed ?? [];
    // The soak's senders must be members too: a sender who is not one is refused, which measures nothing.
    const soakSenders = opts.soakMinutes !== null ? [opts.soakSenders ?? Math.max(...steps.realtime)] : [];
    const maxUsers = Math.max(...steps.connections, ...steps.realtime, ...mixedSteps, ...soakSenders);
    const owner = await register(origin, 'ldo');
    const pool = await users(origin, maxUsers, 'ld');
    const room = await makeServer(origin, owner, []);
    await joinPaced(origin, owner, room.serverId, pool.slice(0, Math.max(...steps.realtime, ...mixedSteps, ...soakSenders)));

    const run = async (name, fn) => {
      const priorResult = prior?.scenarios?.[name];
      if (priorResult?.complete) {
        summary.ceilings[name] = { ceiling: priorResult.ceiling ?? null, lastStep: priorResult.lastStep ?? null, brokeAt: priorResult.brokeAt ?? null };
        if (summary.scenarios) summary.scenarios[name] = priorResult;
        console.log(JSON.stringify({ kind: 'scenario-skipped', scenario: name, ceiling: priorResult.ceiling ?? null }));
        return [];
      }
      const results = [];
      for (const step of steps[name]) {
        let s;
        // A scenario that throws (e.g. cannot even connect) is a failed step, not an aborted run.
        try { s = await fn(step); }
        catch (err) { s = { ...summarize([], step, step), error: String(err?.message ?? err) }; }
        const pass = stepPasses(s, objectives[name] ?? MIXED_OBJECTIVES);
        const line = { kind: 'step', scenario: name, step, pass, ...s };
        results.push(line);
        console.log(JSON.stringify(line));
        if (!pass) break;
      }
      summary.ceilings[name] = { ceiling: ceilingOf(results), lastStep: results.at(-1)?.step ?? null, brokeAt: results.find((r) => !r.pass)?.step ?? null };
      if (summary.scenarios) summary.scenarios[name] = { complete: results.length > 0, ceiling: summary.ceilings[name].ceiling, lastStep: summary.ceilings[name].lastStep, brokeAt: summary.ceilings[name].brokeAt, results };
      writeCheckpoint();
    };
    await run('connections', (n) => scenarioConnections(origin, pool, n));
    await run('realtime', (n) => scenarioRealtime(origin, owner, pool, room, n, 10));
    await run('history', (n) => scenarioHistory(origin, owner, room, n, 10));
    if (steps.mixed) await run('mixed', (n) => scenarioMixed(origin, owner, pool, room, n, 10));

    if (opts.soakMinutes !== null) {
      const senders = opts.soakSenders ?? Math.max(...steps.realtime);
      const budgetMs = opts.soakMinutes * 60_000;
      const windowMs = opts.soakWindowSeconds * 1000;
      const expectedWindows = Math.max(1, Math.ceil(budgetMs / windowMs));
      const started = Date.now();
      const windows = [];
      // Counted in windows of load, not in time: each window has a moment of its own before and after the load, and a
      // time budget ended the run short of its windows (96 of 100 in 100 minutes, 2026-12-29), which read as unstable.
      while (windows.length < expectedWindows) {
        const remainingMs = budgetMs - windows.reduce((sum, one) => sum + one.seconds * 1000, 0);
        const seconds = Math.max(1, Math.min(opts.soakWindowSeconds, Math.ceil(remainingMs / 1000)));
        let s;
        try { s = await scenarioRealtime(origin, owner, pool, room, senders, seconds); }
        catch (err) { s = { ...summarize([], senders, senders), error: String(err?.message ?? err) }; }
        const pass = stepPasses(s, OBJECTIVES.realtime);
        // Every node's resident memory after the window, summed: whether a long run leaks.
        const rss = nodes.map((name) => rssMiB(cluster.nodes.get(name)?.proc?.pid));
        const rssTotal = rss.every((v) => v !== null) ? rss.reduce((a, b) => a + b, 0) : null;
        const window = { window: windows.length + 1, seconds, pass, rssMiB: rssTotal, ...s };
        windows.push(window);
        console.log(JSON.stringify({ kind: 'soak-window', ...window }));
        if (!pass) break;
      }
      const soak = summarizeSoak(windows, expectedWindows);
      const memory = memoryDrift(windows);
      if (memory) memory.perHourMiB = Math.round(memory.growthMiB / Math.max(1 / 60, (Date.now() - started) / 3_600_000));
      soak.memory = memory;
      summary.soak = soak;
      console.log(JSON.stringify({ kind: 'soak-summary', ...soak, elapsedMs: Date.now() - started, senders }));
      if (summary.scenarios) summary.scenarios.soak = { complete: soak.stable === true, ceiling: soak.minP95, lastStep: windows.at(-1)?.window ?? null, brokeAt: windows.find((w) => !w.pass)?.window ?? null, results: windows };
      writeCheckpoint();
    }
  } finally {
    try { await proxy?.stop(); } finally { await cluster.down(); }
  }
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main().catch((err) => { console.error(err); process.exitCode = 1; });
}
