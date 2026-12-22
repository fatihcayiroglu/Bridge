import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSelectedIcePath } from './selected-ice-path.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const t0 = 1794762000000;
const addr = '10.78.1.2';
const opts = { clientIp: addr, fromMs: t0, toMs: t0 + 3000 };
const pair = (port) => ({state:'succeeded', local:{type:'host',protocol:'udp',address:addr,port:50000},
  remote:{type:'host',protocol:'udp',address:'10.77.0.1',port}});
const transport = (id, port, extra={}) => ({id, dtlsState:'connected', iceState:'connected',
  selectedCandidatePairChanges:0, selectedCandidatePairId:`pair-${id}`, pair:pair(port), ...extra});
const pc = (overrides={}) => ({id:7, conn:'connected', ice:'connected', dtlsState:'connected',
  pair:pair(42000), selectedCandidatePairChanges:0, // legacy aggregate may point to audio
  inbound:[{kind:'video',transportId:'video-t'}],
  transports:[transport('video-t',41000),transport('audio-t',42000)], ...overrides});
const trace = (p1, p2=p1) => [
  {ev:'sample',client:'B',tNodeStart:t0+190,tNode:t0+220,s:{t:t0+200,pcs:[{...p1,statsSampleStartMs:t0+195,statsSampleEndMs:t0+200}]}},
  {ev:'sample',client:'B',tNodeStart:t0+2790,tNode:t0+2820,s:{t:t0+2800,pcs:[{...p2,statsSampleStartMs:t0+2795,statsSampleEndMs:t0+2800}]}},
].map(v=>JSON.stringify(v)).join('\n');

test('video transportId must select the video ICE pair, never a later audio pair',()=>{
  const r=deriveSelectedIcePath(trace(pc()),opts);
  assert.equal(r.selectedFlow.remotePort,41000);
  assert.equal(r.evidence.transportId,'video-t');
  assert.equal(r.evidence.selectedCandidatePairId,'pair-video-t');
});
test('rejects inbound video with a transportId absent from reported transports',()=>{
  assert.throws(()=>deriveSelectedIcePath(trace(pc({inbound:[{kind:'video',transportId:'gone'}]})),opts),/video.*transport/i);
});
test('rejects ambiguous video receiver transport instead of using the last one',()=>{
  assert.throws(()=>deriveSelectedIcePath(trace(pc({inbound:[
    {kind:'video',transportId:'video-t'}, {kind:'video',transportId:'audio-t'}]})),opts),/multiple.*video.*transport/i);
});
test('rejects missing transport identifiers when more than one transport is present',()=>{
  assert.throws(()=>deriveSelectedIcePath(trace(pc({inbound:[{kind:'video'}]})),opts),/transportId/i);
});
test('rejects selected video transport replaced under the same endpoint during capture',()=>{
  const before=pc(), after=pc();
  after.inbound=[{kind:'video',transportId:'video-new'}];
  after.transports[0].id='video-new';
  after.transports[0].selectedCandidatePairId='pair-video-new';
  assert.throws(()=>deriveSelectedIcePath(trace(before,after),opts),/transport.*changed/i);
});
test('rejects selected candidate pair replacement even if its endpoint is unchanged',()=>{
  const before=pc(), after=pc();
  after.transports[0].selectedCandidatePairId='pair-switched';
  assert.throws(()=>deriveSelectedIcePath(trace(before,after),opts),/pair.*changed/i);
});
test('rejects selected video transport DTLS failure hidden by connected audio transport',()=>{
  const failed=pc(); failed.transports[0].dtlsState='failed';
  assert.throws(()=>deriveSelectedIcePath(trace(failed),opts),/video.*transport.*connected/i);
});

test('actual injected browser sampler preserves transport ID and candidate pair per video receiver', async()=>{
  const source=fs.readFileSync(path.join(dir,'page.js'),'utf8');
  class Peer {
    connectionState='connected';iceConnectionState='connected';
    addEventListener(){}
    getStats(){
      const report=new Map();
      report.set('vpair',{id:'vpair',type:'candidate-pair',state:'succeeded',localCandidateId:'vl',remoteCandidateId:'vr'});
      report.set('apair',{id:'apair',type:'candidate-pair',state:'succeeded',localCandidateId:'al',remoteCandidateId:'ar'});
      report.set('vl',{id:'vl',type:'local-candidate',candidateType:'host',protocol:'udp',address:addr,port:50000});
      report.set('vr',{id:'vr',type:'remote-candidate',candidateType:'host',protocol:'udp',address:'10.77.0.1',port:41000});
      report.set('al',{id:'al',type:'local-candidate',candidateType:'host',protocol:'udp',address:addr,port:50001});
      report.set('ar',{id:'ar',type:'remote-candidate',candidateType:'host',protocol:'udp',address:'10.77.0.1',port:42000});
      report.set('v',{id:'v',type:'transport',dtlsState:'connected',iceState:'connected',selectedCandidatePairId:'vpair',selectedCandidatePairChanges:0});
      report.set('a',{id:'a',type:'transport',dtlsState:'connected',iceState:'connected',selectedCandidatePairId:'apair',selectedCandidatePairChanges:0});
      report.set('video',{id:'video',type:'inbound-rtp',kind:'video',transportId:'v',packetsReceived:4});
      return report;
    }
  }
  const window={RTCPeerConnection:Peer};
  const navigator={mediaDevices:{getUserMedia:async()=>({getTracks:()=>[]})}};
  vm.runInNewContext(source,{window,navigator,document:{querySelectorAll:()=>[]},Date});
  new window.RTCPeerConnection();
  const sample=await window.__mlSample();
  const video=sample.pcs[0];
  assert.equal(video.inbound[0].transportId,'v');
  assert.equal(video.transports.length,2);
  assert.equal(video.transports.find(t=>t.id==='v').pair.remote.port,41000);
  assert.equal(video.transports.find(t=>t.id==='a').pair.remote.port,42000);
});

test('legacy browser traces without transport binding fail closed rather than guessing a route',()=>{
  const legacy = pc(); delete legacy.transports;
  assert.throws(()=>deriveSelectedIcePath(trace(legacy),opts),/transport binding absent/);
});
test('duplicate IDs or mismatched video-to-transport bindings fail closed',()=>{
  const duplicate = pc(); duplicate.transports.push({...duplicate.transports[0]});
  assert.throws(()=>deriveSelectedIcePath(trace(duplicate),opts),/exactly one ICE transport/);
  const wrong=pc();wrong.inbound[0].transportId='audio-t';wrong.transports[1].dtlsState='failed';
  assert.throws(()=>deriveSelectedIcePath(trace(wrong),opts),/video transport.*connected/);
});
test('nonvideo transport can fail independently without invalidating selected video path',()=>{
  const good=pc(); good.transports[1].dtlsState='failed';
  const r=deriveSelectedIcePath(trace(good),opts);
  assert.equal(r.selectedFlow.remotePort,41000);
});
