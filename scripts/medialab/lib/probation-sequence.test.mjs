import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sequencePhaseStats} from './probation-sequence.mjs';

test('pre-C2 gap is not mistaken for a C2-triggered discontinuity', () => {
  const s = sequencePhaseStats([
    {t:1,seq:100}, {t:2,seq:103}, {t:4,seq:104},
    {t:10,seq:105}, {t:11,seq:106},
  ], 9);
  assert.equal(s.preC2NonContiguous,1);
  assert.equal(s.postC2NonContiguous,0);
  assert.equal(s.nonContiguous,1);
  assert.deepEqual([s.beforeC2,s.afterC2], [3,2]);
});

test('C2-phase jump is counted even if one packet is before the boundary', () => {
  const s = sequencePhaseStats([
    {t:1,seq:100}, {t:7,seq:101}, {t:10,seq:900}, {t:11,seq:901},
  ], 10);
  assert.equal(s.postC2NonContiguous,1);
  assert.equal(s.preC2NonContiguous,0);
  assert.equal(s.firstJumps[0].from,101);
  assert.equal(s.firstJumps[0].to,900);
});

test('16-bit sequence number rollover is continuous', () => {
  const s = sequencePhaseStats([{t:1,seq:65535},{t:2,seq:0},{t:3,seq:1}], 2);
  assert.equal(s.nonContiguous,0);
});

test('duplicate RTP sequence numbers are discontinuities', () => {
  const s = sequencePhaseStats([{t:1,seq:10},{t:2,seq:10}], 2);
  assert.equal(s.postC2NonContiguous,1);
});

test('nonmonotonic packet timing or malformed RTP is rejected rather than misclassified', () => {
  assert.throws(()=>sequencePhaseStats([{t:3,seq:3},{t:2,seq:4}],2),/invalid or unordered/);
  assert.throws(()=>sequencePhaseStats([{t:1,seq:-1}],2),/invalid or unordered/);
  assert.throws(()=>sequencePhaseStats([{t:1,seq:65536}],2),/invalid or unordered/);
  assert.throws(()=>sequencePhaseStats([],NaN),/timestamp required/);
});
