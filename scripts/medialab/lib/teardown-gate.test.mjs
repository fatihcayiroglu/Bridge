import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanupSteps, finalizeLabRun, timedOutcome } from './teardown-gate.mjs';

const success = [{ scenario: 'turn', id: 'TURN-OK', status: 'PASS' }];

test('successful shutdown allows a completed scenario and records shutdown proof', async () => {
  let called = false;
  const done = await finalizeLabRun(success, ['turn'], async () => { called = true; }, { timeoutMs: 100 });
  assert.equal(called, true);
  assert.equal(done.verdict.ok, true);
  assert.deepEqual(done.teardown, { status: 'PASS' });
  assert.equal(done.results.length, 1);
  assert.equal(success.length, 1);
});

test('asynchronous teardown rejection makes even PASS-only evidence fail', async () => {
  const done = await finalizeLabRun(success, ['turn'], () => Promise.reject(new Error('secret token')));
  assert.equal(done.verdict.ok, false);
  assert.equal(done.teardown.reason, 'error');
  assert.equal(done.results.at(-1).status, 'FAIL');
  assert.doesNotMatch(JSON.stringify(done), /secret token/);
});

test('synchronous teardown throw is also a fatal failure', async () => {
  const done = await finalizeLabRun(success, ['turn'], () => { throw new Error('boom'); });
  assert.equal(done.verdict.ok, false);
  assert.equal(done.teardown.status, 'FAIL');
});

test('a hanging teardown is a failure at the deadline, not success', async () => {
  const started = Date.now();
  const done = await finalizeLabRun(success, ['turn'], () => new Promise(() => {}), { timeoutMs: 20 });
  assert.equal(done.verdict.ok, false);
  assert.equal(done.teardown.reason, 'timeout');
  assert.ok(Date.now() - started < 1000);
});

test('failed cleanup step cannot skip downstream resource cleanup', async () => {
  const ran = [];
  const result = await cleanupSteps([
    { name: 'browser', run: () => { ran.push('browser'); throw Error('failed'); } },
    { name: 'cluster', run: () => { ran.push('cluster'); } },
    { name: 'turn', run: () => { ran.push('turn'); } },
    { name: 'network', run: () => { ran.push('network'); } },
  ]);
  assert.deepEqual(ran, ['browser', 'cluster', 'turn', 'network']);
  assert.deepEqual(result.failures, [{ step: 'browser', reason: 'error' }]);
});

test('timed-out cleanup step still allows later steps and invalidates cleanup', async () => {
  const ran = [];
  const result = await cleanupSteps([
    { name: 'proxy', run: () => new Promise(() => {}) },
    { name: 'turn', run: () => { ran.push('turn'); } },
    { name: 'network', run: () => { ran.push('network'); } },
  ], { timeoutMs: 10 });
  assert.deepEqual(ran, ['turn', 'network']);
  assert.deepEqual(result.failures, [{ step: 'proxy', reason: 'timeout' }]);
});

test('async resource failure is not mistaken for a completed cleanup', async () => {
  const out = await cleanupSteps([{ name: 'cluster', run: () => Promise.reject(Error('credentials')) }]);
  assert.equal(out.ok, false);
  assert.doesNotMatch(JSON.stringify(out), /credentials/);
});

test('deadline arguments must be valid rather than allowing indefinite waits', async () => {
  await assert.rejects(timedOutcome(() => {}, 0), TypeError);
  await assert.rejects(timedOutcome(() => {}, Number.NaN), TypeError);
  await assert.rejects(timedOutcome(null, 100), TypeError);
});
