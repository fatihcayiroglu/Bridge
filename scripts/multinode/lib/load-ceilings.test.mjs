// P9-06 — pure parts of the load-ceiling harness: percentiles, step verdicts, ceilings and step parsing.
// Run with `npm run test:recovered` (scripts/multinode/lib/*.test.mjs) from the repository root.
import test from 'node:test';
import assert from 'node:assert/strict';
import { percentile, summarize, stepPasses, ceilingOf, parseSteps, combineSummaries, summarizeSoak, checkpointDocument, parseCheckpoint, completedScenarios, parseRunOptions, rssMiB, memoryDrift, OBJECTIVES, DEFAULT_STEPS, MIXED_STEPS } from '../load-ceilings.mjs';

test('percentile uses nearest-rank on sorted samples', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(s, 50), 5);
  assert.equal(percentile(s, 95), 10);
  assert.equal(percentile(s, 0), 1);
  assert.equal(percentile([], 95), null);
});

test('summarize reports counts, error rate and rounded percentiles', () => {
  const s = summarize([30.04, 10, 20], 4, 1);
  assert.deepEqual(s, { attempts: 4, failures: 1, errorRate: 0.25, p50: 20, p95: 30, p99: 30, max: 30 });
  assert.deepEqual(summarize([], 0, 0), { attempts: 0, failures: 0, errorRate: 0, p50: null, p95: null, p99: null, max: null });
});

test('a step passes only with p95 and error rate inside the objective, and never without samples', () => {
  const o = { p95Ms: 500, maxErrorRate: 0.01 };
  assert.equal(stepPasses({ p95: 499, errorRate: 0.01 }, o), true);
  assert.equal(stepPasses({ p95: 501, errorRate: 0 }, o), false);
  assert.equal(stepPasses({ p95: 10, errorRate: 0.02 }, o), false);
  assert.equal(stepPasses({ p95: null, errorRate: 0 }, o), false);
});

test('the ceiling is the last passing step before the first failure', () => {
  assert.equal(ceilingOf([{ step: 5, pass: true }, { step: 10, pass: true }, { step: 20, pass: false }]), 10);
  assert.equal(ceilingOf([{ step: 5, pass: false }]), null);
  assert.equal(ceilingOf([{ step: 5, pass: true }, { step: 10, pass: true }]), 10);
  assert.equal(ceilingOf([]), null);
});

test('steps can be overridden per scenario and invalid steps are refused', () => {
  const s = parseSteps(['--steps=realtime:2,4', '--nodes=A,B', '--steps=history:1'], DEFAULT_STEPS);
  assert.deepEqual(s.realtime, [2, 4]);
  assert.deepEqual(s.history, [1]);
  assert.deepEqual(s.connections, DEFAULT_STEPS.connections);
  assert.throws(() => parseSteps([], { connections: [0] }), RangeError);
  assert.throws(() => parseSteps([], { connections: [6000] }), RangeError);
  assert.throws(() => parseSteps([], { connections: [] }), RangeError);
  assert.deepEqual(parseSteps(['--steps=bogus:1', '--steps=history:x'], DEFAULT_STEPS), DEFAULT_STEPS);
  assert.deepEqual(Object.keys(OBJECTIVES).sort(), ['connections', 'history', 'realtime']);
});

test('combineSummaries totals attempts/failures and reports the worst p95/max with components', () => {
  const combined = combineSummaries([
    { attempts: 10, failures: 1, errorRate: 0.1, p95: 120, max: 400 },
    { attempts: 5, failures: 0, errorRate: 0, p95: 300, max: 900 },
  ]);
  assert.equal(combined.attempts, 15);
  assert.equal(combined.failures, 1);
  assert.equal(combined.errorRate, 1 / 15);
  assert.equal(combined.p95, 300);
  assert.equal(combined.max, 900);
  assert.equal(combined.components.length, 2);
  assert.deepEqual(combined.components[1], { index: 1, attempts: 5, failures: 0, errorRate: 0, p95: 300, max: 900 });
});

test('combineSummaries handles no components and missing samples', () => {
  assert.deepEqual(combineSummaries([]), { attempts: 0, failures: 0, errorRate: 0, p95: null, max: null, components: [] });
  const one = combineSummaries([{ attempts: 0, failures: 0, p95: null, max: null }]);
  assert.equal(one.attempts, 0);
  assert.equal(one.p95, null);
  assert.equal(one.max, null);
});

