import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deriveSelectedIcePath, deriveSelectedIcePathFromFile } from './selected-ice-path.mjs';

const t0 = 1794762000000;
const clientIp = '10.78.1.2';
const options = {clientIp, fromMs:t0, toMs:t0+3000};
const file = fileURLToPath(new URL('./wire-probation.mjs', import.meta.url));
const pc = (extra={}) => {
  const out = {id:'recv-1',ice:'connected',conn:'connected',dtlsState:'connected',
    selectedCandidatePairChanges:0, inbound:[{kind:'video',packetsReceived:5}],
    pair:{state:'succeeded', local:{type:'host',protocol:'udp',address:clientIp,port:50000},
      remote:{type:'host',protocol:'udp',address:'10.77.0.1',port:41000}}, ...extra};
  out.inbound = out.inbound.map(r => r.kind === 'video' ? {...r,transportId:'video-t'} : r);
  out.transports = [{id:'video-t', dtlsState:out.dtlsState, iceState:out.ice,
    selectedCandidatePairChanges:out.selectedCandidatePairChanges,
    selectedCandidatePairId:'video-pair',pair:out.pair}];
  return out;
};
const sample = (t, peer = pc()) => ({ev:'sample',client:'B',tNodeStart:t-10,tNode:t+20,
  s:{t,pcs:[{...peer,statsSampleStartMs:t-5,statsSampleEndMs:t}]}});
const trace = (rows) => rows.map(row => JSON.stringify(row)).join('\n')+'\n';
const good = () => trace([sample(t0+50),sample(t0+1050),sample(t0+2050),sample(t0+2950)]);
const extract = (rows, more={}) => deriveSelectedIcePath(trace(rows), {...options,...more});

