// MEDIA-11: a getStats() rejection must never disappear behind another peer's
// delayed batch completion and turn an evidence gap into a selected-path PASS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSelectedIcePath } from './selected-ice-path.mjs';

const start = 1794762000000;
const opts = { clientIp: '10.78.1.2', fromMs: start, toMs: start + 3000 };
const pathInfo = { state: 'succeeded', local: { type: 'host', protocol: 'udp', address: opts.clientIp, port: 50000 },
  remote: { type: 'host', protocol: 'udp', address: '10.77.0.1', port: 41000 } };
const validPc = (t, id='video') => ({ id, ice:'connected', conn:'connected', statsSampleStartMs:t-10,
  statsSampleEndMs:t-2, inbound:[{ kind:'video', transportId:'tr' }],
  transports:[{ id:'tr', iceState:'connected', dtlsState:'connected', selectedCandidatePairId:'pair',
    selectedCandidatePairChanges:0, pair:pathInfo }] });
const record = (t, pcs, { hostStart=t-25, hostEnd=t+10, batch=t }={}) => ({ ev:'sample', client:'B',
  tNodeStart:hostStart, tNode:hostEnd, s:{t:batch,pcs} });
const trace = (...items) => items.map(x=>JSON.stringify(x)).join('\n');
const validTrace = () => [record(start+150,[validPc(start+150)]), record(start+2850,[validPc(start+2850)])];
const failedPc = (t,id='video') => ({ id, conn:'connected', ice:'connected', inbound:[], transports:[],
  statsSampleStartMs:t-20, statsSampleEndMs:t, statsError:'getStats-rejected' });

test('V31: failed video getStats inside interval cannot be hidden by slow unrelated batch completion', () => {
  const [first,last]=validTrace();
  // Video failed at +1.5 s, but an unrelated PC finishes the batch after +3.4 s.
  const hidden=record(start+1500,[failedPc(start+1500), {id:'unrelated',conn:'connected',inbound:[],transports:[],
    statsSampleStartMs:start+1501,statsSampleEndMs:start+3400}],
    {hostStart:start+1400,hostEnd:start+3420,batch:start+3410});
  assert.throws(()=>deriveSelectedIcePath(trace(first,hidden,last),opts),/getStats|failed|rejected/i);
});

test('V31: an explicit video pc ID does not allow its getStats error to be hidden by another healthy video connection', () => {
  const [first,last]=validTrace();
  const mixed=record(start+1200,[failedPc(start+1200),validPc(start+1250,'other')],
    {hostStart:start+1150,hostEnd:start+1300,batch:start+1280});
  assert.throws(()=>deriveSelectedIcePath(trace(first,mixed,last),{...opts,pcId:'video'}),/getStats|failed|rejected/i);
});

test('V31: unspecified pcId fails closed on a peer error even if another peer has video', () => {
  const [first,last]=validTrace();
  const mixed=record(start+1200,[failedPc(start+1200,'unknown'),validPc(start+1250)],
    {hostStart:start+1150,hostEnd:start+1300,batch:start+1280});
  assert.throws(()=>deriveSelectedIcePath(trace(first,mixed,last),opts),/getStats|failed|rejected/i);
});

test('V31: explicit pcId excludes failures on independently identified unrelated peers', () => {
  const [first,last]=validTrace();
  const mixed=record(start+1200,[failedPc(start+1200,'audio-only'), validPc(start+1250)],
    {hostStart:start+1150,hostEnd:start+1300,batch:start+1280});
  const result=deriveSelectedIcePath(trace(first,mixed,last),{...opts,pcId:'video'});
  assert.equal(result.evidence.sampleCount,3);
});

test('V31: a getStats failure strictly after the capture interval cannot poison earlier selected-path evidence', () => {
  const [first,last]=validTrace();
  const later=record(start+3500,[failedPc(start+3500)],{hostStart:start+3450,hostEnd:start+3550});
  assert.equal(deriveSelectedIcePath(trace(first,last,later),opts).evidence.sampleCount,2);
});

test('V31: browser getStats rejection is surfaced as bounded diagnostic status, not swallowed', async () => {
  const source=fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'page.js'),'utf8');
  class Peer {
    connectionState='connected'; iceConnectionState='connected'; addEventListener(){}
    async getStats(){throw new Error('sensitive credentials should not leave browser');}
  }
  const window={RTCPeerConnection:Peer};
  vm.runInNewContext(source,{window,Date,
    document:{querySelectorAll:()=>[]},
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[]})}}});
  new window.RTCPeerConnection();
  const sampled=await window.__mlSample();
  assert.equal(sampled.pcs[0].statsError,'getStats-rejected');
  assert.ok(!JSON.stringify(sampled).includes('sensitive credentials'));
  assert.ok(sampled.pcs[0].statsSampleStartMs<=sampled.pcs[0].statsSampleEndMs);
});

test('V31: legacy trace with failed peer and no trustworthy per-PC timestamps must fail closed', () => {
  const [first,last]=validTrace();
  const bad=failedPc(start+1500); delete bad.statsSampleStartMs; delete bad.statsSampleEndMs;
  const middle=record(start+1500,[bad],{hostStart:start+1400,hostEnd:start+1600});
  assert.throws(()=>deriveSelectedIcePath(trace(first,middle,last),opts),/getStats|failed|rejected|timestamp/i);
});
