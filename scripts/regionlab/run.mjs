#!/usr/bin/env node
// scripts/regionlab/run.mjs — two regions on one host: replication, regional failover, fencing and recovery.
//
// The owner's decision of 2026-12-27: prove the multi-region architecture on local multi-node environments
// and free CI; buy no second region. This lab is that proof. It is not a second physical region: no WAN
// latency, no real network partition between hosts, one disk. That acceptance stays an external blocker.
//
//   region eu: PostgreSQL primary (port 57401) and a Bridge node (3311)
//   region us: PostgreSQL streaming standby (57402, pg_basebackup) and a Bridge node (3312)
//   one Redis (57479) for both. Both nodes have DATABASE_URLS="eu=…,us=…" (server/db/postgres/primaryFinder.ts).
//
// What it checks, in order: streaming replication; both nodes write to eu and report the regions; a write
// through us lands on eu and reaches us; promotion is refused while eu takes writes; region eu is lost (its
// database and its node stop); us promotes with server/db/region-failover.ts; the us node follows without a
// restart and data written before the loss is there; the old eu primary comes back on its old timeline and is
// fenced (no write reaches it); the eu node comes back and writes to us; eu is rejoined as a standby with
// pg_rewind and receives what was written meanwhile.
//
//   cd server && npm run build && cd .. && node scripts/regionlab/run.mjs [--work DIR] [--out DIR] [--keep]
// Needs PostgreSQL binaries (/usr/lib/postgresql/*/bin or MN_PG_BIN) and redis-server.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { findPgBin, runPg, run, waitFor, portOpen, sleep, SERVER } from '../multinode/lib/cluster.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const WORK = path.resolve(opt('--work', fs.mkdtempSync('/tmp/bridge-regionlab-')));
const OUT = path.resolve(opt('--out', path.join(WORK, 'report')));
const KEEP = args.includes('--keep');
const PG_USER = process.env.MN_PG_OS_USER || (process.getuid?.() === 0 ? 'postgres' : null);
const PASSWORD = 'rl_pg_password';
const DB = 'bridge_rl';
const PORTS = { eu: 57401, us: 57402 };
const NODE_PORTS = { eu: 3311, us: 3312 };
const REDIS_PORT = 57479;
const pgBin = findPgBin();
if (!pgBin) { console.error('PostgreSQL binaries not found (set MN_PG_BIN)'); process.exit(2); }

fs.mkdirSync(path.join(WORK, 'logs'), { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const pgRoot = PG_USER ? path.join('/var/lib/postgresql', 'bridge-regionlab', path.basename(WORK)) : path.join(WORK, 'pg');
const dataOf = (region) => path.join(pgRoot, region, 'data');
const urlOf = (region) => `postgresql://bridge:${PASSWORD}@127.0.0.1:${PORTS[region]}/${DB}`;
const DATABASE_URLS = `eu=${urlOf('eu')},us=${urlOf('us')}`;

const checks = [];
const measures = {};
function check(name, ok, detail = '') {
  checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 160)})` : ''}`);
  return ok;
}

