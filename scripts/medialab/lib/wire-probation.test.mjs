import test from 'node:test';
import assert from 'node:assert/strict';
import { readWirePcap } from './wire-probation.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const B = '10.78.1.2';
const A = '10.77.0.1';
const start = 1794762000000;
const ip = (s) => Buffer.from(s.split('.').map(Number));
const rtpProb = (ssrc = 1234) => {
  const b = Buffer.alloc(12); b[0] = 0x80; b[1] = 96; b.writeUInt32BE(ssrc, 8); return b;
};
const rtcpTwcc = () => {
  const b = Buffer.alloc(20); b[0] = 0x8f; b[1] = 205; b.writeUInt16BE(4, 2); return b;
};
const otherUdp = Buffer.from([1, 2, 3, 4, 5]);
function packet(src, dst, payload, srcPort = src === B ? 50000 : 41000, dstPort = src === B ? 41000 : 50000) {
  const eth = Buffer.alloc(14); eth.writeUInt16BE(0x0800, 12);
  const h = Buffer.alloc(20); h[0] = 0x45; h[9] = 17; h.writeUInt16BE(20 + 8 + payload.length, 2);
  ip(src).copy(h, 12); ip(dst).copy(h, 16);
  const udp = Buffer.alloc(8); udp.writeUInt16BE(srcPort, 0); udp.writeUInt16BE(dstPort, 2); udp.writeUInt16BE(payload.length + 8, 4);
  return Buffer.concat([eth, h, udp, payload]);
}
function toSll2(eth) { const h = Buffer.alloc(20); h.writeUInt16BE(0x0800, 0); return Buffer.concat([h, eth.subarray(14)]); }
function makePcap(rows, { ns = false, sll2 = false, big = false, snaplen = null } = {}) {
  const header = Buffer.alloc(24);
  if (big) { header.writeUInt32BE(ns ? 0xa1b23c4d : 0xa1b2c3d4, 0); header.writeUInt16BE(2,4); header.writeUInt16BE(4,6); header.writeUInt32BE(sll2 ? 276 : 1,20); }
  else { header.writeUInt32LE(ns ? 0xa1b23c4d : 0xa1b2c3d4, 0); header.writeUInt16LE(2,4); header.writeUInt16LE(4,6); header.writeUInt32LE(sll2 ? 276 : 1,20); }
  if (snaplen) (big ? header.writeUInt32BE : header.writeUInt32LE).call(header, snaplen, 16);
  const chunks = [header];
  for (const [t, src, dst, payload, srcPort, dstPort] of rows) {
    const pkt = sll2 ? toSll2(packet(src, dst, payload, srcPort, dstPort)) : packet(src, dst, payload, srcPort, dstPort);
    const captured = snaplen ? pkt.subarray(0, snaplen) : pkt;
    const cap = Buffer.alloc(16), seconds = Math.floor(t / 1000), fraction = Math.floor((t - seconds*1000) * (ns ? 1e6 : 1000));
    if (big) { cap.writeUInt32BE(seconds,0); cap.writeUInt32BE(fraction,4); cap.writeUInt32BE(captured.length,8); cap.writeUInt32BE(pkt.length,12); }
    else { cap.writeUInt32LE(seconds,0); cap.writeUInt32LE(fraction,4); cap.writeUInt32LE(captured.length,8); cap.writeUInt32LE(pkt.length,12); }
    chunks.push(cap,captured);
  }
  return Buffer.concat(chunks);
}
const run = (rows, more={}) => readWirePcap(makePcap(rows, more), {clientIp:B, fromMs:start, toMs:start+10000});
const inbound = (payload, offset=1000) => [start+offset,A,B,payload];
const outbound = (payload, offset=1500) => [start+offset,B,A,payload];

