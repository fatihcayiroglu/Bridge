// Supervisor behaviour against the fake sidecar (./fake-sidecar.ts), on Linux
// (Unix socket in a private directory) and Windows (named pipe).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeCoreIpcError } from '../ipc';
import { BridgeCoreSidecar, RESTART_LIMIT, type BridgeCoreSidecarOptions } from '../sidecar';

const FAKE = join(__dirname, 'fake-sidecar.js');
const unix = process.platform !== 'win32';

interface LaunchRecord {
  pid: number;
  mode: string;
  keys?: string[];
  keySource?: unknown;
  userId?: unknown;
  db?: unknown;
  runDir?: unknown;
  tokenWellFormed?: boolean;
  endpoint?: string;
}

interface Fixture {
  root: string;
  runtime: string;
  records: string;
  start(mode: string, options?: Partial<BridgeCoreSidecarOptions>): BridgeCoreSidecar;
  launches(): Promise<LaunchRecord[]>;
  endpointDirectories(): Promise<string[]>;
}

function code(expected: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof BridgeCoreIpcError, `expected BridgeCoreIpcError, got ${String(error)}`);
    assert.equal(error.code, expected);
    return true;
  };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    if (await condition()) return;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function endpointGone(endpoint: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = connect(endpoint);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', () => resolve(true));
  });
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-sidecar-test-'));
  const runtime = join(root, 'run');
  await import('node:fs/promises').then(fs => fs.mkdir(runtime, { mode: 0o700 }));
  const records = join(root, 'launches.jsonl');
  const supervisors: BridgeCoreSidecar[] = [];
  t.after(async () => {
    await Promise.all(supervisors.map(supervisor => supervisor.close()));
    for (const launch of await readRecords(records)) {
      if (running(launch.pid)) process.kill(launch.pid, 'SIGKILL');
    }
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    runtime,
    records,
    start(mode, options = {}) {
      const supervisor = new BridgeCoreSidecar({
        binary: process.execPath,
        args: [FAKE, mode, records],
        database: join(root, 'device.sqlite'),
        accountId: 'account-1',
        runtimeDirectory: runtime,
        startupTimeoutMs: 5000,
        ...options,
      });
      supervisors.push(supervisor);
      return supervisor;
    },
    launches: () => readRecords(records),
    endpointDirectories: async () => (await readdir(runtime)).filter(name => name.startsWith('bridge-core-')),
  };
}

async function readRecords(file: string): Promise<LaunchRecord[]> {
  if (!existsSync(file)) return [];
  const byPid = new Map<number, LaunchRecord>();
  for (const line of (await readFile(file, 'utf8')).split('\n').filter(Boolean)) {
    const entry = JSON.parse(line) as LaunchRecord;
    byPid.set(entry.pid, { ...byPid.get(entry.pid), ...entry });
  }
  return [...byPid.values()];
}

test('launch contract: OS-keyed launch line with no key material, endpoint and account', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  assert.equal(core.state, 'idle');
  const status = await core.request<{ userId: string; pid: number }>('session.status');
  assert.equal(core.state, 'ready');
  assert.equal(status.userId, 'account-1');
  assert.equal(status.pid, core.pid);
  const [launch] = await f.launches();
  assert.ok(launch);
  assert.equal(launch.keySource, 'os');
  assert.deepEqual(launch.keys, unix ? ['db', 'keySource', 'runDir', 'token', 'userId'] : ['db', 'keySource', 'token', 'userId']);
  assert.equal(launch.tokenWellFormed, true);
  assert.equal(launch.db, join(f.root, 'device.sqlite'));
  if (unix) {
    assert.match(String(launch.runDir), /bridge-core-[^/]+\/ipc$/);
    assert.equal(String(launch.runDir).startsWith(f.runtime), true);
  } else {
    assert.match(String(launch.endpoint), /^\\\\\.\\pipe\\bridge-core-[0-9a-f]{64}$/);
  }
  await core.close();
  assert.equal(core.state, 'closed');
});

test('concurrency: concurrent requests are served one at a time in arrival order', { timeout: 15_000 }, async t => {
  const core = (await fixture(t)).start('ok');
  const results = await Promise.all(Array.from({ length: 12 }, (_, n) => core.request<{ n: number }>('echo', { n })));
  assert.deepEqual(results.map(result => result.n), Array.from({ length: 12 }, (_, n) => n));
  const log = await core.request<string[]>('log');
  assert.deepEqual(log, [...Array.from({ length: 12 }, () => 'echo'), 'log']);
});