// ── PostgreSQL ──────────────────────────────────────────────────────────────
const pgEnv = { ...process.env, PGPASSWORD: PASSWORD, LC_ALL: 'C' };
const pg = (cmd, a) => runPg(path.join(pgBin, cmd), a, { env: pgEnv });
function psql(region, sql, db = DB) {
  const r = spawnSync('psql', ['-h', '127.0.0.1', '-p', String(PORTS[region]), '-U', 'bridge', '-d', db, '-tAc', sql], { encoding: 'utf8', env: pgEnv });
  if (r.status !== 0) throw new Error(`psql ${region}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
const tryPsql = (region, sql) => { try { return psql(region, sql); } catch { return null; } };
function pgStart(region) { pg('pg_ctl', ['-D', dataOf(region), '-l', path.join(pgRoot, region, 'postgres.log'), '-w', 'start']); }
function pgStop(region, mode = 'fast') { pg('pg_ctl', ['-D', dataOf(region), '-m', mode, '-w', 'stop']); }
const conf = (region) => [
  `port = ${PORTS[region]}`, `listen_addresses = '127.0.0.1'`, `unix_socket_directories = '${path.join(pgRoot, region)}'`,
  'wal_level = replica', 'max_wal_senders = 10', 'wal_keep_size = 256MB', 'hot_standby = on', 'wal_log_hints = on',
  'max_connections = 200', 'fsync = on', '',
].join('\n');
const appendAsPg = (file, text) => {
  fs.appendFileSync(file, text);
  if (PG_USER) run('chown', [`${PG_USER}:`, file]);
};
const writeAsPg = (file, text) => {
  fs.writeFileSync(file, text);
  if (PG_USER) run('chown', [`${PG_USER}:`, file]);
};
const conninfo = (from, name) => `host=127.0.0.1 port=${PORTS[from]} user=bridge password=${PASSWORD} application_name=${name}`;

function makePrimary() {
  fs.mkdirSync(path.join(pgRoot, 'eu'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pgRoot, 'us'), { recursive: true, mode: 0o700 });
  const pw = path.join(pgRoot, 'pgpw');
  fs.writeFileSync(pw, `${PASSWORD}\n`);
  if (PG_USER) run('chown', ['-R', `${PG_USER}:`, pgRoot]);
  pg('initdb', ['-D', dataOf('eu'), '-U', 'bridge', '--pwfile', pw, '-A', 'scram-sha-256', '--no-sync']);
  appendAsPg(path.join(dataOf('eu'), 'postgresql.conf'), conf('eu'));
  pgStart('eu');
  psql('eu', `CREATE DATABASE ${DB}`, 'postgres');
}

function makeStandby(region, from) {
  if (fs.existsSync(dataOf(region))) fs.rmSync(dataOf(region), { recursive: true, force: true });
  pg('pg_basebackup', ['-h', '127.0.0.1', '-p', String(PORTS[from]), '-U', 'bridge', '-D', dataOf(region), '-X', 'stream', '-c', 'fast']);
  appendAsPg(path.join(dataOf(region), 'postgresql.conf'), `\n${conf(region)}`);
  appendAsPg(path.join(dataOf(region), 'postgresql.auto.conf'), `\nprimary_conninfo = '${conninfo(from, region)}'\n`);
  writeAsPg(path.join(dataOf(region), 'standby.signal'), '');
  pgStart(region);
}

// ── Redis and Bridge ────────────────────────────────────────────────────────
let redis = null;
const nodes = {};
async function startRedis() {
  if (await portOpen(REDIS_PORT)) throw new Error('the Redis port is in use');
  redis = spawn('redis-server', ['--port', String(REDIS_PORT), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await waitFor(() => portOpen(REDIS_PORT), { label: 'redis', timeoutMs: 8000 });
}

function nodeEnv(region) {
  const base = `http://localhost:${NODE_PORTS[region]}`;
  return {
    ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(NODE_PORTS[region]), INSTANCE_ID: `rl-${region}`,
    BRIDGE_REGION: region, BRIDGE_REGIONS: 'eu,us',
    DATABASE_URL: urlOf('eu'), DATABASE_URLS, BRIDGE_DB_PRIMARY_CHECK_MS: '500',
    REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
    JWT_SECRET: 'regionlab-jwt-secret-0123456789abcdef0123', REFRESH_SECRET: 'regionlab-refresh-secret-0123456789abcdef',
    AP_ENCRYPTION_KEY: 'ab'.repeat(32), FEDERATION_SECRET: 'regionlab-federation-secret-0123456789ab', METRICS_SECRET: 'regionlab-metrics',
    BRIDGE_UPLOAD_ROOT: path.join(WORK, 'uploads'), BASE_URL: base, INSTANCE_URL: base, ALLOWED_ORIGINS: base,
    WEBAUTHN_RP_ID: 'localhost', WEBAUTHN_ORIGIN: base, LOG_LEVEL: 'info',
    RL_REGISTER_MAX: '10000', MAX_REG_PER_HOUR: '10000', RL_LOGIN_MAX: '1000',
  };
}

async function startNode(region) {
  fs.mkdirSync(path.join(WORK, 'uploads'), { recursive: true });
  const log = fs.openSync(path.join(WORK, 'logs', `node-${region}.log`), 'a');
  const proc = spawn(process.execPath, ['dist/index.js'], { cwd: SERVER, env: nodeEnv(region), stdio: ['ignore', log, log] });
  fs.closeSync(log);
  nodes[region] = proc;
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`node ${region} exited`);
    return (await fetch(`http://127.0.0.1:${NODE_PORTS[region]}/api/health/ready`).catch(() => null))?.ok;
  }, { label: `node ${region} ready`, timeoutMs: 90_000, intervalMs: 250 });
}

async function stopNode(region) {
  const proc = nodes[region];
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGKILL');
  await waitFor(() => proc.exitCode !== null || proc.signalCode !== null, { label: `node ${region} exit`, timeoutMs: 5000 });
}