test('extracts one stable, directly observed B-side candidate pair', () => {
  const r=deriveSelectedIcePath(good(), options);
  assert.deepEqual(r.selectedFlow,{remoteIp:'10.77.0.1',remotePort:41000,clientPort:50000});
  assert.equal(r.evidence.sampleCount,4);
  assert.match(r.evidence.source,/sampled/);
});
test('rejects a route that changes mid-window despite being connected', () => {
  const changed=pc(); changed.pair.remote.port=42000;
  assert.throws(()=>extract([sample(t0+50),sample(t0+1500, changed),sample(t0+2900)]),/route.*changed/);
});
test('rejects ICE restart even if candidate pair returns to identical endpoint', () => {
  assert.throws(()=>extract([sample(t0+50),sample(t0+1500,pc({selectedCandidatePairChanges:1})),sample(t0+2900)]),/counter changed/);
});
test('rejects PeerConnection replacement under the same address and ports', () => {
  assert.throws(()=>extract([sample(t0+50),sample(t0+1500,pc({id:'recv-2'})),sample(t0+2900)]),/identity.*changed/);
});
test('rejects sparse trace with an excessive gap or missing boundary', () => {
  assert.throws(()=>extract([sample(t0),sample(t0+7000)],{toMs:t0+7000,maxSampleGapMs:3000}),/gap too large/);
  assert.throws(()=>extract([sample(t0+2500),sample(t0+2900)],{maxSampleGapMs:1000}),/boundary/);
});
test('rejects sample errors and missing per-sample video receiver evidence', () => {
  assert.throws(()=>extract([sample(t0+100),{ev:'sample-error',client:'B',tNode:t0+1000},sample(t0+2900)]),/sample failed/);
  assert.throws(()=>extract([sample(t0+100),sample(t0+1200,pc({inbound:[]})),sample(t0+2900)]),/stats missing/);
});
test('rejects overlapping video receiver peer connections without explicit ID', () => {
  const peers=[pc(),pc({id:'recv-2'})];
  const timedPeers = t => peers.map(p=>({...p,statsSampleStartMs:t-5,statsSampleEndMs:t}));
  assert.throws(()=>extract([{ev:'sample',client:'B',tNodeStart:t0+90,tNode:t0+120,s:{t:t0+100,pcs:timedPeers(t0+100)}},sample(t0+2900)]),/multiple.*connections/);
  const rows=[{ev:'sample',client:'B',tNodeStart:t0+90,tNode:t0+120,s:{t:t0+100,pcs:timedPeers(t0+100)}},{ev:'sample',client:'B',tNodeStart:t0+2890,tNode:t0+2920,s:{t:t0+2900,pcs:timedPeers(t0+2900)}}];
  assert.equal(extract(rows,{pcId:'recv-2'}).evidence.pcId,'recv-2');
});
test('rejects disconnected, UDP-less, or relayed local pair rather than guessing NAT', () => {
  assert.throws(()=>extract([sample(t0+100,pc({ice:'checking'})),sample(t0+2900)]),/ICE not connected/);
  const relay=pc();relay.pair.local.type='relay';
  assert.throws(()=>extract([sample(t0+100,relay),sample(t0+2900)]),/direct B-side/);
  const tcp=pc();tcp.pair.remote.protocol='tcp';
  assert.throws(()=>extract([sample(t0+100,tcp),sample(t0+2900)]),/direct B-side/);
});
test('rejects missing pair-change evidence because ICE restarts could be hidden', () => {
  assert.throws(()=>extract([sample(t0+100,pc({selectedCandidatePairChanges:undefined})),sample(t0+2900)]),/unavailable/);
});
test('rejects malformed JSONL, mismatched client IP, or an empty trace', () => {
  assert.throws(()=>deriveSelectedIcePath('not JSON',options),/JSONL/);
  assert.throws(()=>deriveSelectedIcePath(good(),{...options,clientIp:'10.78.0.2'}),/direct B-side/);
  assert.throws(()=>deriveSelectedIcePath('',options),/missing/);
});
test('rejects a trace containing only one sampled pair', () => {
  assert.throws(()=>extract([sample(t0+100)]),/at least two/);
});
test('ignores unrelated A-side records and samples outside the capture window', () => {
  const r=extract([{...sample(t0+300),client:'A'},sample(t0+100),sample(t0+2900),sample(t0+4000)]);
  assert.equal(r.evidence.sampleCount,2);
});
test('parses a trace file and refuses a nonexistent path', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-ice-trace-'));
  try {
    const filename=path.join(dir,'trace.jsonl'); fs.writeFileSync(filename,good());
    assert.equal(deriveSelectedIcePathFromFile(filename,options).selectedFlow.clientPort,50000);
    assert.throws(()=>deriveSelectedIcePathFromFile(path.join(dir,'missing'),options),/ENOENT/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('CLI rejects missing trace file rather than using an unverified wire path', () => {
  const args=['--trace-file','/definitely/not/a/trace'];
  const r=spawnSync(process.execPath,[file,'/dev/null',clientIp,String(t0),String(t0+3000),...args],{encoding:'utf8'});
  assert.equal(r.status,2);assert.match(r.stderr,/BLOCKED/);
});
test('CLI refuses manual path flags combined with browser proof mode', () => {
  const args=['--trace-file','trace.jsonl','--remote-ip','10.77.0.1','--remote-port','41000','--client-port','50000'];
  const r=spawnSync(process.execPath,[file,'/dev/null',clientIp,String(t0),String(t0+3000),...args],{encoding:'utf8'});
  assert.equal(r.status,2);assert.match(r.stderr,/OR manual ICE path/);
});
test('CLI refuses a peer-id selector unless trace provenance is supplied', () => {
  const r=spawnSync(process.execPath,[file,'/dev/null',clientIp,String(t0),String(t0+3000),'--trace-pc-id','recv-1'],{encoding:'utf8'});
  assert.equal(r.status,2);assert.match(r.stderr,/requires --trace-file/);
});
function pcapForProbeAndFeedback() {
  const eth=Buffer.alloc(14);eth.writeUInt16BE(0x0800,12);
  const netIp=(text)=>Buffer.from(text.split('.').map(Number));
  const packet=(src,dst,srcPort,dstPort,payload)=>{
    const ip=Buffer.alloc(20);ip[0]=0x45;ip[9]=17;ip.writeUInt16BE(28+payload.length,2);
    netIp(src).copy(ip,12);netIp(dst).copy(ip,16);
    const udp=Buffer.alloc(8);udp.writeUInt16BE(srcPort,0);udp.writeUInt16BE(dstPort,2);udp.writeUInt16BE(payload.length+8,4);
    return Buffer.concat([eth,ip,udp,payload]);
  };
  const rtp=Buffer.alloc(12);rtp[0]=0x80;rtp[1]=96;rtp.writeUInt32BE(1234,8);
  const twcc=Buffer.alloc(20);twcc[0]=0x8f;twcc[1]=205;twcc.writeUInt16BE(4,2);
  const capture=Buffer.alloc(24);capture.writeUInt32LE(0xa1b2c3d4,0);
  capture.writeUInt16LE(2,4);capture.writeUInt16LE(4,6);capture.writeUInt32LE(1,20);
  const rows=[
    [t0+1000,packet('10.77.0.1',clientIp,41000,50000,rtp)],
    [t0+1500,packet(clientIp,'10.77.0.1',50000,41000,twcc)],
  ];
  return Buffer.concat([capture,...rows.flatMap(([t,buf])=>{
    const header=Buffer.alloc(16);header.writeUInt32LE(Math.floor(t/1000),0);
    header.writeUInt32LE((t%1000)*1000,4);header.writeUInt32LE(buf.length,8);header.writeUInt32LE(buf.length,12);
    return [header,buf];
  })]);
}
const inFiles = callback => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-ice-pcap-'));
  const pcap=path.join(dir,'B.pcap'), jsonl=path.join(dir,'trace.jsonl');
  try {fs.writeFileSync(pcap,pcapForProbeAndFeedback());fs.writeFileSync(jsonl,good());return callback({pcap,jsonl});}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
};
test('CLI binds PCAP to real B browser stats, not caller-supplied path assumptions',()=>inFiles(({pcap,jsonl})=>{
  const r=spawnSync(process.execPath,[file,pcap,clientIp,String(t0),String(t0+3000),'--trace-file',jsonl],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(r.stdout);
  assert.equal(result.observation,'PROBATION_AND_TWCC_ON_WIRE');
  assert.equal(result.counters.twccSameFlowAfterProbe,1);
  assert.equal(result.browserSelectedPathEvidence.sampleCount,4);
  assert.equal(result.selectedPath.remoteIp,'10.77.0.1');
}));
test('CLI blocks changing route even if the same unrelated UDP packets appear in PCAP',()=>inFiles(({pcap,jsonl})=>{
  const rows=[sample(t0+50),sample(t0+1050),sample(t0+2050),sample(t0+2950)];
  rows[2].s.pcs[0].pair.remote.port=42000;
  fs.writeFileSync(jsonl,trace(rows));
  const r=spawnSync(process.execPath,[file,pcap,clientIp,String(t0),String(t0+3000),'--trace-file',jsonl],{encoding:'utf8'});
  assert.equal(r.status,2);assert.match(r.stderr,/route.*changed/);
  assert.equal(r.stdout,'');
}));