test('backpressure: the wait queue is bounded and excess requests are refused immediately', { timeout: 15_000 }, async t => {
  const core = (await fixture(t)).start('ok', { maxQueuedRequests: 2 });
  await core.request('session.status');
  const inFlight = core.request('slow', { ms: 300 });
  const queued = [core.request('echo', { n: 1 }), core.request('echo', { n: 2 })];
  await assert.rejects(core.request('echo', { n: 3 }), code('busy'));
  await inFlight;
  assert.deepEqual(await Promise.all(queued), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(await core.request('log'), ['session.status', 'slow', 'echo', 'echo', 'log']);
});

test('cancellation: a request aborted while waiting is never dispatched', { timeout: 15_000 }, async t => {
  const core = (await fixture(t)).start('ok');
  await core.request('session.status');
  const inFlight = core.request('slow', { ms: 200 });
  const cancel = new AbortController();
  const cancelled = core.request('echo', { mutation: true }, { signal: cancel.signal });
  cancel.abort();
  await assert.rejects(cancelled, code('aborted'));
  await assert.rejects(core.request('echo', {}, { signal: AbortSignal.abort() }), code('aborted'));
  await inFlight;
  assert.deepEqual(await core.request('log'), ['session.status', 'slow', 'log']);
});

test('timeout: a stuck request fails, its child is retired and the next request restarts', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  await core.request('session.status');
  const first = core.pid;
  assert.ok(first);
  await assert.rejects(core.request('slow', { ms: 5000 }, { timeoutMs: 150 }), code('timeout'));
  await waitFor(() => !running(first), 'the timed-out child to stop');
  const [stale] = await f.launches();
  assert.ok(stale?.endpoint);
  assert.equal(await endpointGone(stale.endpoint), true);
  if (unix) assert.deepEqual(await f.endpointDirectories(), []);
  const status = await core.request<{ pid: number }>('session.status');
  assert.notEqual(status.pid, first);
  assert.deepEqual(await core.request('log'), ['session.status', 'log'], 'nothing was replayed');
});

test('child restart: a crash fails the in-flight request and the next request gets a new child', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  const first = (await core.request<{ pid: number }>('session.status')).pid;
  await assert.rejects(core.request('crash'), code('connection'));
  await waitFor(() => !running(first), 'the crashed child to be reaped');
  if (unix) await waitFor(async () => (await f.endpointDirectories()).length === 0, 'the endpoint directory cleanup');
  const second = (await core.request<{ pid: number }>('session.status')).pid;
  assert.notEqual(second, first);
  assert.equal((await f.launches()).length, 2);
});

test('child restart: an externally killed idle child is replaced on the next request', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  const first = (await core.request<{ pid: number }>('session.status')).pid;
  process.kill(first, 'SIGKILL');
  await waitFor(() => core.state === 'idle', 'the supervisor to notice the exit');
  if (unix) await waitFor(async () => (await f.endpointDirectories()).length === 0, 'the endpoint directory cleanup');
  const second = (await core.request<{ pid: number }>('session.status')).pid;
  assert.notEqual(second, first);
});

test('reconnect: an idle connection closed by the sidecar is re-established without a restart', { timeout: 15_000 }, async t => {
  const core = (await fixture(t)).start('ok');
  const first = (await core.request<{ pid: number }>('session.status')).pid;
  assert.equal(await core.request('idle-close'), null);
  await delay(100);
  assert.equal((await core.request<{ pid: number }>('session.status')).pid, first);
  assert.deepEqual(await core.request('log'), ['session.status', 'idle-close', 'session.status', 'log']);
});

test('remote errors keep the child and the connection', { timeout: 15_000 }, async t => {
  const core = (await fixture(t)).start('ok');
  const first = (await core.request<{ pid: number }>('session.status')).pid;
  await assert.rejects(core.request('refuse'), (error: unknown) => error instanceof Error && error.name === 'BridgeCoreRemoteError');
  assert.equal((await core.request<{ pid: number }>('session.status')).pid, first);
});