test('recognizes probation RTP and TWCC RTCP without claiming acceptance', () => {
  const r = run([inbound(rtpProb()),outbound(rtcpTwcc())]);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_ON_WIRE');
  assert.equal(r.counters.probationToB,1); assert.equal(r.counters.twccFromB,1);
  assert.equal(r.timeline.length,2); assert.ok(r.analysis.includes('NOT'));
});
test('probation without feedback is a candidate observation, not proof of H2', () => {
  const r = run([inbound(rtpProb()),outbound(otherUdp)]);
  assert.equal(r.observation,'PROBATION_WITHOUT_TWCC_ON_WIRE');
  assert.ok(r.limitations.some(x => x.includes('TURN')));
});
test('outbound+inbound UDP but no probator is not an H1 confirmation', () => {
  const r = run([inbound(otherUdp),outbound(otherUdp)]);
  assert.equal(r.observation,'NO_PROBATION_OBSERVED');
  assert.ok(r.limitations.some(x=>x.includes('H1')));
});
test('feedback without observed probation stays ambiguous', () => {
  const r = run([inbound(otherUdp),outbound(rtcpTwcc())]);
  assert.equal(r.observation,'TWCC_WITHOUT_PROBATION_ON_WIRE');
});
test('no packets from the B direction marks incomplete capture', () => {
  assert.equal(run([inbound(rtpProb())]).observation,'INSUFFICIENT_CAPTURE');
});
test('unrelated SSRC does not satisfy probator evidence', () => {
  assert.equal(run([inbound(rtpProb(4567)),outbound(otherUdp)]).counters.probationToB,0);
});
test('rejects packets outside the explicit timestamp window', () => {
  assert.equal(run([[start-12000,A,B,rtpProb()],outbound(otherUdp)]).counters.probationToB,0);
});
test('accepts Linux cooked v2 headers from tcpdump -i any', () => {
  assert.equal(run([inbound(rtpProb()),outbound(rtcpTwcc())],{sll2:true}).observation,'PROBATION_AND_TWCC_ON_WIRE');
});
test('accepts big endian and nanosecond timestamps', () => {
  assert.equal(run([inbound(rtpProb()),outbound(rtcpTwcc())],{ns:true,big:true}).observation,'PROBATION_AND_TWCC_ON_WIRE');
});
test('rejects unspecified client and timestamp window', () => {
  assert.throws(()=>readWirePcap(makePcap([]),{fromMs:start,toMs:start+1000}), /client IP/);
  assert.throws(()=>readWirePcap(makePcap([]),{clientIp:B,fromMs:start,toMs:start}), /window/);
});
test('rejects unsupported PCAP and truncated records', () => {
  assert.throws(()=>readWirePcap(Buffer.alloc(25),{clientIp:B,fromMs:start,toMs:start+1000}), /magic/);
  const broken = makePcap([inbound(rtpProb())]).subarray(0,-1);
  assert.throws(()=>readWirePcap(broken,{clientIp:B,fromMs:start,toMs:start+1000}), /truncated/);
});
test('malformed RTCP transport feedback is not counted', () => {
  const twcc = rtcpTwcc(); twcc.writeUInt16BE(200,2);
  assert.equal(run([inbound(rtpProb()),outbound(twcc)]).counters.twccFromB,0);
});
test('mismatched IP addresses cannot impersonate B traffic', () => {
  assert.equal(run([[start+1000,'10.78.0.2',A,rtcpTwcc()],inbound(otherUdp)]).counters.twccFromB,0);
});

// V23 regression: original capture uses -s 96; a long RTCP feedback datagram
// is intentionally cut short, but its *header* can still identify a candidate.
test('snaplen-96 RTCP feedback counts header-only candidate, not an absent TWCC', () => {
  const longTwcc = Buffer.alloc(100);
  longTwcc[0] = 0x8f; longTwcc[1] = 205;
  longTwcc.writeUInt16BE(longTwcc.length / 4 - 1, 2);
  const r = run([inbound(rtpProb()), outbound(longTwcc)], {snaplen:96, sll2:true});
  assert.equal(r.observation, 'PROBATION_AND_TWCC_ON_WIRE');
  assert.equal(r.counters.twccFromB,1);
  assert.equal(r.counters.twccHeaderOnlyFromB,1);
  assert.ok(r.timeline.some(x => x.kind === 'twcc-candidate' && x.headerOnly === true));
  assert.ok(r.limitations.some(x=>x.includes('header-only')));
});
test('short snaplen not containing complete RTCP feedback header is not a candidate', () => {
  const r = run([inbound(rtpProb()),outbound(rtcpTwcc())], {snaplen:56, sll2:true});
  assert.equal(r.counters.twccFromB,0);
});
test('truncated TCP-looking and oversized false RTCP headers are not TWCC candidates', () => {
  const bad = rtcpTwcc(); bad.writeUInt16BE(99, 2); // claims more bytes than UDP actually contains
  const r = run([inbound(rtpProb()),outbound(bad)],{snaplen:96,sll2:true});
  assert.equal(r.counters.twccFromB,0);
});
test('IPv4 fragments are not treated as complete UDP/RTP observations', () => {
  const b = makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]);
  const firstIpHeader = 24 + 16 + 14;
  b.writeUInt16BE(0x2000,firstIpHeader + 6); // more fragments flag
  const r = readWirePcap(b,{clientIp:B,fromMs:start,toMs:start+10000});
  assert.equal(r.counters.probationToB,0);
});
test('UDP declared length exceeding IPv4 datagram is not counted', () => {
  const b = makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]);
  const ipOff=24+16+14;
  b.writeUInt16BE(28,ipOff+2); // IPv4 contains only 8 bytes UDP, no payload
  const r=readWirePcap(b,{clientIp:B,fromMs:start,toMs:start+10000});
  assert.equal(r.counters.probationToB,0);
});

