// MEDIA-11 passive packet evidence analyzer. No network permissions or worker needed.
// It analyzes *headers only* in a classic tcpdump PCAP, never RTP payloads.
// A packet on the wire is NOT proof of browser decode or SFU feedback processing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSelectedIcePathFromFile } from './selected-ice-path.mjs';

const MAX_PCAP_BYTES = 512 * 1024 * 1024;
const MAX_CAPTURED_PACKET = 262_144;
const SSRC_PROBATOR = 1234;
const DEFAULT_FEEDBACK_WINDOW_MS = 2000;
const v4 = (buf, p) => `${buf[p]}.${buf[p + 1]}.${buf[p + 2]}.${buf[p + 3]}`;

function validIpv4(s) {
  return typeof s === 'string' && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s)
    && s.split('.').every(n => Number(n) <= 255);
}
const validPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;

function validateSelectedFlow(selectedFlow, clientIp) {
  if (selectedFlow === undefined) return null;
  if (!selectedFlow || typeof selectedFlow !== 'object' || Array.isArray(selectedFlow)
      || !validIpv4(selectedFlow.remoteIp) || selectedFlow.remoteIp === clientIp
      || !validPort(selectedFlow.remotePort) || !validPort(selectedFlow.clientPort)) {
    throw new Error('invalid selected ICE path: remoteIp, remotePort and clientPort are required');
  }
  return { remoteIp: selectedFlow.remoteIp, remotePort: selectedFlow.remotePort, clientPort: selectedFlow.clientPort };
}

function ipUdp(packet, linkType, originalLen) {
  let pos;
  if (linkType === 1) { // ethernet, supports one or two VLAN tags
    if (packet.length < 14) return null;
    let proto = packet.readUInt16BE(12);
    pos = 14;
    for (let i = 0; i < 2 && (proto === 0x8100 || proto === 0x88a8); i++) {
      if (packet.length < pos + 4) return null;
      proto = packet.readUInt16BE(pos + 2);
      pos += 4;
    }
    if (proto !== 0x0800) return null;
  } else if (linkType === 101) { pos = 0; } // raw IP
  else if (linkType === 113) { // Linux cooked v1
    if (packet.length < 16 || packet.readUInt16BE(14) !== 0x0800) return null;
    pos = 16;
  } else if (linkType === 276) { // Linux cooked v2 (tcpdump -i any)
    if (packet.length < 20 || packet.readUInt16BE(0) !== 0x0800) return null;
    pos = 20;
  } else throw new Error(`unsupported PCAP link type ${linkType}`);
  if (packet.length < pos + 28 || packet[pos] >>> 4 !== 4) return null;
  const ihl = (packet[pos] & 15) * 4;
  if (ihl < 20 || packet.length < pos + ihl + 8) return null;
  if (packet[pos + 9] !== 17) return null;
  // Fragmented IPv4 datagrams require reassembly before any UDP/RTP classification.
  // The first fragment can carry a full RTP-looking header but not the full datagram.
  const frag = packet.readUInt16BE(pos + 6);
  if ((frag & 0x3fff) !== 0) return null;
  const ipLen = packet.readUInt16BE(pos + 2);
  if (ipLen < ihl + 8) return null;
  // PCAP originalLen is the *entire* on-wire link-frame length. A frame
  // cannot declare more IPv4 bytes than were on the wire. A short snaplen
  // may omit the tail, but does not change originalLen.
  if (pos + ipLen > originalLen) return null;
  const src = v4(packet, pos + 12), dst = v4(packet, pos + 16);
  const udp = pos + ihl;
  const udpLen = packet.readUInt16BE(udp + 4);
  if (udpLen < 8 || udpLen > ipLen - ihl) return null;
  const payloadStart = udp + 8;
  const declaredPayloadLen = udpLen - 8;
  const capturedPayloadLen = Math.min(declaredPayloadLen, Math.max(0, packet.length - payloadStart));
  return { src, dst, srcPort: packet.readUInt16BE(udp), dstPort: packet.readUInt16BE(udp + 2),
    declaredPayloadLen, truncated: capturedPayloadLen < declaredPayloadLen,
    payload: packet.subarray(payloadStart, payloadStart + capturedPayloadLen) };
}

function isProbatorRtp(payload) {
  if (payload.length < 12 || payload[0] >>> 6 !== 2) return false;
  // RTCP (192..223) may contain an SSRC at byte 8, but it is not RTP.
  // Probator uses an RTP payload type outside the RTCP-multiplex range.
  if (payload[1] >= 192 && payload[1] <= 223) return false;
  // Do not accept an SSRC before the complete RTP CSRC list is captured.
  if (payload.length < 12 + 4 * (payload[0] & 15)) return false;
  return payload.readUInt32BE(8) === SSRC_PROBATOR;
}

