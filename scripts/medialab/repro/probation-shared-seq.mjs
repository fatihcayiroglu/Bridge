// MEDIA-11 deterministic reproducer (experiment branch only; not a lab scenario, not production).
//
// Hypothesis: mediasoup 3.26.0's RTP::ProbationGenerator wraps ONE static thread_local buffer
// (ProbationPacketBuffer) for every instance in a worker, so the probation RTP header (SSRC 1234: sequence number,
// timestamp, length) is shared across transports. A later generator's constructor writes a new random sequence
// number into it, and every GetNextPacket() continues from the shared value.
//
// Setup, using the real worker binary: one router; a VP8 producer on a PlainTransport fed from a local UDP socket;
// consumer transports C1, C2 (PlainTransport, connected to our UDP sockets), each with a video consumer carrying
// transport-wide-cc, so each transport creates its own TransportCongestionControlClient + ProbationGenerator.
// C2 is created DELAY_MS after C1. Every SSRC-1234 packet arriving on each socket is recorded with its RTP
// sequence number (cleartext header). Optional SRTP (REPRO_SRTP=1) makes the worker encrypt, so libsrtp's
// replay window applies; worker WARN lines are counted.
//
// Expected with the shared buffer: each transport's probation sequence is not continuous (gaps/jumps unrelated to
// its own packet count), and C1's sequence jumps when C2's generator is constructed.
// Usage: node probation-shared-seq.mjs [trials]   (REPRO_SRTP=1 for the SRTP variant)
import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';
import { sequencePhaseStats } from '../lib/probation-sequence.mjs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(HERE, '../../../server/package.json'));
const mediasoup = require('mediasoup');
const SRTP = process.env.REPRO_SRTP === '1';
const DELAY_MS = Number(process.env.REPRO_DELAY_MS || 3000);
const RUN_MS = Number(process.env.REPRO_RUN_MS || 9000);
const OVERLAP = process.env.REPRO_OVERLAP === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function vp8Packet(seq, ts, ssrc, key) {
  const b = Buffer.alloc(12 + 1 + 600);
  b[0] = 0x80; b[1] = 96; b.writeUInt16BE(seq & 0xffff, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
  b[12] = 0x10;                // VP8 payload descriptor: S=1, PID=0
  b[13] = key ? 0x00 : 0x01;   // VP8 payload header: P bit 0 = keyframe
  return b;
}
function parseRtp(msg) {
  if (msg.length < 12 || (msg[0] >> 6) !== 2) return null;
  const pt = msg[1] & 0x7f;
  if (pt >= 64 && pt <= 95) return null; // RTCP (rtcp-mux)
  return { pt, seq: msg.readUInt16BE(2), ssrc: msg.readUInt32BE(8) };
}

async function trial(n) {
  let srtpWarn = 0;
  const observeReplay = (_namespace, log) => {
    if (/replay check failed.*index too old/i.test(log)) srtpWarn++;
  };
  mediasoup.setLogEventListeners({ onwarn: observeReplay, onerror: observeReplay });
  const worker = await mediasoup.createWorker({ logLevel: 'warn', logTags: ['bwe', 'srtp', 'rtp'] });
  worker.on('died', (e) => console.error('worker died', e));
  const router = await worker.createRouter({ mediaCodecs: [{ kind: 'video', mimeType: 'video/VP8', clockRate: 90000,
    rtcpFeedback: [{ type: 'transport-cc' }, { type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }] }] });
  const caps = router.rtpCapabilities;
  const plain = (o) => router.createPlainTransport({ listenIp: '127.0.0.1', rtcpMux: true, ...o });
  const srtpOpts = SRTP ? { enableSrtp: true, srtpCryptoSuite: 'AES_CM_128_HMAC_SHA1_80' } : {};

  // Producer side.
  const ptx = await plain({ comedia: true });
  const producer = await ptx.produce({ kind: 'video', rtpParameters: {
    codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }] }],
    encodings: [{ ssrc: 11111111 }] } });
  const feed = dgram.createSocket('udp4');
  let seq = 1000; let ts = 0; let i = 0;
  const feeder = setInterval(() => {
    for (let k = 0; k < 10; k++) feed.send(vp8Packet(seq++, ts, 11111111, i++ % 300 === 0), ptx.tuple.localPort, '127.0.0.1');
    ts += 3000;
  }, 10); // ~1000 pkt/s x 613 B ≈ 4.9 Mbit/s offered; consumers forward what BWE allows

  // Consumer transports, created DELAY_MS apart, each sending to its own socket.
  const rec = { C1: [], C2: [] }; const sockets = {}; const transports = {}; const t0 = performance.now();
  const trace = { C1: [], C2: [] };
  let onFirstC1Probe;
  const firstC1Probe = new Promise(resolve => { onFirstC1Probe = resolve; });
  const markC2 = { t: null };
  async function consumerSide(name) {
    const s = dgram.createSocket('udp4');
    await new Promise((r) => s.bind(0, '127.0.0.1', r));
    sockets[name] = s;
    s.on('message', (msg) => {
      const p = parseRtp(msg);
      if (!p || p.ssrc !== 1234) return;
      rec[name].push({ t: performance.now() - t0, seq: p.seq });
      if (name === 'C1' && rec.C1.length === 1) onFirstC1Probe(true);
    });
    // Record the C2 boundary immediately before transport construction, not
    // before asynchronous socket binding. It is not an in-worker timestamp.
    if (name === 'C2') markC2.t = performance.now() - t0;
    const tx = await plain({ comedia: false, ...srtpOpts });
    tx.on('trace', ({ type, direction }) => {
      if (type === 'probation' && direction === 'out') trace[name].push(performance.now() - t0);
    });
    await tx.enableTraceEvent(['probation']);
    const connectOpts = { ip: '127.0.0.1', port: s.address().port };
    if (SRTP) connectOpts.srtpParameters = tx.srtpParameters; // any valid key; we only read cleartext headers
    await tx.connect(connectOpts);
    transports[name] = tx;
    const consumer = await tx.consume({ producerId: producer.id, rtpCapabilities: caps, paused: false });
    return consumer;
  }
  await sleep(500);
  await consumerSide('C1');
  const overlapTriggered = OVERLAP ? await Promise.race([firstC1Probe, sleep(DELAY_MS).then(() => false)]) : false;
  if (!OVERLAP) await sleep(DELAY_MS);
  await consumerSide('C2');
  await sleep(RUN_MS);
  clearInterval(feeder);
  const stats = {};
  for (const name of ['C1', 'C2']) {
    stats[name] = sequencePhaseStats(rec[name], markC2.t);
    stats[name].workerProbesAfterC2 = trace[name].filter(t => t >= markC2.t).length;
  }
  for (const s of Object.values(sockets)) s.close();
  feed.close();
  worker.close();
  return { trial: n, srtp: SRTP, c2CreatedAtMs: markC2.t, overlapTriggered, ...stats, srtpWarn };
}

const trials = Number(process.argv[2] || 1);
// The runner must explicitly select the intended worker. The package may not
// expose workerBin in its public exports; do not silently emit null provenance.
const workerBin = process.env.MEDIASOUP_WORKER_BIN || mediasoup.workerBin;
if (typeof workerBin !== 'string' || !workerBin.trim()) {
  throw new Error('MEDIASOUP_WORKER_BIN must select an explicit worker for fingerprint evidence');
}
console.log(JSON.stringify({ mediasoup: mediasoup.version, workerBin }));
for (let n = 1; n <= trials; n++) console.log(JSON.stringify(await trial(n)));
