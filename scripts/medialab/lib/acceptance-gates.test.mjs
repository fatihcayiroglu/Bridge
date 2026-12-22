import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLabReport, evaluateFingerprints } from './acceptance-gates.mjs';

const result = (scenario, status, id = status) => ({scenario, status, id});

test('valid independent checks for every requested scenario are sufficient', () => {
  const verdict = evaluateLabReport([result('media11', 'PASS', 'M11-04'), result('media11', 'PASS', 'M11-01'), result('media11', 'PASS', 'M11-02'), result('media11', 'INFO'), result('turn', 'PASS')], ['media11', 'turn']);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.summary.PASS, 4);
});
test('BLOCKED cannot be green beside a PASS', () => {
  assert.equal(evaluateLabReport([result('media11', 'PASS'), result('media11', 'BLOCKED')], ['media11']).ok, false);
});
test('SKIPPED cannot be green beside a PASS', () => {
  assert.equal(evaluateLabReport([result('media11', 'PASS'), result('media11', 'SKIPPED')], ['media11']).ok, false);
});
test('missing requested scenario fails, even if another scenario passes', () => {
  assert.equal(evaluateLabReport([result('turn', 'PASS')], ['media11', 'turn']).ok, false);
});
test('INFO-only and empty reports do not pass', () => {
  assert.equal(evaluateLabReport([result('media11', 'INFO')], ['media11']).ok, false);
  assert.equal(evaluateLabReport([], ['media11']).ok, false);
  assert.equal(evaluateLabReport([], []).ok, false);
});
test('FAIL and malformed rows fail closed', () => {
  assert.equal(evaluateLabReport([result('media11', 'FAIL')], ['media11']).ok, false);
  assert.equal(evaluateLabReport([result('media11', 'PASS'), result('media11', 'UNKNOWN')], ['media11']).ok, false);
  assert.equal(evaluateLabReport([result('media11', 'PASS'), result('outside', 'PASS')], ['media11']).ok, false);
});
test('fingerprints require both negative control and real candidate observations', () => {
  const base = {label:'baseline',trials:12,plainTrials:6,srtpTrials:6,sharedCounterTrials:2,plainRefusedTrials:0,srtpRefusedTrials:1,indexTooOldWarnings:1};
  const cand = {label:'candidate',trials:12,plainTrials:6,srtpTrials:6,sharedCounterTrials:0,plainRefusedTrials:0,srtpRefusedTrials:0,indexTooOldWarnings:0};
  assert.equal(evaluateFingerprints(base,cand).ok, true);
  assert.equal(evaluateFingerprints({...base,sharedCounterTrials:0},cand).ok,false);
  assert.equal(evaluateFingerprints(base,{...cand,trials:0}).ok,false);
  assert.equal(evaluateFingerprints(base,{...cand,plainTrials:12,srtpTrials:0}).ok,false);
  assert.equal(evaluateFingerprints(base,{...cand,sharedCounterTrials:1}).ok,false);
  assert.equal(evaluateFingerprints(base,{...cand,indexTooOldWarnings:1}).ok,false);
});


test('MEDIA-11 requires each independently named recovery check', () => {
  const rows = [result('media11', 'PASS', 'M11-04')];
  assert.equal(evaluateLabReport(rows, ['media11']).ok, false);
  const complete = [...rows, result('media11', 'PASS', 'M11-01'), result('media11', 'PASS', 'M11-02')];
  assert.equal(evaluateLabReport(complete, ['media11']).ok, true);
  assert.equal(evaluateLabReport(complete.filter((x) => x.id !== 'M11-04'), ['media11']).ok, false);
});

test('MEDIA-11 cannot count the same check twice to hide a missing direction', () => {
  const repeated = [result('media11','PASS','M11-04'), result('media11','PASS','M11-01'), result('media11','PASS','M11-01')];
  assert.equal(evaluateLabReport(repeated, ['media11']).ok, false);
});


test('candidate cannot pass with zero observed SRTP probes after second receiver appears', () => {
  const base = {label:'baseline',trials:12,plainTrials:6,srtpTrials:6,sharedCounterTrials:2,plainRefusedTrials:0,srtpRefusedTrials:2,indexTooOldWarnings:1};
  const cand = {...base,label:'candidate',sharedCounterTrials:0,plainRefusedTrials:0,srtpRefusedTrials:0,indexTooOldWarnings:0};
  assert.equal(evaluateFingerprints(base,cand).ok,true);
  assert.equal(evaluateFingerprints(base,{...cand,srtpRefusedTrials:6}).ok,false);
  assert.equal(evaluateFingerprints(base,{...cand,plainRefusedTrials:6}).ok,false);
});
