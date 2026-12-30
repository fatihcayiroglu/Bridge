// scripts/bench/bench.test.mjs — measurements are compared only when the evidence allows it (directive 43).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { environment, sameEnvironment, workload } from './environment.mjs';
import { compare, mannWhitney } from './compare.mjs';

const env = environment({ browser: 'chromium 131' });
const work = workload('message_send', { messages: 50, members: 2 });
const run = (product, samples, over = {}) => ({ product, environment: env, workload: work, samples, ...over });
const slow = [100, 104, 98, 101, 103, 99, 102, 100];
const fast = [60, 63, 59, 61, 62, 60, 64, 61];

test('the environment names the machine class and nothing that identifies a person or host', () => {
  assert.ok(env.cores > 0 && env.memoryGiB >= 0 && env.cpu);
  const text = JSON.stringify(env);
  for (const secret of [process.env.USER, process.env.HOME].filter((v) => v && v.length > 3)) assert.equal(text.includes(secret), false);
  assert.deepEqual(sameEnvironment(env, { ...env, commit: 'other' }), []);
  assert.deepEqual(sameEnvironment(env, { ...env, cores: env.cores + 1 }), ['cores']);
});

test('a workload fingerprint does not depend on key order and changes with any parameter', () => {
  assert.equal(workload('w', { a: 1, b: 2 }).fingerprint, workload('w', { b: 2, a: 1 }).fingerprint);
  assert.notEqual(workload('w', { a: 1 }).fingerprint, workload('w', { a: 2 }).fingerprint);
});

test('Mann-Whitney tells clearly separated runs from overlapping ones', () => {
  assert.ok(mannWhitney(slow, fast) < 0.01);
  assert.ok(mannWhitney(slow, [101, 99, 103, 100, 102, 98, 104, 100]) > 0.5);
});

test('same machine and work: faster only outside the spread, otherwise no clear difference', () => {
  const r = compare(run('Bridge', { send: slow, open: slow }), run('Bridge', { send: fast, open: [...slow].reverse() }));
  assert.equal(r.comparable, true);
  assert.equal(r.steps.find((s) => s.step === 'send').verdict, 'faster');
  assert.equal(r.steps.find((s) => s.step === 'open').verdict, 'no_clear_difference');
});

test('different work is not compared, and another machine gives numbers without a verdict', () => {
  assert.deepEqual(compare(run('A', { send: slow }), run('B', { send: fast }, { workload: workload('message_send', { messages: 51, members: 2 }) })),
    { comparable: false, reason: 'different_workload', steps: [] });
  const other = compare(run('A', { send: slow }), run('B', { send: fast }, { environment: { ...env, cpu: 'Another CPU' } }));
  assert.deepEqual(other.environmentDiffers, ['cpu']);
  assert.equal(other.steps[0].verdict, 'different_environment');
});

test('a step only one product measured, or too few samples, gets no verdict', () => {
  const r = compare(run('Bridge', { send: slow, call: slow }), run('Other', { send: fast.slice(0, 3) }));
  assert.equal(r.steps.find((s) => s.step === 'call').verdict, 'not_measured_in_both');
  assert.equal(r.steps.find((s) => s.step === 'send').verdict, 'too_few_samples');
});

test('a PERFJSON line becomes a result file with its environment and workload', async () => {
  const { fromPerfJson } = await import('./from-perfjson.mjs');
  const r = fromPerfJson('noise\nPERFJSON {"label":"x","iterations":7,"samples":{"send":[1,2,3]}}\n', { browser: 'chromium 131' });
  assert.equal(r.environment.browser, 'chromium 131');
  assert.deepEqual(r.samples, { send: [1, 2, 3] });
  assert.equal(r.workload.parameters.steps, 'send');
  assert.throws(() => fromPerfJson('no line'), /no PERFJSON/);
});
