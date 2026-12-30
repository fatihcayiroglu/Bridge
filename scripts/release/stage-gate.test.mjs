// scripts/release/stage-gate.test.mjs — release stages have explicit criteria, and none is met without evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadStages, validate, evaluate } from './stage-gate.mjs';

const stages = loadStages();
const deps = { registerValid: () => true, changelog: () => '## [1.126.0] - 2027-01-01' };
const NOW = Date.parse('2027-02-01T00:00:00Z');

test('every stage has entry and exit criteria, waits on the owner after internal testing, and follows the one before', () => {
  assert.deepEqual(validate(stages), []);
  assert.deepEqual(stages.map((s) => s.id), ['internal', 'alpha', 'beta', 'public_beta', 'rc', 'stable']);
});

test('the validator catches a stage without exit criteria or without the owner', () => {
  const broken = structuredClone(stages);
  broken[1].exit = [];
  broken[2].entry = broken[2].entry.filter((c) => c.id !== 'owner_approval');
  const problems = validate(broken);
  assert.ok(problems.includes('alpha: no exit criteria'));
  assert.ok(problems.includes("beta: entry needs the owner's approval (rule 28)"));
});

test('with no evidence nothing is met', () => {
  const r = evaluate(stages, 'alpha', 'entry', {}, { now: NOW, deps });
  assert.equal(r.ok, false);
  assert.ok(r.results.every((c) => !c.met));
});

test('alpha may be entered with every criterion evidenced, and not with a retried workflow', () => {
  const evidence = {
    exited: { internal: true },
    decisions: { alpha: { owner_approval: { by: 'owner', at: '2027-01-02' } } },
    records: { alpha: { known_limits: 'sent with the invite', on_call: 'the owner' } },
  };
  assert.equal(evaluate(stages, 'alpha', 'entry', evidence, { now: NOW, deps }).ok, true);

  const internal = { commit: 'a'.repeat(40), requiredWorkflows: ['Quality Gate'], workflows: [{ name: 'Quality Gate', sha: 'a'.repeat(40), conclusion: 'success', runAttempt: 2 }],
    records: { internal: { restore_proven: 'run 1' } } };
  const r = evaluate(stages, 'internal', 'entry', internal, { now: NOW, deps });
  assert.equal(r.results.find((c) => c.id === 'suites_green').met, false);
  internal.workflows[0].runAttempt = 1;
  assert.equal(evaluate(stages, 'internal', 'entry', internal, { now: NOW, deps }).ok, true);
});

test('time in a stage, blockers, security.txt and the changelog are checked, not assumed', () => {
  const ev = { stageStartedAt: { alpha: '2027-01-25T00:00:00Z' }, openBlockers: 0, records: { alpha: { zero_data_loss: 'y', zero_critical_security: 'y', postmortems: 'none needed' } } };
  const r = evaluate(stages, 'alpha', 'exit', ev, { now: NOW, deps });
  assert.equal(r.results.find((c) => c.id === 'two_weeks').reason, '7 of 14 days');
  ev.stageStartedAt.alpha = '2027-01-01T00:00:00Z';
  assert.equal(evaluate(stages, 'alpha', 'exit', ev, { now: NOW, deps }).ok, true);
  ev.openBlockers = 1;
  assert.equal(evaluate(stages, 'alpha', 'exit', ev, { now: NOW, deps }).ok, false);
  const pb = evaluate(stages, 'public_beta', 'entry', { securityTxt: { contact: 'x', expires: '2027-01-01' } }, { now: NOW, deps });
  assert.match(pb.results.find((c) => c.id === 'disclosure').reason, /expired/);
  const st = evaluate(stages, 'stable', 'entry', { version: '1.127.0' }, { now: NOW, deps });
  assert.match(st.results.find((c) => c.id === 'changelog').reason, /no entry for 1\.127\.0/);
});