const api = (region, p, init) => fetch(`http://127.0.0.1:${NODE_PORTS[region]}${p}`, init);
const regions = async (region) => (await api(region, '/api/health/regions')).json();
const ready = async (region) => (await api(region, '/api/health/ready').catch(() => null))?.ok === true;
let people = 0;
async function register(region) {
  const username = `rl_${region}_${++people}_${Date.now().toString(36)}`;
  const res = await api(region, '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${NODE_PORTS[region]}`, 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ username, password: 'regionlab-pass-1', birthDate: '1990-01-01' }),
  });
  return { username, status: res.status };
}
const countUser = (region, username) => tryPsql(region, `SELECT count(*) FROM users WHERE username = '${username}'`);
const failover = (...a) => spawnSync(process.execPath, ['dist/db/region-failover.js', ...a], {
  cwd: SERVER, encoding: 'utf8', env: { ...process.env, DATABASE_URLS },
});

async function teardown() {
  for (const region of Object.keys(nodes)) await stopNode(region).catch(() => {});
  for (const region of ['eu', 'us']) { try { pgStop(region, 'immediate'); } catch { /* not running */ } }
  if (redis && redis.exitCode === null) redis.kill('SIGTERM');
  if (!KEEP) fs.rmSync(pgRoot, { recursive: true, force: true });
}