test('summarizeSoak is stable only when every expected window passes', () => {
  const failed = summarizeSoak([
    { window: 1, attempts: 10, failures: 0, errorRate: 0, p95: 400, pass: true },
    { window: 2, attempts: 10, failures: 1, errorRate: 0.1, p95: 600, pass: false },
  ], 2);
  assert.equal(failed.stable, false);
  assert.equal(failed.passed, false);
  assert.equal(failed.minP95, 400);
  assert.equal(failed.maxErrorRate, 0.1);
  const good = summarizeSoak([
    { window: 1, attempts: 10, failures: 0, errorRate: 0, p95: 400, pass: true },
    { window: 2, attempts: 10, failures: 0, errorRate: 0, p95: 500, pass: true },
  ], 2);
  assert.equal(good.stable, true);
  assert.equal(good.passed, true);
  assert.equal(good.minP95, 400);
  assert.equal(good.maxErrorRate, 0);
  const short = summarizeSoak([{ window: 1, attempts: 1, failures: 0, errorRate: 0, p95: 10, pass: true }], 3);
  assert.equal(short.stable, false);
  assert.equal(short.windows, 1);
  assert.equal(short.expectedWindows, 3);
});

test('checkpointDocument and parseCheckpoint round-trip and reject unsupported input', () => {
  const doc = checkpointDocument({
    hardware: { cpus: 8 },
    objectives: OBJECTIVES,
    labLimits: { A: '1' },
    topology: { directToNode: true },
    scenarios: { realtime: { complete: true, ceiling: 20, lastStep: 20, brokeAt: null, results: [] } },
  });
  const parsed = parseCheckpoint(JSON.stringify(doc));
  assert.equal(parsed.kind, 'checkpoint');
  assert.equal(parsed.version, 1);
  assert.deepEqual(completedScenarios(parsed), ['realtime']);
  assert.throws(() => parseCheckpoint(JSON.stringify({ ...doc, version: 2 })), RangeError);
  assert.throws(() => parseCheckpoint(JSON.stringify({ ...doc, kind: 'summary' })), TypeError);
  assert.throws(() => parseCheckpoint('{not json'), /valid JSON/);
  assert.throws(() => completedScenarios({ kind: 'summary', version: 1, scenarios: {} }), TypeError);
  assert.deepEqual(completedScenarios(parseCheckpoint(JSON.stringify({ ...doc, scenarios: { realtime: { complete: false } } }))), []);
});

test('parseRunOptions reads soak/checkpoint options and rejects bad values', () => {
  assert.deepEqual(parseRunOptions(['--steps=realtime:2']), { checkpoint: null, resume: null, soakMinutes: null, soakWindowSeconds: 60, soakSenders: null, noS3: false });
  assert.deepEqual(parseRunOptions(['--soak-minutes=0.5', '--soak-window-seconds=30', '--soak-senders=12', '--checkpoint=ck.json', '--resume=prev.json']), {
    checkpoint: 'ck.json', resume: 'prev.json', soakMinutes: 0.5, soakWindowSeconds: 30, soakSenders: 12, noS3: false,
  });
  assert.throws(() => parseRunOptions(['--soak-minutes=0']), RangeError);
  assert.throws(() => parseRunOptions(['--soak-window-seconds=0']), RangeError);
  assert.throws(() => parseRunOptions(['--soak-senders=0']), RangeError);
});

test('parseSteps accepts mixed steps and validates them like the other scenarios', () => {
  const s = parseSteps(['--steps=mixed:5,10'], DEFAULT_STEPS);
  assert.deepEqual(s.mixed, [5, 10]);
  assert.deepEqual(s.realtime, DEFAULT_STEPS.realtime);
  assert.throws(() => parseSteps(['--steps=mixed:0'], DEFAULT_STEPS), RangeError);
  assert.deepEqual(parseSteps(['--steps=bogus:1'], DEFAULT_STEPS), DEFAULT_STEPS);
  assert.deepEqual(MIXED_STEPS, { mixed: [10, 20, 40, 80] });
});

test('resident memory is read from /proc in MiB, and nothing when it cannot be read', () => {
  const status = 'Name:\tnode\nVmPeak:\t  900000 kB\nVmRSS:\t  204800 kB\nThreads:\t11\n';
  assert.equal(rssMiB(42, (path) => { assert.equal(path, '/proc/42/status'); return status; }), 200);
  assert.equal(rssMiB(42, () => 'Name:\tnode\n'), null);
  assert.equal(rssMiB(42, () => { throw new Error('gone'); }), null);
});

test('a soak tells how memory moved after the first window', () => {
  assert.equal(memoryDrift([]), null);
  assert.equal(memoryDrift([{ rssMiB: 300 }]), null, 'warm-up alone says nothing');
  const steady = memoryDrift([{ rssMiB: 150 }, { rssMiB: 300 }, { rssMiB: 310 }, { rssMiB: 302 }]);
  assert.deepEqual(steady, { firstMiB: 300, lastMiB: 302, peakMiB: 310, growthMiB: 2, perHourMiB: null });
  const unread = memoryDrift([{ rssMiB: 100 }, { rssMiB: null }, { rssMiB: 120 }, { rssMiB: 140 }]);
  assert.equal(unread.growthMiB, 20);
});

test('--no-s3 is read as an option of its own', () => {
  assert.equal(parseRunOptions(['--no-s3']).noS3, true);
  assert.equal(parseRunOptions([]).noS3, false);
});
