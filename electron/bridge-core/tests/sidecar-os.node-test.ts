// The supervisor driving the real Rust bridge-core-sidecar in its OS-keyed
// launch mode. Linux only, inside the private Secret Service fixture
// (.evren-handoff/.../run-secret-service-frozen-20261202.sh), which exports
// BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT and BRIDGE_OS_KEYSTORE_FIXTURE_DIR.
// Required environment: BRIDGE_IPC_RUST_BINARY (the built sidecar).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeCoreIpcError } from '../ipc';
import { BridgeCoreSidecar } from '../sidecar';

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is required`);
  return value;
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

async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = performance.now() + 5000;
  while (performance.now() < until) {
    if (await condition()) return;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('OS-keyed sidecar: concurrency, cancellation, restart, cleanup, isolation, erasure and storage', { timeout: 60_000 }, async () => {
  assert.equal(process.platform, 'linux');
  assert.ok(process.env['DBUS_SESSION_BUS_ADDRESS'], 'the private Secret Service fixture is required');
  const binary = required('BRIDGE_IPC_RUST_BINARY');
  assert.ok(isAbsolute(binary));
  const fixtureAccount = required('BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT');
  assert.match(fixtureAccount, /^bridge-core-fixture-[0-9a-f]{24}$/);
  const root = await mkdtemp(join(required('BRIDGE_OS_KEYSTORE_FIXTURE_DIR'), 'node-'));
  const runtime = join(root, 'run');
  await mkdir(runtime, { mode: 0o700 });
  const database = join(root, 'device.sqlite');
  const account = `${fixtureAccount}-node`;
  const other = `${fixtureAccount}-node-other`;
  const draft = { kind: 'channel', serverId: 'fixture-server', conversationId: 'fixture-channel' };
  const text = 'OS-keyed fixture draft — İ ç 🎨';
  const otherText = 'other account draft';
  const supervisors: BridgeCoreSidecar[] = [];
  const start = (accountId: string): BridgeCoreSidecar => {
    const core = new BridgeCoreSidecar({ binary, database, accountId, runtimeDirectory: runtime });
    supervisors.push(core);
    return core;
  };
  const endpoints = async (): Promise<string[]> => (await readdir(runtime)).filter(name => name.startsWith('bridge-core-'));
  const parentOf = async (pid: number): Promise<number> =>
    Number(/^PPid:\s+(\d+)$/m.exec(await readFile(`/proc/${pid}/status`, 'utf8'))?.[1]);

  try {
    // Concurrency: one connection, requests served in arrival order.
    const core = start(account);
    const [status, empty, written, read] = await Promise.all([
      core.request<{ userId: string }>('session.status'),
      core.request('draft.read', draft),
      core.request<{ text: string }>('draft.write', { ...draft, text }),
      core.request<{ text: string }>('draft.read', draft),
    ]);
    assert.equal(status.userId, account);
    assert.equal(empty, null);
    assert.equal(written.text, text);
    assert.equal(read.text, text);
    const firstPid = core.pid;
    assert.ok(firstPid);
    assert.equal(await parentOf(firstPid), process.pid, 'the sidecar is our own child');
    assert.equal((await endpoints()).length, 1);

    // Cancellation before dispatch: the clear never reaches the sidecar.
    const cancel = new AbortController();
    const inFlight = core.request('draft.read', draft);
    const cleared = core.request('draft.clear', draft, { signal: cancel.signal });
    cancel.abort();
    await assert.rejects(cleared, code('aborted'));
    await inFlight;
    assert.equal((await core.request<{ text: string }>('draft.read', draft)).text, text);
    await assert.rejects(core.request('unknown.fixture.command'), (error: unknown) =>
      error instanceof Error && error.name === 'BridgeCoreRemoteError');

    // First-instance ownership: a second sidecar on the same device database is refused.
    const contender = start(other);
    await assert.rejects(contender.request('session.status'), code('storage-locked'));
    assert.equal(contender.state, 'closed');

    // Child restart: kill the sidecar; the endpoint is cleaned up and the
    // encrypted draft survives in a new child (key from the Secret Service).
    process.kill(firstPid, 'SIGKILL');
    await waitFor(async () => (await endpoints()).length === 0, 'the killed endpoint cleanup');
    assert.equal((await core.request<{ text: string }>('draft.read', draft)).text, text);
    const secondPid = core.pid;
    assert.ok(secondPid && secondPid !== firstPid);
    assert.equal(await parentOf(secondPid), process.pid);

    // Shutdown: the child exits and its private endpoint directory is gone.
    await core.close();
    assert.deepEqual(await endpoints(), []);
    assert.equal(running(secondPid), false);
    await assert.rejects(core.request('session.status'), code('closed'));

    // Account isolation: another account on the same device sees nothing of the first.
    const second = start(other);
    assert.equal(await second.request('draft.read', draft), null);
    assert.equal((await second.request<{ text: string }>('draft.write', { ...draft, text: otherText })).text, otherText);
    await second.close();

    // Secure storage: no plaintext in the database or its journals.
    for (const name of (await readdir(root)).filter(name => name.startsWith('device.sqlite'))) {
      const bytes = await readFile(join(root, name));
      assert.equal(bytes.includes(Buffer.from(text)), false, name);
      assert.equal(bytes.includes(Buffer.from(otherText)), false, name);
    }

    // Erasure: durable, and an erased account cannot be reopened on this device.
    const reopened = start(account);
    assert.equal((await reopened.request<{ text: string }>('draft.read', draft)).text, text);
    assert.equal(await reopened.request('session.erase'), null);
    await reopened.close();
    const erased = start(account);
    await assert.rejects(erased.request('session.status'), code('account-erased'));
    assert.equal(erased.state, 'closed');

    // The other account is unaffected by the first account's erasure.
    const survivor = start(other);
    assert.equal((await survivor.request<{ text: string }>('draft.read', draft)).text, otherText);
    assert.equal(await survivor.request('session.erase'), null);
    await survivor.close();
    assert.deepEqual(await endpoints(), []);
    console.log('NODE_IPC_OS_DURABLE kind=secret-service concurrency=true cancelBeforeDispatch=true ' +
      'restart=true cleanup=true storageLocked=true isolation=true erasedReopenRefused=true noPlaintext=true');
  } finally {
    await Promise.all(supervisors.map(supervisor => supervisor.close()));
  }
});
