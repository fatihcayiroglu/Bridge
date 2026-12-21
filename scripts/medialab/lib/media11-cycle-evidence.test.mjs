import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessMedia11 } from './media11-gates.mjs';

const plan = { congestionKbps: 64, squeezeMs: 20_000 };
const cycle = (n) => ({
  cycle: n, warmMs: 1200, impairmentObserved: true,
  squeezeReceiverKbps: 40, squeezeElapsedMs: 20_550,
  resumeAtoB: 3000, resumeBtoA: 4000,
});
const verify = (rows, options = plan) => assessMedia11(rows, 2, 15_000, options);

test('rejects an identical cycle reused under the same ID', () => {
  assert.equal(verify([cycle(1), cycle(1)]).complete, false);
});
test('rejects gap and non-sequential cycle IDs despite complete-looking samples', () => {
  assert.equal(verify([cycle(1), cycle(3)]).complete, false);
  assert.equal(verify([{...cycle(1), cycle: '1'}, cycle(2)]).complete, false);
});
test('rejects a claimed congestion observation without a rate measurement', () => {
  assert.equal(verify([{...cycle(1), squeezeReceiverKbps: undefined}, cycle(2)]).complete, false);
});
test('rejects negative or excessive squeeze rates, not just a PASS flag', () => {
  assert.equal(verify([{...cycle(1), squeezeReceiverKbps: -1}, cycle(2)]).complete, false);
  assert.equal(verify([{...cycle(1), squeezeReceiverKbps: 130}, cycle(2)]).complete, false);
});
test('rejects insufficient or unmeasured squeeze duration', () => {
  assert.equal(verify([{...cycle(1), squeezeElapsedMs: 10_000}, cycle(2)]).complete, false);
  assert.equal(verify([{...cycle(1), squeezeElapsedMs: null}, cycle(2)]).complete, false);
});
test('requires an independently supplied, valid congestion plan', () => {
  assert.equal(verify([cycle(1),cycle(2)], {}).complete, false);
  assert.equal(verify([cycle(1),cycle(2)], {congestionKbps:0,squeezeMs:20000}).complete, false);
});
test('correctly retains separate A-to-B and B-to-A recovery requirements', () => {
  assert.deepEqual(verify([cycle(1),cycle(2)]), {complete:true,aToB:true,bToA:true});
  assert.deepEqual(verify([cycle(1),{...cycle(2),resumeBtoA:16_000}]), {complete:true,aToB:true,bToA:false});
});