function twccCandidate(payload, declaredPayloadLen) {
  // RTCP PT=205/FMT=15 has an unencrypted common header. The capture uses
  // tcpdump -s96, so a valid long feedback report may be only partially stored.
  // Treat a visible *validated* header as a candidate, not confirmed feedback.
  let p = 0;
  while (p + 12 <= payload.length) {
    if (payload[p] >>> 6 !== 2) return null;
    const pt = payload[p + 1];
    const size = (payload.readUInt16BE(p + 2) + 1) * 4;
    if (size < 12 || size > declaredPayloadLen - p) return null;
    const wanted = pt === 205 && (payload[p] & 0x1f) === 15 && size >= 20;
    if (wanted) return { headerOnly: p + size > payload.length, declaredRtcpBytes: size };
    if (pt < 192 || pt > 223 || p + size > payload.length) return null;
    p += size;
  }
  return null;
}

export function readWirePcap(buf, { clientIp, fromMs, toMs, selectedFlow, feedbackWindowMs = DEFAULT_FEEDBACK_WINDOW_MS }) {
  if (!/^10\.(78|79)\.\d{1,3}\.2$/.test(clientIp ?? '')) throw new Error('explicit lab client IP required (e.g. 10.78.1.2)');
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) throw new Error('explicit valid capture window required');
  if (!Number.isInteger(feedbackWindowMs) || feedbackWindowMs < 1 || feedbackWindowMs > 60000) {
    throw new Error('invalid feedback correlation window (integer 1..60000 ms required)');
  }
  const selectedPath = validateSelectedFlow(selectedFlow, clientIp);
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.length > MAX_PCAP_BYTES) throw new Error('empty, truncated or oversized PCAP');
  const magic = buf.subarray(0, 4).toString('hex');
  const little = magic === 'd4c3b2a1' || magic === '4d3cb2a1';
  const nano = magic === '4d3cb2a1' || magic === 'a1b23c4d';
  if (!['d4c3b2a1', 'a1b2c3d4', '4d3cb2a1', 'a1b23c4d'].includes(magic)) throw new Error('unsupported PCAP magic (pcapng is not supported)');
  const u16 = (p) => little ? buf.readUInt16LE(p) : buf.readUInt16BE(p);
  const u32 = (p) => little ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
  if (u16(4) !== 2 || u16(6) !== 4) throw new Error('unsupported PCAP version');
  const linkType = u32(20) & 0xffff;
  if (![1, 101, 113, 276].includes(linkType)) throw new Error(`unsupported PCAP link type ${linkType}`);
  const counters = { recordsInWindow: 0, udpToB: 0, udpFromB: 0,
    probationToB: 0, twccFromB: 0, twccHeaderOnlyFromB: 0,
    selectedProbeToB: 0, selectedTwccFromB: 0,
    twccSameFlowAfterProbe: 0, truncatedUdpPackets: 0, bytesCapturedToB: 0 };
  const timeline = [];
  // A feedback-looking datagram from B is not necessarily a response to a
  // probation packet: B can simultaneously carry other UDP/ICE transports.
  // Retain ALL probe timestamps per exact directional 5-tuple. A 5-tuple may
  // be reused after an ICE restart: the *earliest* probe must not make any
  // feedback many seconds later appear to belong to the same probe episode.
  const probeFlows = new Map();
  const twccCandidates = [];
  const flowKey = (src, srcPort, dst, dstPort) => `${src}:${srcPort}>${dst}:${dstPort}`;
  const inboundSelected = udp => !selectedPath || (udp.src === selectedPath.remoteIp
    && udp.srcPort === selectedPath.remotePort && udp.dstPort === selectedPath.clientPort);
  const outboundSelected = udp => !selectedPath || (udp.dst === selectedPath.remoteIp
    && udp.dstPort === selectedPath.remotePort && udp.srcPort === selectedPath.clientPort);
  let off = 24, total = 0;
  while (off < buf.length) {
    if (buf.length - off < 16) throw new Error('truncated PCAP record header');
    const seconds = u32(off), fraction = u32(off + 4);
    const caplen = u32(off + 8), originalLen = u32(off + 12);
    if (fraction >= (nano ? 1_000_000_000 : 1_000_000)) throw new Error('invalid PCAP timestamp fraction');
    if (caplen > MAX_CAPTURED_PACKET || caplen > originalLen || caplen > buf.length - off - 16) throw new Error('invalid or truncated PCAP record');
    off += 16;
    const packet = buf.subarray(off, off + caplen);
    off += caplen;
    total++;
    const t = seconds * 1000 + fraction / (nano ? 1e6 : 1000);
    if (t < fromMs || t > toMs) continue;
    counters.recordsInWindow++;
    const udp = ipUdp(packet, linkType, originalLen);
    if (!udp) continue;
    if (udp.truncated && (udp.src === clientIp || udp.dst === clientIp)) counters.truncatedUdpPackets++;
    if (udp.dst === clientIp) {
      counters.udpToB++;
      counters.bytesCapturedToB += packet.length;
      if (isProbatorRtp(udp.payload)) {
        counters.probationToB++;
        const onSelectedPath = inboundSelected(udp);
        if (onSelectedPath) {
          counters.selectedProbeToB++;
          const key = flowKey(udp.src, udp.srcPort, udp.dst, udp.dstPort);
          if (!probeFlows.has(key)) probeFlows.set(key, []);
          probeFlows.get(key).push(t);
        }
        timeline.push({ t, direction: 'toB', kind: 'probation', src: udp.src, srcPort: udp.srcPort,
          dstPort: udp.dstPort, onSelectedPath });
      }
    }
    if (udp.src === clientIp) {
      counters.udpFromB++;
      const candidate = twccCandidate(udp.payload, udp.declaredPayloadLen);
      // A header-only candidate needs a genuinely truncated capture record.
      // Otherwise the claimed IP/UDP length exceeds the actual wire record.
      if (candidate && (!candidate.headerOnly || caplen < originalLen)) {
        counters.twccFromB++;
        if (candidate.headerOnly) counters.twccHeaderOnlyFromB++;
        const onSelectedPath = outboundSelected(udp);
        if (onSelectedPath) counters.selectedTwccFromB++;
        const entry = { t, direction: 'fromB', kind: 'twcc-candidate',
          headerOnly: candidate.headerOnly, declaredRtcpBytes: candidate.declaredRtcpBytes,
          dst: udp.dst, srcPort: udp.srcPort, dstPort: udp.dstPort,
          onSelectedPath, sameFlowAfterProbe: false, lagFromProbeMs: null };
        timeline.push(entry);
        if (onSelectedPath) {
          twccCandidates.push({ entry, reverseKey: flowKey(udp.dst, udp.dstPort, udp.src, udp.srcPort) });
        }
      }
    }
  }
  // Pair in a second pass, by timestamp not PCAP record order. For each TWCC
  // candidate choose the latest preceding probe, then bound its age. Even a
  // close match remains a diagnostic hypothesis, not proof of TWCC ACK or SFU
  // estimator processing.
  for (const probes of probeFlows.values()) probes.sort((a, b) => a - b);
  for (const { entry, reverseKey } of twccCandidates) {
    const probes = probeFlows.get(reverseKey);
    if (!probes) continue;
    let lo = 0, hi = probes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (probes[mid] <= entry.t) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) continue;
    const lag = entry.t - probes[lo - 1];
    if (lag >= 0 && lag <= feedbackWindowMs) {
      entry.sameFlowAfterProbe = true;
      entry.lagFromProbeMs = lag;
      counters.twccSameFlowAfterProbe++;
    }
  }
  const flowCorrelation = counters.twccSameFlowAfterProbe > 0
    ? 'REVERSE_FIVE_TUPLE_CANDIDATE_ONLY'
    : counters.probationToB > 0 && counters.twccFromB > 0
      ? 'UNPAIRED_OBSERVATIONS' : 'NOT_APPLICABLE';
  // These are observation classes, NEVER PASS/FAIL acceptance verdicts.
  let observation = 'INSUFFICIENT_CAPTURE';
  if (selectedPath && counters.selectedProbeToB === 0 && counters.selectedTwccFromB === 0) {
    observation = 'SELECTED_PATH_NOT_OBSERVED';
  } else if (selectedPath && (counters.selectedProbeToB === 0 || counters.selectedTwccFromB === 0)) {
    observation = 'SELECTED_PATH_INCOMPLETE';
  } else if (counters.udpToB > 0 && counters.udpFromB > 0) {
    if (counters.twccSameFlowAfterProbe) observation = 'PROBATION_AND_TWCC_ON_WIRE';
    else if (counters.probationToB && counters.twccFromB) observation = 'PROBATION_AND_TWCC_UNCORRELATED';
    else if (counters.probationToB) observation = 'PROBATION_WITHOUT_TWCC_ON_WIRE';
    else if (counters.twccFromB) observation = 'TWCC_WITHOUT_PROBATION_ON_WIRE';
    else observation = 'NO_PROBATION_OBSERVED';
  }
  return { analysis: 'MEDIA-11 wire observations only; NOT an SFU/browser acceptance result',
    clientIp, fromMs, toMs, selectedPath, feedbackWindowMs,
    linkType, totalRecords: total, counters, observation, flowCorrelation,
    timeline, limitations: [
      'Requires trusted proof capture spans the full stalled interval and observes the actual selected ICE path',
      'TURN-encapsulated or TCP/TLS media may hide inner RTP/RTCP headers',
      'Some TWCC candidates are header-only due to snaplen truncation; their feedback contents were not captured or validated',
      'Fragmented IPv4 datagrams are ignored rather than classified without reassembly',
      'Packet arrival on interface does not prove Chromium accepted or decoded it',
      'Only selected-path and bounded reverse 5-tuple candidate traffic is paired; this does not confirm the ICE route unless selected-path values come from trusted browser stats',
      'A recent reverse 5-tuple TWCC candidate cannot prove it acknowledged probation or reached the SFU estimator',
      'RTCP feedback on wire does not prove it reached the mediasoup estimator',
      'No packets observed cannot identify H1 without independent synchronized SFU send evidence',
    ] };
}

