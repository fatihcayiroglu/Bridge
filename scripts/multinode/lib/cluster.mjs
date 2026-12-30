// scripts/multinode/lib/cluster.mjs
//
// Disposable multi-process Bridge cluster for distributed-correctness evidence.
//
// Every component is a REAL, independent OS process:
//   · PostgreSQL  (initdb + pg_ctl, or an external DATABASE_URL)
//   · Redis       (redis-server, or an external REDIS_URL)
//   · S3          (any S3-compatible server; `moto_server` is spawned when
//                  MN_MOTO_SERVER points at it, otherwise MN_S3_ENDPOINT)
//   · Bridge nodes (`node server/dist/index.js`, NODE_ENV=production)
//
// PostgreSQL traffic from the Bridge nodes goes through a fault-injecting TCP
// proxy (lib/faultProxy.mjs) so a scenario can cut connections — including
// the classic "COMMIT sent, reply lost" ambiguity — without touching Bridge.
//
// Nothing here is used by the product. It only drives it from the outside.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpFaultProxy, PgFaultProxy } from './faultProxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '../../..');
export const SERVER = path.join(REPO, 'server');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeoutMs = 30_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { last = err; }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`);
}

/** Identify an owned listening socket, rather than trusting an arbitrary process on a fixed port.
 * Linux tells it through iproute2, macOS through lsof; unavailable PID evidence fails closed on both.
 * This is a host diagnostic, not a defence against a privileged malicious process.
 */
export function listenerOwnedBy(port, pid) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (process.platform === 'darwin') {
    const found = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 5000 });
    // 1 without a word is "this process does not listen there"; anything else is no answer.
    if (found.error || ![0, 1].includes(found.status) || (found.status === 1 && found.stderr.trim())) throw new Error('TCP socket ownership inspection unavailable');
    return found.stdout.split('\n').some((line) => Number(line) === pid);
  }
  const result = spawnSync('ss', ['-H', '-ltnp'], { encoding: 'utf8', timeout: 2000 });
  // Without `ss` (no iproute2 in a minimal image) the kernel's own tables say the same.
  if (result.error?.code === 'ENOENT') return listenerOwnedByProc(port, pid);
  if (result.error || result.status !== 0) throw new Error('TCP socket ownership inspection unavailable');
  return result.stdout.split('\n').some((line) => {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 5 || columns[0] !== 'LISTEN') return false;
    const local = columns[3];
    if (!local || !local.endsWith(`:${port}`)) return false;
    return [...line.matchAll(/\bpid=(\d+),/g)].some((match) => Number(match[1]) === pid);
  });
}

/**
 * Linux without `ss`: the listening sockets of `port` in /proc/net/tcp and tcp6 (state 0A), and whether one of them
 * is among the open files of `pid`. `proc` is the root of /proc, for tests.
 */
export function listenerOwnedByProc(port, pid, proc = '/proc') {
  const inodes = new Set();
  let tables = 0;
  for (const table of ['net/tcp', 'net/tcp6']) {
    let text;
    try { text = fs.readFileSync(path.join(proc, table), 'utf8'); } catch { continue; }
    tables += 1;
    for (const line of text.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10 || columns[3] !== '0A') continue;
      const local = columns[1].split(':');
      if (Number.parseInt(local.at(-1), 16) === port) inodes.add(columns[9]);
    }
  }
  if (tables === 0) throw new Error('TCP socket ownership inspection unavailable');
  if (inodes.size === 0) return false;
  let fds;
  try { fds = fs.readdirSync(path.join(proc, String(pid), 'fd')); } catch { return false; }
  return fds.some((fd) => {
    try {
      const target = fs.readlinkSync(path.join(proc, String(pid), 'fd', fd));
      const m = /^socket:\[(\d+)\]$/.exec(target);
      return m !== null && inodes.has(m[1]);
    } catch { return false; }
  });
}

export function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

export function findPgBin() {
  if (process.env.MN_PG_BIN) return process.env.MN_PG_BIN;
  const root = '/usr/lib/postgresql';
  if (!fs.existsSync(root)) return null;
  const versions = fs.readdirSync(root).filter((v) => /^\d+$/.test(v)).sort((a, b) => Number(b) - Number(a));
  for (const v of versions) {
    const bin = path.join(root, v, 'bin');
    if (fs.existsSync(path.join(bin, 'initdb'))) return bin;
  }
  return null;
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

// PostgreSQL refuses to run as root. When the harness itself runs as root
// (containers, CI), the server runs as the unprivileged `postgres` account.
const PG_USER = process.env.MN_PG_OS_USER || (process.getuid?.() === 0 ? 'postgres' : null);
// When running as root, PostgreSQL runs as an unprivileged account that must
// be able to traverse every ancestor of its data directory. Re-asserted before
// every pg_ctl call: some sandboxes reset temp-root permissions mid-run.
function ensureTraversable(dir) {
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    try { fs.chmodSync(d, fs.statSync(d).mode | 0o711); } catch { /* not ours */ }
  }
}

function pgUserHome() {
  const r = spawnSync('getent', ['passwd', PG_USER], { encoding: 'utf8' });
  const home = r.status === 0 ? r.stdout.trim().split(':')[5] : '';
  return home || '/var/lib/postgresql';
}

export function runPg(cmd, args, opts = {}) {
  // Without a locale PostgreSQL refuses to start on macOS ("postmaster became multithreaded during startup").
  if (!PG_USER) return run(cmd, args, { env: { ...process.env, LC_ALL: process.env.LC_ALL || 'C' }, ...opts });
  const dIdx = args.indexOf('-D');
  if (dIdx >= 0) ensureTraversable(path.dirname(args[dIdx + 1]));
  return run('runuser', ['-u', PG_USER, '--', cmd, ...args], opts);
}

const HEX64 = 'a'.repeat(16) + 'b'.repeat(16) + 'c'.repeat(16) + 'd'.repeat(16);

export class Cluster {
  constructor(opts = {}) {
    this.workDir = opts.workDir || fs.mkdtempSync(path.join(process.env.MN_WORK_ROOT || '/tmp', 'bridge-mn-'));
    this.nodeNames = opts.nodes || ['A', 'B', 'C'];
    this.basePort = opts.basePort || 3100;
    // `per-node` models Kubernetes emptyDir; `shared` models the compose
    // cluster's shared upload volume.
    this.uploads = opts.uploads || 'per-node';
    this.extraEnv = opts.env || {};
    this.pgPort = opts.pgPort || 55432;
    this.pgProxyPort = opts.pgProxyPort || 55433;
    this.redisPort = opts.redisPort || 56379;
    this.s3Port = opts.s3Port || 59000;
    this.nodes = new Map();
    this.exitHistory = []; // every node process exit, for time-interval evidence
    this.logs = path.join(this.workDir, 'logs');
    fs.mkdirSync(this.logs, { recursive: true });
    this.pgBin = findPgBin();
    // Ownership is acquired only after successfully starting an isolated instance.
    this._pgOwned = false;
    this._pgRunning = false;
    this._pgCreated = false;
    this.nodeEntry = opts.nodeEntry || 'dist/index.js'; // injectable real child entry for isolated lifecycle tests
    this.versions = {};
  }

  nodePort(name) { return this.basePort + 1 + this.nodeNames.indexOf(name); }
  nodeUrl(name) { return `http://127.0.0.1:${this.nodePort(name)}`; }
  get databaseUrl() { return `postgresql://bridge:mn_pg_password@127.0.0.1:${this.pgProxyPort}/bridge_mn`; }
  get directDatabaseUrl() { return `postgresql://bridge:mn_pg_password@127.0.0.1:${this.pgPort}/bridge_mn`; }
  get redisUrl() { return `redis://127.0.0.1:${this.redisPort}`; }
  get s3Endpoint() { return process.env.MN_S3_ENDPOINT || `http://127.0.0.1:${this.s3Port}`; }

  // ── PostgreSQL ────────────────────────────────────────────────────────────
  // As root, PostgreSQL runs as an unprivileged account. Its data directory
  // lives under that account's own home, not inside the work directory: some
  // sandboxes reset the permissions of their temp root mid-run, and a data
  // directory the server can no longer traverse makes PostgreSQL PANIC and
  // shut down (measured: pg_control "Permission denied" during a run).
  get pgDir() {
    if (!this._pgDir) {
      this._pgDir = PG_USER
        ? path.join(process.env.MN_PG_HOME || pgUserHome(), 'bridge-mn', path.basename(this.workDir))
        : path.join(this.workDir, 'pg');
    }
    return this._pgDir;
  }

  async startPostgres() {
    if (this._pgOwned || this._pgRunning) throw new Error('PostgreSQL already managed by this cluster');
    if (!this.pgBin) throw new Error('PostgreSQL binaries not found (set MN_PG_BIN)');
    const data = path.join(this.pgDir, 'data');
    if (fs.existsSync(data)) throw new Error('PostgreSQL data directory already exists and ownership cannot be proved');
    if (!fs.existsSync(data)) {
      fs.mkdirSync(this.pgDir, { recursive: true, mode: 0o700 });
      this._pgCreated = true;
      const pw = path.join(this.pgDir, 'pgpw');
      fs.writeFileSync(pw, 'mn_pg_password\n');
      if (PG_USER) {
        run('chown', ['-R', `${PG_USER}:`, this.pgDir]);
      }
      runPg(path.join(this.pgBin, 'initdb'), ['-D', data, '-U', 'bridge', '--pwfile', pw, '-A', 'scram-sha-256', '--no-sync'], { env: { ...process.env, LC_ALL: 'C' } });
      fs.appendFileSync(path.join(data, 'postgresql.conf'), [
        `port = ${this.pgPort}`,
        `listen_addresses = '127.0.0.1'`,
        `unix_socket_directories = '${this.pgDir}'`,
        'fsync = on',
        'max_connections = 300',
        '',
      ].join('\n'));
    }
    runPg(path.join(this.pgBin, 'pg_ctl'), ['-D', data, '-l', path.join(this.pgDir, 'postgres.log'), '-w', 'start']);
    this._pgOwned = true;
    this._pgRunning = true;
    this.versions.postgres = run(path.join(this.pgBin, 'postgres'), ['--version']).trim();
    const env = { ...process.env, PGPASSWORD: 'mn_pg_password' };
    const exists = spawnSync('psql', ['-h', '127.0.0.1', '-p', String(this.pgPort), '-U', 'bridge', '-d', 'postgres', '-tAc',
      "SELECT 1 FROM pg_database WHERE datname='bridge_mn'"], { encoding: 'utf8', env });
    if (!String(exists.stdout).includes('1')) {
      run('psql', ['-h', '127.0.0.1', '-p', String(this.pgPort), '-U', 'bridge', '-d', 'postgres', '-c', 'CREATE DATABASE bridge_mn'], { env });
    }
    if (!this.pgProxy) {
      this.pgProxy = new PgFaultProxy({ listenPort: this.pgProxyPort, targetPort: this.pgPort });
      await this.pgProxy.start();
    }
  }

  /** `immediate` = crash-like shutdown (no checkpoint); `fast` = clean. */
  stopPostgres(mode = 'immediate') {
    if (!this._pgOwned || !this._pgRunning) throw new Error('PostgreSQL stop requires this cluster to own a running instance');
    runPg(path.join(this.pgBin, 'pg_ctl'), ['-D', path.join(this.pgDir, 'data'), '-m', mode, '-w', 'stop']);
    this._pgRunning = false;
  }

  restartPostgres() {
    if (!this._pgOwned || this._pgRunning) throw new Error('PostgreSQL restart requires a stopped cluster-owned instance');
    runPg(path.join(this.pgBin, 'pg_ctl'), ['-D', path.join(this.pgDir, 'data'), '-l', path.join(this.pgDir, 'postgres.log'), '-w', 'start']);
    this._pgRunning = true;
  }

  psql(sql) {
    return run('psql', ['-h', '127.0.0.1', '-p', String(this.pgPort), '-U', 'bridge', '-d', 'bridge_mn', '-tAc', sql],
      { env: { ...process.env, PGPASSWORD: 'mn_pg_password' } }).trim();
  }

  // ── Redis ─────────────────────────────────────────────────────────────────
  async startRedis() {
    if (this.redisProc) throw new Error('Redis process already tracked by this cluster');
    // A reachable fixed port is not evidence that OUR redis-server started.
    if (await portOpen(this.redisPort)) throw new Error('Redis port occupied before startup; refusing to attach');
    const conf = [
      '--port', String(this.redisPort), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no',
      '--daemonize', 'no', '--dir', this.workDir, '--logfile', path.join(this.logs, 'redis.log'),
    ];
    const child = spawn('redis-server', conf, { stdio: 'ignore' });
    let spawnError = false;
    child.once('error', () => { spawnError = true; }); // missing executable must not crash the harness
    this.redisProc = child;
    try {
      await waitFor(async () => {
        if (spawnError || !Number.isSafeInteger(child.pid) || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('cluster Redis process failed during startup');
        }
        if (!(await portOpen(this.redisPort))) return false;
        // `INFO server` is queried only for identity, never for shutdown.
        // It must match the ChildProcess returned by our own spawn().
        const r = spawnSync('redis-cli', ['-p', String(this.redisPort), 'INFO', 'server'], { encoding: 'utf8', timeout: 1500 });
        const reportedPid = /^process_id:(\d+)\s*$/m.exec(r.stdout || '');
        if (r.error || r.status !== 0 || Number(reportedPid?.[1]) !== child.pid) {
          throw new Error('Redis socket ownership cannot be verified');
        }
        return true;
      }, { label: 'cluster-owned Redis readiness', timeoutMs: 6000, intervalMs: 75 });
      this.versions.redis = run('redis-server', ['--version']).trim();
    } catch (err) {
      // Never signal an unrelated listener. Kill only our spawned child.
      if (Number.isSafeInteger(child.pid) && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      // Retain the handle if the process might still be alive so teardown can retry.
      if (!Number.isSafeInteger(child.pid) || child.exitCode !== null || child.signalCode !== null) this.redisProc = null;
      throw new Error(`Redis startup rejected: ${err.message}`);
    }
  }

  redisCli(...args) {
    return spawnSync('redis-cli', ['-p', String(this.redisPort), ...args], { encoding: 'utf8' }).stdout.trim();
  }

  /** Only the exact child created by this cluster may be stopped. */
  async stopRedis() {
    const child = this.redisProc;
    if (!child) return;
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1) throw new Error('Redis child identity unavailable');
    if (child.exitCode === null && child.signalCode === null) {
      // Redis can be SIGSTOP-pausable in the scenarios. Unpause then terminate
      // the owned child; NEVER send SHUTDOWN over the fixed TCP port.
      if (!child.kill('SIGCONT') || !child.kill('SIGTERM')) throw new Error('Redis owned-child stop signal failed');
      await waitFor(() => child.exitCode !== null || child.signalCode !== null,
        { label: 'owned Redis process exit', timeoutMs: 5000 });
    }
    await waitFor(async () => !(await portOpen(this.redisPort)),
      { label: 'owned Redis endpoint release', timeoutMs: 3000 });
    this.redisProc = null;
  }

  /** Reachable socket, no replies (hung/partitioned server). */
  pauseRedis() { this.redisProc?.kill('SIGSTOP'); }
  resumeRedis() { this.redisProc?.kill('SIGCONT'); }

  /** Drop every established client connection; the server stays up. */
  killRedisClients() { return this.redisCli('CLIENT', 'KILL', 'TYPE', 'normal'); }

  /** Reachable and answering, but every write fails with -OOM. */
  redisRejectWrites(on) {
    if (on) {
      this.redisCli('CONFIG', 'SET', 'maxmemory-policy', 'noeviction');
      this.redisCli('CONFIG', 'SET', 'maxmemory', '1');
    } else {
      this.redisCli('CONFIG', 'SET', 'maxmemory', '0');
    }
  }

  // ── S3 ────────────────────────────────────────────────────────────────────
  /** Start only a newly spawned moto process. Never adopt an existing port. */
  async startMoto({ timeoutMs = 60_000 } = {}) {
    if (this.s3Proc) throw new Error('S3 process already tracked by this cluster');
    const moto = process.env.MN_MOTO_SERVER;
    if (!moto) throw new Error('Set MN_MOTO_SERVER (path to moto_server)');
    if (await portOpen(this.s3Port)) throw new Error('S3 port occupied before startup; refusing to attach');
    const logfile = fs.openSync(path.join(this.logs, 's3.log'), 'a');
    let child;
    try {
      child = spawn(moto, ['-H', '127.0.0.1', '-p', String(this.s3Port)], { stdio: ['ignore', logfile, logfile] });
    } finally {
      fs.closeSync(logfile);
    }
    const state = { failed: false };
    child.once('error', () => { state.failed = true; }); // missing executable must not crash the CLI
    this.s3Proc = child;
    try {
      await waitFor(async () => {
        if (state.failed || !Number.isSafeInteger(child.pid) || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('owned S3 process failed before readiness');
        }
        if (!(await portOpen(this.s3Port))) return false;
        if (!listenerOwnedBy(this.s3Port, child.pid)) throw new Error('S3 port belongs to another process');
        return true;
      }, { label: 'owned S3 listener', timeoutMs, intervalMs: 100 });
    } catch {
      // Only signal the exact ChildProcess created by this invocation.
      if (Number.isSafeInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        try { await waitFor(() => child.exitCode !== null || child.signalCode !== null,
          { label: 'failed S3 child exit', timeoutMs: 3000 }); } catch { /* teardown retries */ }
      }
      if (child.exitCode !== null || child.signalCode !== null || !Number.isSafeInteger(child.pid)) this.s3Proc = null;
      throw new Error('S3 startup ownership could not be verified');
    }
    const versionExe = moto.replace(/moto_server$/, 'python');
    const version = spawnSync(versionExe, ['-c', 'import moto;print(moto.__version__)'],
      { encoding: 'utf8', timeout: 2000 });
    this.versions.s3 = version.status === 0 && version.stdout?.trim()
      ? `moto_server ${version.stdout.trim()}` : 'moto_server (version unavailable)';
  }

  async stopMoto() {
    const child = this.s3Proc;
    if (!child) return;
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1) {
      if (child.exitCode !== null || child.signalCode !== null) { this.s3Proc = null; return; }
      throw new Error('S3 child identity unavailable');
    }
    if (child.exitCode === null && child.signalCode === null) {
      if (!child.kill('SIGTERM')) throw new Error('S3 owned-child stop signal rejected');
      await waitFor(() => child.exitCode !== null || child.signalCode !== null,
        { label: 'owned S3 exit', timeoutMs: 5000 });
    }
    if (await portOpen(this.s3Port)) throw new Error('S3 port still occupied after owned child exit');
    this.s3Proc = null;
  }

  async startS3() {
    if (!process.env.MN_S3_ENDPOINT) await this.startMoto();
    else this.versions.s3 = `external ${process.env.MN_S3_ENDPOINT}`;
    const { S3Client, CreateBucketCommand } = await import(path.join(REPO, 'node_modules/@aws-sdk/client-s3/dist-cjs/index.js'));
    this.s3 = new S3Client({
      endpoint: this.s3Endpoint, region: 'us-east-1', forcePathStyle: true,
      credentials: { accessKeyId: 'mn-access-key', secretAccessKey: 'mn-secret-key-for-harness' },
    });
    for (const Bucket of ['bridge-public', 'bridge-private']) {
      try { await this.s3.send(new CreateBucketCommand({ Bucket })); } catch (err) {
        if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(String(err?.name))) throw err;
      }
    }
    if (!this.s3Proxy) {
      const target = new URL(this.s3Endpoint);
      this.s3Proxy = new HttpFaultProxy({ listenPort: this.s3Port + 1, targetPort: Number(target.port || 80), targetHost: target.hostname });
      await this.s3Proxy.start();
    }
  }

  /** What the Bridge nodes use for object storage: through the fault proxy. */
  get nodeS3Endpoint() { return `http://127.0.0.1:${this.s3Port + 1}`; }

  async listPrivateObjects(prefix = '') {
    const { ListObjectsV2Command } = await import(path.join(REPO, 'node_modules/@aws-sdk/client-s3/dist-cjs/index.js'));
    const out = await this.s3.send(new ListObjectsV2Command({ Bucket: 'bridge-private', Prefix: prefix }));
    return (out.Contents || []).map((o) => o.Key);
  }

  // ── Bridge ────────────────────────────────────────────────────────────────
  /** Same order as CI's clean-database gate: base schema, then the chain. */
  migrate() {
    const env = { ...process.env, ...this.nodeEnv(this.nodeNames[0]), DATABASE_URL: this.directDatabaseUrl };
    for (const args of [['dist/db/postgres/index.js'], ['dist/db/migrate-postgres.js', 'up']]) {
      const r = spawnSync(process.execPath, args, { cwd: SERVER, encoding: 'utf8', env });
      if (r.status !== 0) throw new Error(`${args[0]} failed: ${r.stderr || r.stdout}`);
    }
  }

  get uploadMode() { return this.uploads; }

  /** Top-level files in a node's upload root (final-file leftovers, not staging). */
  listUploadRoot(name) {
    try {
      return fs.readdirSync(this.uploadRoot(name), { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
    } catch { return []; }
  }

  uploadRoot(name) {
    return path.join(this.workDir, this.uploads === 'shared' ? 'uploads-shared' : `uploads-${name}`);
  }

  nodeEnv(name) {
    // WebAuthn RP ID must match the public host; `localhost` is the only
    // loopback host WebAuthn accepts.
    const proxy = `http://localhost:${this.basePort}`;
    return {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(this.nodePort(name)),
      INSTANCE_ID: `mn-${name}`,
      DATABASE_URL: this.databaseUrl,
      REDIS_URL: this.redisUrl,
      JWT_SECRET: 'multinode-harness-jwt-secret-0123456789abcdef',
      REFRESH_SECRET: 'multinode-harness-refresh-secret-0123456789abcd',
      AP_ENCRYPTION_KEY: HEX64,
      FEDERATION_SECRET: 'multinode-harness-federation-secret-0123456789',
      METRICS_SECRET: 'multinode-metrics-secret',
      BRIDGE_MULTI_NODE: 'true',
      CDN_PROVIDER: 'minio',
      MINIO_ENDPOINT: this.nodeS3Endpoint,
      MINIO_BUCKET: 'bridge-public',
      MINIO_ACCESS_KEY: 'mn-access-key',
      MINIO_SECRET_KEY: 'mn-secret-key-for-harness',
      MINIO_PUBLIC_URL: `${this.s3Endpoint}/bridge-public`,
      PRIVATE_STORAGE_PROVIDER: 'minio',
      PRIVATE_MINIO_BUCKET: 'bridge-private',
      BRIDGE_UPLOAD_ROOT: this.uploadRoot(name),
      BASE_URL: proxy,
      INSTANCE_URL: proxy,
      ALLOWED_ORIGINS: proxy,
      WEBAUTHN_RP_ID: 'localhost',
      WEBAUTHN_ORIGIN: proxy,
      LOG_LEVEL: 'info',
      // Production topology: nodes sit behind one load balancer hop.
      TRUSTED_PROXY_COUNT: '1',
      // Job scenarios deliver outgoing webhooks / ActivityPub retries to a
      // loopback test receiver. These two opt-ins exist for private
      // deployments; SSRF enforcement itself is covered by unit tests.
      ALLOW_INTERNAL_WEBHOOKS: 'true',
      SSRF_ALLOWLIST: 'localhost',
      // Fixture creation only: every scenario registers fresh accounts from
      // one IP. Nothing else about registration/auth limits is changed.
      RL_REGISTER_MAX: '10000',
      MAX_REG_PER_HOUR: '10000',
      RL_LOGIN_MAX: '1000',
      ...this.extraEnv,
    };
  }

  async startNode(name, extraEnv = {}) {
    if (!this.nodeNames.includes(name)) throw new Error('unrecognized cluster node');
    const previous = this.nodes.get(name);
    if (previous && !previous.exited) throw new Error('node already tracked and running');
    if (await portOpen(this.nodePort(name))) throw new Error('node port occupied before startup; refusing to attach');
    fs.mkdirSync(this.uploadRoot(name), { recursive: true });
    const logfile = fs.openSync(path.join(this.logs, `node-${name}.log`), 'a');
    let proc;
    try {
      proc = spawn(process.execPath, [this.nodeEntry], {
        cwd: SERVER, env: { ...process.env, ...this.nodeEnv(name), ...extraEnv }, stdio: ['ignore', logfile, logfile],
      });
    } finally {
      fs.closeSync(logfile);
    }
    const node = { name, proc, url: this.nodeUrl(name), startedAt: Date.now(), exited: null, spawnFailed: false };
    proc.once('error', () => { node.spawnFailed = true; });
    proc.once('exit', (code, signal) => {
      node.exited = { code, signal, at: Date.now() };
      this.exitHistory.push({ name, ...node.exited });
    });
    this.nodes.set(name, node);
    await waitFor(async () => {
      if (node.spawnFailed || node.exited || !Number.isSafeInteger(proc.pid)) throw new Error('owned node process failed');
      if (!(await portOpen(this.nodePort(name)))) return false;
      if (!listenerOwnedBy(this.nodePort(name), proc.pid)) throw new Error('node port belongs to another process');
      const r = await fetch(`${node.url}/api/health/ready`).catch(() => null);
      return r?.ok;
    }, { timeoutMs: 60_000, label: `node ${name} ready` });
    node.readyAt = Date.now();
    return node;
  }

  /** SIGKILL = abrupt death (no graceful shutdown, no socket close frames). */
  async killNode(name, signal = 'SIGKILL') {
    const node = this.nodes.get(name);
    if (!node || node.exited) return;
    if (!Number.isSafeInteger(node.proc.pid) || !node.proc.kill(signal)) throw new Error('node stop signal rejected');
    await waitFor(() => node.exited, { label: `node ${name} exit`, timeoutMs: 5000 });
  }

  nodeLog(name) {
    try { return fs.readFileSync(path.join(this.logs, `node-${name}.log`), 'utf8'); } catch { return ''; }
  }

  async up({ nodes = this.nodeNames } = {}) {
    await this.startPostgres();
    await this.startRedis();
    await this.startS3();
    this.migrate();
    this.versions.node = process.version;
    this.versions.bridge = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
    for (const n of nodes) await this.startNode(n);
    return this;
  }

  topology() {
    return {
      workDir: this.workDir,
      versions: this.versions,
      postgres: {
        dataDir: this.pgDir, port: this.pgPort, faultProxyPort: this.pgProxyPort, shared: true },
      redis: { port: this.redisPort, shared: true },
      s3: { endpoint: this.s3Endpoint, nodeEndpoint: this.nodeS3Endpoint, faultProxy: 'http (per-method failure injection)', buckets: ['bridge-public', 'bridge-private'], shared: true },
      uploads: this.uploads,
      nodes: this.nodeNames.map((n) => ({ name: n, instanceId: `mn-${n}`, url: this.nodeUrl(n), uploadRoot: this.uploadRoot(n) })),
    };
  }

  async down() {
    // Cleanup remains comprehensive, but failures are never hidden from the
    // media-lab teardown gate. No fixed-port service gets a remote kill command.
    const failures = [];
    const attempt = async (label, action) => {
      try { await action(); } catch { failures.push(label); }
    };
    for (const node of this.nodes.values()) {
      if (!node.exited) await attempt(`node:${node.name}`, async () => {
        if (!Number.isSafeInteger(node.proc.pid) || !node.proc.kill('SIGKILL')) throw new Error('node stop signal rejected');
        await waitFor(() => node.exited, { label: `node ${node.name} exit`, timeoutMs: 5000 });
      });
    }
    await attempt('pg-proxy', () => this.pgProxy?.stop());
    await attempt('redis', () => this.stopRedis());
    if (this._pgRunning) await attempt('postgres', () => this.stopPostgres('fast'));
    // Never read or delete a pre-existing foreign PG data directory.
    if (this._pgCreated) {
      try { fs.copyFileSync(path.join(this.pgDir, 'postgres.log'), path.join(this.logs, 'postgres.log')); } catch { /* missing log */ }
      if (PG_USER && !this._pgRunning) await attempt('pg-files', () => fs.rmSync(this.pgDir, { recursive: true, force: true }));
    }
    await attempt('s3-proxy', () => this.s3Proxy?.stop());
    await attempt('s3', () => this.stopMoto());
    if (failures.length) throw new Error(`cluster teardown failed at ${failures.join(', ')}`);
  }
}