test('malformed fully captured record cannot claim header-only TWCC evidence', () => {
  const b = makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]);
  const second = 24 + 16 + packet(A,B,rtpProb()).length + 16;
  // Only the IPv4/UDP lengths claim a longer datagram: the PCAP itself did not truncate it.
  b.writeUInt16BE(20+8+100, second + 14 + 2);
  b.writeUInt16BE(8+100, second + 14 + 20 + 4);
  b.writeUInt16BE(24, second + 14 + 20 + 8 + 2);
  const r = readWirePcap(b,{clientIp:B,fromMs:start,toMs:start+10000});
  assert.equal(r.counters.twccFromB,0);
});
test('rejects impossible microsecond timestamp fractions in PCAP records', () => {
  const b = makePcap([inbound(rtpProb())]);
  b.writeUInt32LE(1_000_001, 24 + 4);
  assert.throws(() => readWirePcap(b,{clientIp:B,fromMs:start,toMs:start+10000}),/timestamp fraction/);
});

test('compound RTCP with complete RR then truncated TWCC still identifies candidate', () => {
  const rr = Buffer.alloc(12); rr[0] = 0x80; rr[1] = 201; rr.writeUInt16BE(2, 2);
  const twcc = Buffer.alloc(88); twcc[0] = 0x8f; twcc[1] = 205; twcc.writeUInt16BE(21,2);
  const r = run([inbound(rtpProb()), outbound(Buffer.concat([rr, twcc]))],{snaplen:96,sll2:true});
  assert.equal(r.counters.twccFromB,1);
  assert.equal(r.counters.twccHeaderOnlyFromB,1);
});

// V24 evidence-integrity regressions. A complete PCAP record cannot claim a
// longer on-wire IPv4 datagram, and RTCP must never masquerade as RTP probing.
test('fully captured short frame cannot claim a longer IP/UDP probation packet', () => {
  const b = makePcap([inbound(rtpProb()), outbound(otherUdp)]);
  const ipOffset = 24 + 16 + 14;
  b.writeUInt16BE(80, ipOffset + 2); // real record only stores 40-byte IPv4 datagram
  b.writeUInt16BE(60, ipOffset + 20 + 4);
  const r = readWirePcap(b, {clientIp:B,fromMs:start,toMs:start+10000});
  assert.equal(r.counters.probationToB,0);
});
test('valid Ethernet padding does not invalidate IP/UDP RTP identification', () => {
  const b = makePcap([inbound(rtpProb()), outbound(otherUdp)]);
  const pktStart = 24 + 16;
  // Ethernet can have trailing pad beyond the IPv4 total length.
  const padded = Buffer.concat([b.subarray(0,pktStart+54),Buffer.alloc(12),b.subarray(pktStart+54)]);
  padded.writeUInt32LE(66,24+8); padded.writeUInt32LE(66,24+12);
  const r = readWirePcap(padded, {clientIp:B,fromMs:start,toMs:start+10000});
  assert.equal(r.counters.probationToB,1);
});
test('RTCP receiver report mentioning SSRC 1234 is not inbound probation RTP', () => {
  const rr = Buffer.alloc(16); rr[0]=0x80; rr[1]=201; rr.writeUInt16BE(3,2);
  rr.writeUInt32BE(4321,4); rr.writeUInt32BE(1234,8);
  assert.equal(run([inbound(rr),outbound(otherUdp)]).counters.probationToB,0);
});
test('incomplete RTP CSRC header cannot prove a probation SSRC', () => {
  const forged = rtpProb(); forged[0]=0x8f; // CC=15 requires 60 additional bytes
  assert.equal(run([inbound(forged),outbound(otherUdp)]).counters.probationToB,0);
});