test('startup: a silent sidecar times out, is stopped and leaves no endpoint', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('silent', { startupTimeoutMs: 300 });
  await assert.rejects(core.request('session.status'), code('timeout'));
  const [launch] = await f.launches();
  assert.ok(launch);
  await waitFor(() => !running(launch.pid), 'the silent child to stop');
  if (unix) assert.deepEqual(await f.endpointDirectories(), []);
  assert.equal(core.state, 'idle');
});

for (const [mode, expected] of [
  ['garbage', 'startup'], ['oversized', 'startup'], ['wrong-proof', 'startup'],
  ['erased', 'account-erased'], ['locked', 'storage-locked'],
] as const) {
  test(`fail-closed startup: ${mode} is refused as ${expected} and never retried`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const core = f.start(mode);
    await assert.rejects(core.request('session.status'), code(expected));
    assert.equal(core.state, 'closed');
    await assert.rejects(core.request('session.status'), code(expected));
    const launches = await f.launches();
    assert.equal(launches.length, 1, 'no automatic retry');
    await waitFor(() => !running(launches[0]?.pid ?? 0), 'the refused child to stop');
    if (unix) assert.deepEqual(await f.endpointDirectories(), []);
  });
}

test('restart limit: a crash loop closes the supervisor', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  for (let launch = 0; launch < RESTART_LIMIT; launch += 1) {
    await assert.rejects(core.request('crash'), code('connection'));
  }
  await assert.rejects(core.request('session.status'), code('restart-limit'));
  await assert.rejects(core.request('session.status'), code('restart-limit'));
  assert.equal(core.state, 'closed');
  assert.equal((await f.launches()).length, RESTART_LIMIT);
});

test('shutdown: close stops the child, removes the endpoint, rejects waiters and is idempotent', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('ok');
  const pid = (await core.request<{ pid: number }>('session.status')).pid;
  const inFlight = assert.rejects(core.request('slow', { ms: 2000 }), (error: unknown) => error instanceof BridgeCoreIpcError);
  const waiting = assert.rejects(core.request('echo', { n: 1 }), code('closed'));
  await delay(50);
  await core.close();
  await inFlight;
  await waiting;
  assert.equal(running(pid), false);
  const [launch] = await f.launches();
  assert.ok(launch?.endpoint);
  assert.equal(await endpointGone(launch.endpoint), true);
  if (unix) assert.deepEqual(await f.endpointDirectories(), []);
  await core.close();
  await assert.rejects(core.request('session.status'), code('closed'));
});

test('shutdown: close during startup stops the starting child', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('silent', { startupTimeoutMs: 10_000 });
  const starting = core.request('session.status');
  await waitFor(async () => (await f.launches()).length === 1, 'the child to read its launch line');
  await core.close();
  await assert.rejects(starting, code('closed'));
  const [launch] = await f.launches();
  assert.equal(running(launch?.pid ?? 0), false);
  if (unix) assert.deepEqual(await f.endpointDirectories(), []);
});

// Unix only: a Windows process cannot ignore SIGTERM (Node maps it to TerminateProcess).
if (unix) test('shutdown: a child ignoring stdin close and SIGTERM is killed', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const core = f.start('stubborn');
  const pid = (await core.request<{ pid: number }>('session.status')).pid;
  const started = performance.now();
  await core.close();
  assert.equal(running(pid), false);
  assert.ok(performance.now() - started >= 2500, 'stdin close and SIGTERM were both tried first');
});

test('options: untrusted launch options are refused before anything runs', () => {
  const base = { binary: process.execPath, database: join(tmpdir(), 'x.sqlite'), accountId: 'a' };
  const invalid: Array<Partial<BridgeCoreSidecarOptions>> = [
    { binary: 'relative/sidecar' }, { database: 'cache.sqlite' }, { accountId: '' }, { accountId: 'x'.repeat(257) },
    { startupTimeoutMs: 0 }, { startupTimeoutMs: 30_001 }, { maxQueuedRequests: -1 }, { maxQueuedRequests: 1.5 },
    { runtimeDirectory: 'tmp' }, { args: ['bad\0arg'] }, { database: `${join(tmpdir(), 'x')}\0.sqlite` },
  ];
  for (const override of invalid) {
    assert.throws(() => new BridgeCoreSidecar({ ...base, ...override } as BridgeCoreSidecarOptions), TypeError,
      JSON.stringify(override));
  }
});
