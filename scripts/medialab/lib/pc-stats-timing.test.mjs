// V30 MEDIA-11: prove per-peer-connection WebRTC getStats timing rather than
// trusting the timestamp of a batch that sampled other connections afterward.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSelectedIcePath } from './selected-ice-path.mjs';

const base = 1794762000000;
const opts = { clientIp: '10.78.1.2', fromMs: base, toMs: base + 3000 };
function pc(start, end) {
  return { id: 'video-pc', ice:'connected', conn:'connected',
    statsSampleStartMs:start, statsSampleEndMs:end,
    inbound:[{kind:'video',transportId:'video-t'}],
    transports:[{id:'video-t',dtlsState:'connected',iceState:'connected',
      selectedCandidatePairId:'video-pair',selectedCandidatePairChanges:0,
      pair:{state:'succeeded',local:{type:'host',protocol:'udp',address:opts.clientIp,port:50000},
        remote:{type:'host',protocol:'udp',address:'10.77.0.1',port:41000}}}] };
}
function record(t, {pcStart=t-6, pcEnd=t-2, hostStart=t-20, hostEnd=t+10, pcOverride={}}={}) {
  return {ev:'sample',client:'B',tNodeStart:hostStart,tNode:hostEnd,
    s:{t,pcs:[{...pc(pcStart,pcEnd),...pcOverride}]}};
}
const trace = (...rows) => rows.map(r=>JSON.stringify(r)).join('\n');
const first = () => record(base+100);
const last = () => record(base+2900);

test('V30: video ICE evidence requires actual per-connection getStats timestamps (not only batch time)',()=>{
  const old=last();delete old.s.pcs[0].statsSampleStartMs;delete old.s.pcs[0].statsSampleEndMs;
  assert.throws(()=>deriveSelectedIcePath(trace(first(),old),opts),/per-connection|getStats.*timestamp|stats.*timestamp/i);
});
test('V30: delayed unrelated peer connection cannot move earlier video measurement after capture window',()=>{
  const late=record(base+4000,{hostStart:base+2700,hostEnd:base+4020,
    pcStart:base+2800,pcEnd:base+2820});
  const result=deriveSelectedIcePath(trace(first(),late),opts);
  assert.equal(result.evidence.lastSampleMs,base+2820);
  assert.equal(result.evidence.sampleCount,2);
});
test('V30: video getStats sampled before capture window must not be relabeled by batch completion inside it',()=>{
  const stale=record(base+1400,{hostStart:base-1700,hostEnd:base+1450,
    pcStart:base-1000,pcEnd:base-900});
  assert.throws(()=>deriveSelectedIcePath(trace(stale,last()),opts),/not enough|coverage|outside|timestamp|window/i);
});
test('V30: slow video getStats cannot be treated as a precise instant of ICE observation',()=>{
  const slow=record(base+2300,{hostStart:base+10,hostEnd:base+2350,
    pcStart:base+100,pcEnd:base+2290});
  assert.throws(()=>deriveSelectedIcePath(trace(first(),slow,last()),opts),/getStats.*duration|too slow|sample.*duration/i);
});
test('V30: impossible per-connection times outside collection bounds are rejected',()=>{
  const bad=record(base+2900,{pcStart:base-120000,pcEnd:base+2898});
  assert.throws(()=>deriveSelectedIcePath(trace(first(),bad),opts),/per-connection|getStats.*timestamp|stats.*timestamp|bounds/i);
});
test('V30: video getStats completion cannot be after the batch timestamp',()=>{
  const bad=record(base+2900,{pcStart:base+2890,pcEnd:base+3000});
  assert.throws(()=>deriveSelectedIcePath(trace(first(),bad),opts),/per-connection|getStats.*timestamp|stats.*timestamp|bounds/i);
});
test('V30: reusing one video PC measurement with fresh batch timestamps is not two independent samples',()=>{
  const duplicate=record(base+2900,{hostStart:base+100,hostEnd:base+2910,
    pcStart:base+95,pcEnd:base+98});
  assert.throws(()=>deriveSelectedIcePath(trace(first(),duplicate),opts),/duplicate|independent/i);
});
test('V30: actual injected browser sampler timestamps each peer connection before and after its getStats call', async()=>{
  const source=fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'page.js'),'utf8');
  let calls=0;
  class Peer {
    connectionState='connected'; iceConnectionState='connected';
    constructor(){} addEventListener(){}
    async getStats(){ const id=++calls; if(id===2) await new Promise(r=>setTimeout(r,35)); return new Map(); }
  }
  const context={window:{RTCPeerConnection:Peer},navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[]}), getDisplayMedia:async()=>({getTracks:()=>[]})}},
    document:{querySelectorAll:()=>[]},Date,setTimeout};
  vm.runInNewContext(source,context);
  new context.window.RTCPeerConnection(); new context.window.RTCPeerConnection();
  const sample=await context.window.__mlSample();
  const [p1,p2]=sample.pcs;
  for (const p of [p1,p2]) {
    assert.ok(Number.isSafeInteger(p.statsSampleStartMs));
    assert.ok(Number.isSafeInteger(p.statsSampleEndMs));
    assert.ok(p.statsSampleStartMs<=p.statsSampleEndMs);
    assert.ok(p.statsSampleEndMs<=sample.t);
  }
  assert.ok(p1.statsSampleEndMs < p2.statsSampleEndMs);
});
