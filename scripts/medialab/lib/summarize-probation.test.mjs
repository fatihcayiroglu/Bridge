import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProbation } from './summarize-probation.mjs';

const row = (n, srtp, after = 2) => ({
  trial: n, srtp, srtpWarn: 0,
  C1: { probes: 4 + after, beforeC2: 4, afterC2: after, nonContiguous: after ? 1 : 0, preC2NonContiguous: 0, postC2NonContiguous: after ? 1 : 0 },
  C2: { probes: 3, beforeC2: 0, afterC2: 3, nonContiguous: 0, preC2NonContiguous: 0, postC2NonContiguous: 0 },
});
const arm = (srtp, fn = (n) => row(n, srtp)) => [
  JSON.stringify({ mediasoup: '3.31.0', workerBin: '/trusted/worker' }),
  ...Array.from({length: 6}, (_, i) => JSON.stringify(fn(i + 1))),
].join('\n');
const valid = () => ({label: 'candidate', plainJsonl: arm(false, (n) => row(n, false, 2)), srtpJsonl: arm(true, (n) => row(n, true, 2)), srtpStderr: ''});

test('summarizes six distinct real receiver-probe trials per mode', () => {
  const v = summarizeProbation(valid());
  assert.deepEqual(v, {label:'candidate',trials:12,plainTrials:6,srtpTrials:6,
    sharedCounterTrials:12,plainRefusedTrials:0,srtpRefusedTrials:0,indexTooOldWarnings:0});
});
test('counts structured worker warnings even when debug stderr is unavailable', () => {
  const srtpJsonl = arm(true, (n) => ({ ...row(n, true), srtpWarn: n === 1 ? 3 : 0 }));
  assert.equal(summarizeProbation({ ...valid(), srtpJsonl }).indexTooOldWarnings, 3);
  assert.equal(summarizeProbation({ ...valid(), srtpJsonl, srtpStderr: 'index too old\n' }).indexTooOldWarnings, 3);
});
test('rejects repeated trial numbers even if the row count is six', () => {
  assert.throws(() => summarizeProbation({...valid(),plainJsonl:arm(false, () => row(1, false))}), /duplicate/);
});
test('rejects missing or wrong-arm trials', () => {
  assert.throws(() => summarizeProbation({...valid(),srtpJsonl: arm(true).split('\n').slice(0, 6).join('\n')}), /six trial records/);
  assert.throws(() => summarizeProbation({...valid(),srtpJsonl:arm(true, (n) => row(n, false))}), /SRTP mode mismatch/);
});
test('rejects zero C2 reception and impossible packet counters', () => {
  assert.throws(() => summarizeProbation({...valid(),plainJsonl:arm(false, (n) => n === 3 ? {...row(n,false), C2: {probes:0,beforeC2:0,afterC2:0,nonContiguous:0}} : row(n,false))}), /packet counters/);
  assert.throws(() => summarizeProbation({...valid(),plainJsonl:arm(false, (n) => n === 3 ? {...row(n,false), C1: {...row(n,false).C1,afterC2:999}} : row(n,false))}), /packet counters/);
});
test('candidate missing probes after C2 are counted, not accepted as healthy', () => {
  const value = summarizeProbation({...valid(),plainJsonl:arm(false, (n) => row(n,false,0)),srtpJsonl:arm(true,(n)=>row(n,true,0))});
  assert.equal(value.plainRefusedTrials, 6);
  assert.equal(value.srtpRefusedTrials, 6);
});
test('rejects wrong or missing metadata and negative warning counts', () => {
  const doc = valid();
  assert.throws(() => summarizeProbation({...doc,plainJsonl:doc.plainJsonl.replace(/"mediasoup":"3.31.0"/, '"ignored":true')}), /metadata header/);
  assert.throws(() => summarizeProbation({...doc,plainJsonl:arm(false,(n)=>n===2?{...row(n,false),srtpWarn:-1}:row(n,false))}), /warning count/);
});


test('rejects traces with no C1 pre-control packets, even if C1 later has packets', () => {
  assert.throws(() => summarizeProbation({...valid(),plainJsonl:arm(false,(n)=>n===4?{...row(n,false),C1:{probes:2,beforeC2:0,afterC2:2,nonContiguous:1,preC2NonContiguous:0,postC2NonContiguous:1}}:row(n,false))}), /timing control/);
});