async function main() {
  const t0 = Date.now();
  makePrimary();
  makeStandby('us', 'eu');
  await waitFor(() => tryPsql('eu', `SELECT count(*) FROM pg_stat_replication WHERE application_name = 'us' AND state = 'streaming'`) === '1',
    { label: 'us streaming', timeoutMs: 20_000, intervalMs: 200 });
  check('us streams from the eu primary', true);
  check('us is a hot standby', tryPsql('us', 'SELECT pg_is_in_recovery()') === 't');

  await startRedis();
  for (const args of [['dist/db/postgres/index.js'], ['dist/db/migrate-postgres.js', 'up']]) {
    const r = spawnSync(process.execPath, args, { cwd: SERVER, encoding: 'utf8', env: { ...nodeEnv('eu') } });
    if (r.status !== 0) throw new Error(`${args[0]}: ${r.stderr || r.stdout}`);
  }
  await startNode('eu');
  await startNode('us');
  for (const region of ['eu', 'us']) {
    const view = await regions(region);
    check(`node ${region} writes to eu and sees us as a standby`,
      view.writesTo === 'eu' && view.region === region
        && view.regions.find((r) => r.region === 'eu')?.role === 'primary' && view.regions.find((r) => r.region === 'us')?.role === 'standby',
      JSON.stringify(view.regions));
    check(`the regional status of node ${region} names no host or address`, !/127\.0\.0\.1|postgresql:|password/.test(JSON.stringify(view)));
  }

  const before = await register('us');
  check('a sign-up through the us node is accepted', before.status === 200, before.status);
  check('it was written on the eu primary', countUser('eu', before.username) === '1');
  await waitFor(() => countUser('us', before.username) === '1', { label: 'replicated', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('it reached the us standby', true), () => check('it reached the us standby', false));
  const lagView = await regions('eu');
  const lag = lagView.regions.find((r) => r.region === 'us')?.lagSeconds;
  check('the standby lag is reported as a number', typeof lag === 'number', lag);
  measures.standbyLagSeconds = lag;

  const refused = failover('promote', 'us');
  check('promotion is refused while eu still takes writes', refused.status === 1 && tryPsql('us', 'SELECT pg_is_in_recovery()') === 't', refused.stdout.trim().split('\n').pop());

  // Synchronous replication: a write is acknowledged only once us has it, so losing eu loses no acknowledged
  // write (with asynchronous replication up to the lag above could be lost; docs/MULTI-REGION.md).
  psql('eu', `ALTER SYSTEM SET synchronous_standby_names = 'us'`);
  psql('eu', 'SELECT pg_reload_conf()');
  await waitFor(() => tryPsql('eu', `SELECT sync_state FROM pg_stat_replication WHERE application_name = 'us'`) === 'sync',
    { label: 'us synchronous', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('us is a synchronous standby', true), () => check('us is a synchronous standby', false));
  const acknowledged = await register('eu');
  check('a sign-up just before the loss is acknowledged', acknowledged.status === 200, acknowledged.status);

  // ── Region eu is lost ─────────────────────────────────────────────────────
  const lostAt = Date.now();
  await stopNode('eu');
  pgStop('eu', 'immediate');
  await waitFor(async () => !(await ready('us')), { label: 'us not ready without a primary', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('without a primary the us node leaves rotation', true), () => check('without a primary the us node leaves rotation', false));
  const noPrimary = await register('us');
  check('and accepts no write', noPrimary.status >= 500, noPrimary.status);

  const promoted = failover('promote', 'us');
  check('the operator promotes us', promoted.status === 0, promoted.stdout.trim().split('\n').pop());
  const timeline = Number(tryPsql('us', `SELECT substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)`) ? Number.parseInt(tryPsql('us', `SELECT substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)`), 16) : 0);
  check('us is on a higher timeline', timeline >= 2, timeline);
  await waitFor(() => ready('us'), { label: 'us ready again', timeoutMs: 15_000, intervalMs: 100 })
    .then(() => check('the us node follows without a restart', true), () => check('the us node follows without a restart', false));
  measures.secondsFromRegionLossToWritesAgain = (Date.now() - lostAt) / 1000;
  const after = await register('us');
  check('writes work again through us', after.status === 200, after.status);
  check('what was written before the loss is there', countUser('us', before.username) === '1');
  check('the write acknowledged just before the loss was not lost', countUser('us', acknowledged.username) === '1');
  const view = await regions('us');
  check('the status says eu is unreachable and us takes writes',
    view.writesTo === 'us' && view.regions.find((r) => r.region === 'eu')?.role === 'unreachable', JSON.stringify(view.regions));

  // ── The old primary comes back on its old timeline ───────────────────────
  pgStart('eu');
  await waitFor(async () => (await regions('us')).regions.find((r) => r.region === 'eu')?.role === 'fenced',
    { label: 'eu fenced', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('the old eu primary is fenced by its lower timeline', true), () => check('the old eu primary is fenced by its lower timeline', false));
  const fenced = await register('us');
  check('a write after it came back goes to us, not to eu',
    fenced.status === 200 && countUser('us', fenced.username) === '1' && countUser('eu', fenced.username) === '0');
  await startNode('eu');
  const euView = await regions('eu');
  check('the eu node comes back writing to us', euView.writesTo === 'us', JSON.stringify(euView.regions));
  const fromEu = await register('eu');
  check('a write through the eu node lands on us', fromEu.status === 200 && countUser('us', fromEu.username) === '1' && countUser('eu', fromEu.username) === '0');

  // ── Recovery: eu becomes a standby of us ─────────────────────────────────
  pgStop('eu', 'fast');
  pg('pg_rewind', ['--target-pgdata', dataOf('eu'), '--source-server', `host=127.0.0.1 port=${PORTS.us} user=bridge password=${PASSWORD} dbname=postgres`]);
  appendAsPg(path.join(dataOf('eu'), 'postgresql.auto.conf'), `\nprimary_conninfo = '${conninfo('us', 'eu')}'\n`);
  writeAsPg(path.join(dataOf('eu'), 'standby.signal'), '');
  // pg_rewind copies the source's configuration: eu keeps its own port.
  appendAsPg(path.join(dataOf('eu'), 'postgresql.conf'), `\nport = ${PORTS.eu}\nunix_socket_directories = '${path.join(pgRoot, 'eu')}'\n`);
  pgStart('eu');
  await waitFor(() => tryPsql('us', `SELECT count(*) FROM pg_stat_replication WHERE application_name = 'eu' AND state = 'streaming'`) === '1',
    { label: 'eu streams from us', timeoutMs: 20_000, intervalMs: 200 })
    .then(() => check('eu was rejoined with pg_rewind and streams from us', true), () => check('eu was rejoined with pg_rewind and streams from us', false));
  await waitFor(() => countUser('eu', fromEu.username) === '1', { label: 'eu caught up', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('eu received what was written while it was away', true), () => check('eu received what was written while it was away', false));
  await waitFor(async () => {
    const v = await regions('eu');
    return v.writesTo === 'us' && v.regions.find((r) => r.region === 'eu')?.role === 'standby';
  }, { label: 'status after recovery', timeoutMs: 10_000, intervalMs: 100 })
    .then(() => check('the status shows us primary and eu standby again', true), () => check('the status shows us primary and eu standby again', false));
  measures.totalSeconds = (Date.now() - t0) / 1000;
}

let error = null;
try {
  await main();
} catch (err) {
  error = err instanceof Error ? err.message : String(err);
  check('the lab ran to its end', false, error);
} finally {
  await teardown();
}
const failed = checks.filter((c) => c.status !== 'PASS');
const report = {
  lab: 'regionlab', at: new Date().toISOString(), postgres: run(path.join(pgBin, 'postgres'), ['--version']).trim(),
  limits: 'two regions on one host: no WAN latency, no partition between hosts, one disk. Not a physical second region.',
  checks, measures, error,
};
fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(path.join(OUT, 'report.md'), [
  '# Region lab', '', `${report.at} · ${report.postgres}`, '', report.limits, '',
  '| Check | Status | Detail |', '|---|---|---|',
  ...checks.map((c) => `| ${c.name} | ${c.status} | ${c.detail.replace(/\|/g, '\\|')} |`), '',
  '## Measures', '', ...Object.entries(measures).map(([k, v]) => `- ${k}: ${v}`), '',
].join('\n'));
console.log(`\n${checks.length - failed.length}/${checks.length} passed · report: ${path.join(OUT, 'report.md')}`);
await sleep(10);
process.exit(failed.length ? 1 : 0);