// V25 regression: independently valid RTP and TWCC observations must not be
// described as a paired flow unless the exact reversed UDP 5-tuple and event
// ordering are consistent. Candidate != browser/SFU confirmed feedback.
test('V25: paired probation and reverse-tuple TWCC is a correlated candidate', () => {
  const r = run([inbound(rtpProb()), outbound(rtcpTwcc())]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 1);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_ON_WIRE');
  assert.equal(r.flowCorrelation, 'REVERSE_FIVE_TUPLE_CANDIDATE_ONLY');
});
test('V25: TWCC to an unrelated remote IP is not correlated to probation', () => {
  const r = run([inbound(rtpProb()), [start+1600, B, '10.77.0.8', rtcpTwcc()]]);
  assert.equal(r.counters.probationToB, 1);
  assert.equal(r.counters.twccFromB, 1);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_UNCORRELATED');
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
});
test('V25: a different B UDP port is not the reverse flow', () => {
  const r = run([inbound(rtpProb()), [start+1600,B,A,rtcpTwcc(),51000,41000]]);
  assert.equal(r.counters.twccFromB, 1);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_UNCORRELATED');
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
});
test('V25: a different remote UDP port is not the reverse flow', () => {
  const r = run([inbound(rtpProb()), [start+1600,B,A,rtcpTwcc(),50000,44000]]);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_UNCORRELATED');
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
});
test('V25: earlier TWCC on same tuple cannot be subsequent probation feedback', () => {
  const r = run([outbound(rtcpTwcc(),500), inbound(rtpProb(),1000)]);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_UNCORRELATED');
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
});
test('V25: timestamps govern pairing even when PCAP record ordering differs', () => {
  const r = run([outbound(rtcpTwcc(),1700), inbound(rtpProb(),1000)]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 1);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_ON_WIRE');
});
test('V25: only feedback on the matching tuple contributes to paired count', () => {
  const r = run([inbound(rtpProb()), [start+1300,B,A,rtcpTwcc(),50999,41000], outbound(rtcpTwcc(),1500),
    [start+1600,B,'10.77.0.8',rtcpTwcc()]]);
  assert.equal(r.counters.twccFromB, 3);
  assert.equal(r.counters.twccSameFlowAfterProbe, 1);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_ON_WIRE');
});
test('V25: a reverse-flow TWCC without a probator does not create a pair', () => {
  const r = run([inbound(otherUdp), outbound(rtcpTwcc())]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
  assert.equal(r.observation, 'TWCC_WITHOUT_PROBATION_ON_WIRE');
});

test('V25: uncorrelated observations force diagnostic CLI to exit nonzero', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-v25-flow-'));
  try {
    const file = path.join(dir, 'different-flow.pcap');
    fs.writeFileSync(file, makePcap([inbound(rtpProb()), [start+1500,B,A,rtcpTwcc(),50999,41000]]));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./wire-probation.mjs', import.meta.url)),
      file, B, String(start), String(start+10000)], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /PROBATION_AND_TWCC_UNCORRELATED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// V26: a reused ICE 5-tuple or an unrelated selected path must not create a
// long-distance or off-path TWCC/probation association.
test('V26: stale TWCC 7 seconds after the only probe is not a candidate pair', () => {
  const r = run([inbound(rtpProb(), 1000), outbound(rtcpTwcc(), 8000)]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 0);
  assert.equal(r.observation, 'PROBATION_AND_TWCC_UNCORRELATED');
});
test('V26: a recent probe can pair even when the same tuple has an older probe', () => {
  const r = run([inbound(rtpProb(), 1000), outbound(rtcpTwcc(), 7500), inbound(rtpProb(), 7000)]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 1);
  assert.equal(r.timeline.find(x => x.kind === 'twcc-candidate').lagFromProbeMs, 500);
});
test('V26: the pairing lag is based on timestamps, not PCAP record ordering', () => {
  const r = run([outbound(rtcpTwcc(), 2000), inbound(rtpProb(), 1500)]);
  assert.equal(r.counters.twccSameFlowAfterProbe, 1);
  assert.equal(r.timeline.find(x => x.kind === 'twcc-candidate').lagFromProbeMs, 500);
});
test('V26: custom 100ms pairing window rejects 500ms lag', () => {
  const r = readWirePcap(makePcap([inbound(rtpProb(),1000),outbound(rtcpTwcc(),1500)]),
    {clientIp:B,fromMs:start,toMs:start+10000,feedbackWindowMs:100});
  assert.equal(r.counters.twccSameFlowAfterProbe,0);
  assert.equal(r.feedbackWindowMs,100);
});
test('V26: inclusive boundary remains eligible for a candidate pairing', () => {
  const r = readWirePcap(makePcap([inbound(rtpProb(),1000),outbound(rtcpTwcc(),3000)]),
    {clientIp:B,fromMs:start,toMs:start+10000,feedbackWindowMs:2000});
  assert.equal(r.counters.twccSameFlowAfterProbe,1);
});
test('V26: malformed pairing windows fail closed', () => {
  for (const value of [-1,0,1.5,Infinity,NaN,60001,'2000']) {
    assert.throws(()=>readWirePcap(makePcap([]),{clientIp:B,fromMs:start,toMs:start+10000,feedbackWindowMs:value}),/window/i);
  }
});
test('V26: unrelated-flow traffic cannot satisfy an explicitly selected ICE route', () => {
  const r = readWirePcap(makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]),
    {clientIp:B,fromMs:start,toMs:start+10000,selectedFlow:{remoteIp:'10.77.0.8',remotePort:41000,clientPort:50000}});
  assert.equal(r.counters.probationToB,1);
  assert.equal(r.counters.twccFromB,1);
  assert.equal(r.counters.selectedProbeToB,0);
  assert.equal(r.counters.twccSameFlowAfterProbe,0);
  assert.equal(r.observation,'SELECTED_PATH_NOT_OBSERVED');
});
test('V26: selected ICE path is matched exactly and other paths remain raw sightings', () => {
  const r = readWirePcap(makePcap([
    inbound(rtpProb()),outbound(rtcpTwcc()),
    [start+2000,'10.77.0.8',B,rtpProb(),41000,50000],
    [start+2400,B,'10.77.0.8',rtcpTwcc(),50000,41000],
  ]), {clientIp:B,fromMs:start,toMs:start+10000,
    selectedFlow:{remoteIp:'10.77.0.8',remotePort:41000,clientPort:50000}});
  assert.equal(r.counters.probationToB,2);
  assert.equal(r.counters.twccFromB,2);
  assert.equal(r.counters.selectedProbeToB,1);
  assert.equal(r.counters.selectedTwccFromB,1);
  assert.equal(r.counters.twccSameFlowAfterProbe,1);
  assert.equal(r.observation,'PROBATION_AND_TWCC_ON_WIRE');
});
test('V26: incorrect selected client port cannot be mistaken for a matching path', () => {
  const r = readWirePcap(makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]),
    {clientIp:B,fromMs:start,toMs:start+10000,selectedFlow:{remoteIp:A,remotePort:41000,clientPort:50001}});
  assert.equal(r.counters.twccSameFlowAfterProbe,0);
  assert.equal(r.observation,'SELECTED_PATH_NOT_OBSERVED');
});
test('V26: incomplete, malformed and self-referential selected ICE paths are blocked', () => {
  for (const selectedFlow of [{remoteIp:A,remotePort:41000},{remoteIp:'10.77.0.999',remotePort:41000,clientPort:50000},
    {remoteIp:B,remotePort:41000,clientPort:50000},{remoteIp:A,remotePort:0,clientPort:50000},
    {remoteIp:A,remotePort:41000,clientPort:'50000'}]) {
    assert.throws(()=>readWirePcap(makePcap([]),{clientIp:B,fromMs:start,toMs:start+10000,selectedFlow}),/selected/i);
  }
});
test('V26: CLI selected path flags reject off-path traffic with exit code 2', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-v26-selected-'));
  try {
    const pcap=path.join(dir,'capture.pcap');fs.writeFileSync(pcap,makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]));
    const cli=fileURLToPath(new URL('./wire-probation.mjs',import.meta.url));
    const args=[pcap,B,String(start),String(start+10000),'--remote-ip','10.77.0.8','--remote-port','41000','--client-port','50000'];
    const result=spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    assert.equal(result.status,2,result.stderr);
    assert.match(result.stdout,/SELECTED_PATH_NOT_OBSERVED/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('V26: CLI explicit selected path can report a candidate, without claiming acceptance', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-v26-selected-'));
  try {
    const pcap=path.join(dir,'capture.pcap');fs.writeFileSync(pcap,makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]));
    const cli=fileURLToPath(new URL('./wire-probation.mjs',import.meta.url));
    const args=[pcap,B,String(start),String(start+10000),'--remote-ip',A,'--remote-port','41000','--client-port','50000','--feedback-window-ms','2000'];
    const result=spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/REVERSE_FIVE_TUPLE_CANDIDATE_ONLY/);
    assert.match(result.stdout,/NOT an SFU\/browser acceptance result/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('V26: unknown or partial CLI flags fail closed', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-v26-flags-'));
  try {
    const pcap=path.join(dir,'capture.pcap');fs.writeFileSync(pcap,makePcap([inbound(rtpProb()),outbound(rtcpTwcc())]));
    const cli=fileURLToPath(new URL('./wire-probation.mjs',import.meta.url));
    for (const flags of [['--unknown','1'],['--remote-ip',A],['--feedback-window-ms','NaN']]) {
      const result=spawnSync(process.execPath,[cli,pcap,B,String(start),String(start+10000),...flags],{encoding:'utf8'});
      assert.equal(result.status,2,JSON.stringify({flags,stdout:result.stdout,stderr:result.stderr}));
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
