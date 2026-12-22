import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProbation } from './summarize-probation.mjs';

// A gap observed before C2 exists cannot demonstrate that C2 disturbed C1.
const trial = (n, srtp, c1 = {}) => ({
  trial: n, srtp, srtpWarn: 0,
  C1: {
    probes: 7, beforeC2: 4, afterC2: 3,
    nonContiguous: 1, preC2NonContiguous: 1, postC2NonContiguous: 0, ...c1,
  },
  C2: { probes: 3, beforeC2: 0, afterC2: 3,
    nonContiguous: 0, preC2NonContiguous: 0, postC2NonContiguous: 0 },
});
const arm = (srtp, make = (n) => trial(n, srtp)) => [
  JSON.stringify({mediasoup: '3.31.0', workerBin: '/trusted/worker'}),
  ...Array.from({length: 6}, (_, i) => JSON.stringify(make(i + 1))),
].join('\n');
const doc = (makePlain, makeSrtp = makePlain) => ({
  label: 'baseline', plainJsonl: arm(false, makePlain), srtpJsonl: arm(true, makeSrtp), srtpStderr: '',
});

test('a sequence discontinuity only before C2 does not reproduce shared-counter defect', () => {
  const result = summarizeProbation(doc((n) => trial(n, false), (n) => trial(n, true)));
  assert.equal(result.sharedCounterTrials, 0);
});

test('discontinuities after C2 count toward the shared-counter fingerprint', () => {
  const after = (n, srtp) => trial(n, srtp, {preC2NonContiguous: 0, postC2NonContiguous: 1});
  const result = summarizeProbation(doc((n) => after(n, false), (n) => after(n, true)));
  assert.equal(result.sharedCounterTrials, 12);
});

test('missing phase-specific counts cannot be mistaken for complete evidence', () => {
  const make = (n, srtp) => { const r = trial(n, srtp); delete r.C1.postC2NonContiguous; return r; };
  assert.throws(() => summarizeProbation(doc((n) => make(n, false), (n) => make(n, true))), /phase|counter|inconsistent/i);
});

test('nonContiguous must equal pre-plus-post gaps, not a fabricated split', () => {
  const make = (n, srtp) => trial(n, srtp, {preC2NonContiguous: 1, postC2NonContiguous: 1});
  assert.throws(() => summarizeProbation(doc((n) => make(n, false), (n) => make(n, true))), /phase|counter|inconsistent/i);
});

test('C1 pre/post gaps must fit into the number of observed packets in each phase', () => {
  const make = (n, srtp) => trial(n, srtp, {preC2NonContiguous: 5, postC2NonContiguous: 0, nonContiguous: 5});
  assert.throws(() => summarizeProbation(doc((n) => make(n, false), (n) => make(n, true))), /phase|counter|inconsistent/i);
});

test('C2 cannot report discontinuities before C2 exists', () => {
  const make = (n, srtp) => ({...trial(n, srtp), C2: {probes:3, beforeC2:0, afterC2:3,
    nonContiguous:1, preC2NonContiguous:1, postC2NonContiguous:0}});
  assert.throws(() => summarizeProbation(doc((n) => make(n, false), (n) => make(n, true))), /phase|counter|inconsistent/i);
});

test('one arm cannot have different mediasoup/package worker metadata', () => {
  const input = doc((n) => trial(n, false), (n) => trial(n, true));
  input.srtpJsonl = input.srtpJsonl.replace('"mediasoup":"3.31.0"','"mediasoup":"3.26.0"');
  assert.throws(() => summarizeProbation(input), /metadata|worker|version/i);
});

test('the two trial arms must bind to the same worker binary path', () => {
  const input = doc((n) => trial(n, false), (n) => trial(n, true));
  input.srtpJsonl = input.srtpJsonl.replace('/trusted/worker', '/other/worker');
  assert.throws(() => summarizeProbation(input), /metadata|worker|path/i);
});

test('expected worker binary is independently bound to both trial arms', () => {
  const input = doc((n) => trial(n, false), (n) => trial(n, true));
  assert.throws(() => summarizeProbation({...input, expectedWorkerBin: '/different/worker'}), /requested worker/);
  assert.equal(summarizeProbation({...input, expectedWorkerBin: '/trusted/worker'}).sharedCounterTrials, 0);
});

test('worker metadata cannot be null or blank', () => {
  const input = doc((n) => trial(n, false), (n) => trial(n, true));
  for (const invalid of ['null', '""']) {
    assert.throws(() => summarizeProbation({...input, plainJsonl: input.plainJsonl.replace('"/trusted/worker"', invalid)}), /metadata header/);
  }
});

test('C2 packets from before its construction are inconsistent evidence', () => {
  const make = (n, srtp) => ({...trial(n, srtp),
    C2: {probes:3,beforeC2:1,afterC2:2,nonContiguous:0,preC2NonContiguous:0,postC2NonContiguous:0}});
  assert.throws(() => summarizeProbation(doc((n) => make(n,false),(n) => make(n,true))), /timing control/);
});