export function analyzeWireFile(file, opts) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_PCAP_BYTES) throw new Error('PCAP too large; split by diagnostic window');
  return readWirePcap(fs.readFileSync(file), opts);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [pcap, clientIp, from, to] = process.argv.slice(2);
  if (!pcap || !clientIp || !from || !to) {
    console.error('usage: node wire-probation.mjs B.pcap 10.78.1.2 fromUnixMs toUnixMs [--remote-ip IP --remote-port PORT --client-port PORT] [--feedback-window-ms N] [--trace-file client-trace.jsonl] [--trace-pc-id ID]');
    process.exitCode = 2;
  } else {
    try {
      const args = process.argv.slice(6);
      const flags = new Map();
      const allowed = new Set(['--remote-ip','--remote-port','--client-port','--feedback-window-ms','--trace-file','--trace-pc-id']);
      if (args.length % 2 !== 0) throw new Error('flags must have a value');
      for (let i = 0; i < args.length; i += 2) {
        if (!allowed.has(args[i]) || flags.has(args[i])) throw new Error(`unsupported or duplicate flag ${args[i]}`);
        flags.set(args[i], args[i+1]);
      }
      const pathArgs = ['--remote-ip','--remote-port','--client-port'];
      const found = pathArgs.filter(k => flags.has(k));
      if (found.length !== 0 && found.length !== 3) throw new Error('selected ICE path needs all three flags');
      if (flags.has('--trace-file') && found.length) throw new Error('use browser trace OR manual ICE path, not both');
      if (flags.has('--trace-pc-id') && !flags.has('--trace-file')) throw new Error('--trace-pc-id requires --trace-file');
      const opts = { clientIp, fromMs: Number(from), toMs: Number(to) };
      if (found.length === 3) opts.selectedFlow = {
        remoteIp: flags.get('--remote-ip'), remotePort: Number(flags.get('--remote-port')),
        clientPort: Number(flags.get('--client-port')),
      };
      if (flags.has('--feedback-window-ms')) opts.feedbackWindowMs = Number(flags.get('--feedback-window-ms'));
      let browserSelectedPathEvidence;
      if (flags.has('--trace-file')) {
        const derived = deriveSelectedIcePathFromFile(flags.get('--trace-file'), {
          clientIp, fromMs: opts.fromMs, toMs: opts.toMs, pcId: flags.get('--trace-pc-id'),
        });
        opts.selectedFlow = derived.selectedFlow;
        browserSelectedPathEvidence = derived.evidence;
      }
      const result = analyzeWireFile(pcap, opts);
      console.log(JSON.stringify({...result, ...(browserSelectedPathEvidence ? {browserSelectedPathEvidence} : {})}, null, 2));
      // A diagnostic cannot certify a fix. Exit 2 if the capture is incomplete.
      process.exitCode = ['INSUFFICIENT_CAPTURE', 'PROBATION_AND_TWCC_UNCORRELATED',
        'SELECTED_PATH_NOT_OBSERVED','SELECTED_PATH_INCOMPLETE'].includes(result.observation) ? 2 : 0;
    } catch (e) { console.error(`WIRE-DIAG BLOCKED: ${e.message}`); process.exitCode = 2; }
  }
}
