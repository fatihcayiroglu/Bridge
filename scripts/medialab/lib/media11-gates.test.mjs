import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessMedia11 } from './media11-gates.mjs';
const plan = { congestionKbps:64, squeezeMs:20000 };
const ok = { cycle:1, warmMs:2000, impairmentObserved:true, squeezeReceiverKbps:42, squeezeElapsedMs:20400, resumeAtoB:3000, resumeBtoA:4000 };
const assess = (rows, cycles, limit) => assessMedia11(rows, cycles, limit, plan);
test('MEDIA-11 refuses zero cycles / empty proof', () => {
  assert.deepEqual(assess([],0,15000),{complete:false,aToB:false,bToA:false});
});
test('MEDIA-11 requires all cycles', () => {
  assert.equal(assess([ok],2,15000).complete,false);
});
test('MEDIA-11 requires warmup and observed congestion', () => {
  assert.equal(assess([{...ok,warmMs:null}],1,15000).complete,false);
  assert.equal(assess([{...ok,impairmentObserved:false}],1,15000).complete,false);
});
test('MEDIA-11 never conflates A→B with B→A', () => {
  assert.deepEqual(assess([{...ok,resumeAtoB:16000}],1,15000), {complete:true,aToB:false,bToA:true});
});
test('MEDIA-11 accepts only fully measured timely recovery', () => {
  assert.deepEqual(assess([ok,{...ok,cycle:2}],2,15000), {complete:true,aToB:true,bToA:true});
});
