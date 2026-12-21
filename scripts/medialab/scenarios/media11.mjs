// scripts/medialab/scenarios/media11.mjs
//
// MEDIA-11 regression gate (real media, no mocks): repeated 64 kbit/s squeezes of B's link, both directions
// measured independently after every clear.
//
// Source-level mechanism (MEDIA11-ROOT-CAUSE.md, mediasoup 3.26.0 / libwebrtc m77):
//   A→B: the SFU's egress estimate toward B falls to its 30 kbps minimum and B's video consumer selects no
//   layer. Audio consumers carry no transport-wide-cc in 3.26 (audio is `recvonly`), so nothing enters the
//   pacer; BitrateProber only activates on a >= 200-byte packet entering the pacer, so each periodic ALR probe
//   cluster expires unsent and the estimate stays at the floor until some video packet happens to be sent.
//   Observable at B: no `probator` packets and no decoded A video after the clear.
//   B→A: B's browser sender estimate recovers slowly while its top simulcast layer is suspended.
//
// Pass criteria per cycle: A→B video decodes again within MEDIA11_RESUME_S (default 15 s) of the clear, and
// B→A as well. Each cycle records: resume and full-resolution times per direction, and the delay until B
// receives the SFU's probation packets.

import { appendFileSync, writeFileSync } from 'node:fs';
import { rates } from '../lib/analysis.mjs';
import { sleep, waitAudible } from '../lib/util.mjs';
import { assessMedia11, hasConfirmedVideo, hasConfirmedFullVideo } from '../lib/media11-gates.mjs';

const both = [0, 1];
const sym = (p) => ({ up: p, down: p });

/** Total packets B has received on mediasoup's probation stream (mid 'probator'). */
const probatorPackets = (sample) => sample.pcs.filter((p) => p.conn !== 'closed')
  .flatMap((p) => p.inbound).filter((x) => x.mid === 'probator')
  .reduce((n, x) => n + (Number(x.packetsReceived) || 0), 0);

export async function run({ lab, record, measure }) {
  const [ua, ub] = await lab.users(2, 'media11');
  const room = await lab.voiceRoom(ua, [ub]);
  const A = await lab.client(0, ua);
  const B = await lab.client(1, ub);
  await A.joinVoice(room);
  await sleep(1000);
  await B.joinVoice(room);
  if (!((await waitAudible(B, [0], both, 15_000)).ok && (await waitAudible(A, [1], both, 15_000)).ok)) {
    record('M11-00', 'two-way audio before congestion', 'FAIL', 'no baseline media');
    return;
  }
  await A.toggleVideo();
  await B.toggleVideo();

  const cycles = Number(process.env.MEDIA11_CYCLES ?? 5);
  const resumeLimitMs = Number(process.env.MEDIA11_RESUME_S ?? 15) * 1000;
  const kbps = Number(process.env.CONGESTION_KBPS ?? 64);
  const squeezeMs = Number(process.env.CONGESTION_SECONDS ?? 20) * 1000;
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 100 ||
      !Number.isFinite(resumeLimitMs) || resumeLimitMs <= 0 || resumeLimitMs > 60_000 ||
      !Number.isFinite(kbps) || kbps <= 0 ||
      !Number.isFinite(squeezeMs) || squeezeMs <= 0 || squeezeMs > 300_000) {
    record('M11-CFG', 'valid nonempty MEDIA-11 measurement plan', 'FAIL',
      `cycles=${cycles} resumeLimitMs=${resumeLimitMs} kbps=${kbps} squeezeMs=${squeezeMs}`);
    return;
  }
  const flowing = hasConfirmedVideo;
  const full = hasConfirmedFullVideo;
  const traceFile = process.env.MEDIA11_TRACE_FILE;
  if (traceFile) writeFileSync(traceFile, '', { flag: 'wx' });
  const trace = (event) => {
    if (traceFile) appendFileSync(traceFile, `${JSON.stringify(event)}\n`);
  };
  const pair = async () => {
    const [a0, b0] = await Promise.all([A.sample(), B.sample()]);
    await sleep(1000);
    const [a1, b1] = await Promise.all([A.sample(), B.sample()]);
    return { a: rates(a0, a1), b: rates(b0, b1), a0, b0, a1, b1 };
  };

  // Warm-up: both directions at full resolution (max 90 s), as in congestion.mjs.
  const warm = async () => { const t0 = Date.now(); while (Date.now() - t0 < 90_000) { const { a, b } = await pair(); if (full(a) && full(b)) return Date.now() - t0; } return null; };

  const plan = { cycles, resumeLimitMs, congestionKbps: kbps, squeezeMs };
  measure('media11.plan', plan, 'parameters');
  trace({ phase: 'plan', ...plan });
  const rows = [];
  for (let i = 0; i < cycles; i++) {
    const warmMs = await warm();
    if (warmMs === null) {
      rows.push({ cycle: i + 1, warmMs: null, impairmentObserved: false,
        resumeAtoB: null, resumeBtoA: null, fullAtoB: null, fullBtoA: null, firstProbeAtB: null });
      break; // no recovery claim without two-way full-resolution video BEFORE squeezing
    }
    await lab.net.impair(1, sym({ rate_kbps: kbps, queue_ms: 300 }));
    const squeezeStarted = Date.now();
    await sleep(squeezeMs);
    // The bandwidth cap must have visibly constrained video on at least one
    // path; otherwise a smooth stream after clear is not evidence of recovery.
    const squeezed = await pair();
    const squeezeElapsedMs = Date.now() - squeezeStarted;
    const impairmentObserved = Number.isFinite(squeezed.b.videoInKbps) &&
      squeezed.b.videoInKbps >= 0 && squeezed.b.videoInKbps <= kbps * 2 &&
      squeezeElapsedMs >= squeezeMs;
    await lab.net.impair(1, sym({}));
    const t0 = Date.now();
    trace({ phase: 'clear', cycle: i + 1, t0, squeezeStarted, warmMs,
      before: { A: squeezed.a1, B: squeezed.b1 } });
    const probes0 = probatorPackets(await B.sample());
    const got = { resumeAtoB: null, resumeBtoA: null, fullAtoB: null, fullBtoA: null, firstProbeAtB: null };
    while (Date.now() - t0 < 60_000 && Object.values(got).some((v) => v === null)) {
      const { a, b, a0, b0, a1, b1 } = await pair();
      const t = Date.now() - t0;
      if (got.firstProbeAtB === null && probatorPackets(b1) > probes0) got.firstProbeAtB = t;
      if (got.resumeAtoB === null && flowing(b)) got.resumeAtoB = t;
      if (got.resumeBtoA === null && flowing(a)) got.resumeBtoA = t;
      if (got.fullAtoB === null && full(b)) got.fullAtoB = t;
      if (got.fullBtoA === null && full(a)) got.fullBtoA = t;
      if (traceFile) trace({ phase: 'recovery', cycle: i + 1, elapsedMs: t,
        before: { A: a0, B: b0 }, after: { A: a1, B: b1 }, rates: { A: a, B: b } });
    }
    rows.push({ cycle: i + 1, warmMs, impairmentObserved,
      squeezeReceiverKbps: squeezed.b.videoInKbps, squeezeElapsedMs, ...got });
  }
  measure('media11.cycles', rows);
  const ms = (v) => (v === null ? '>60000' : String(v));
  const fmt = (k) => rows.map((r) => `#${r.cycle} ${ms(r[k])}`).join(', ');
  const verdict = assessMedia11(rows, cycles, resumeLimitMs, { congestionKbps: kbps, squeezeMs });
  record('M11-04', 'all cycles warmed at full resolution and congestion visibly constrained video',
    verdict.complete ? 'PASS' : 'FAIL', `measured=${rows.length}/${cycles}; warm/congestion=${rows.map((r) =>
      `#${r.cycle}:${r.warmMs !== null && r.impairmentObserved}`).join(', ')}`);
  const okAtoB = verdict.aToB;
  const okBtoA = verdict.bToA;
  record('M11-01', `A→B video (SFU egress to the congested receiver) resumes within ${resumeLimitMs / 1000} s after every clear`, okAtoB ? 'PASS' : 'FAIL',
    `resume ms: ${fmt('resumeAtoB')}; first SFU probation packet at B ms: ${fmt('firstProbeAtB')}; full 640x480 ms: ${fmt('fullAtoB')}`);
  record('M11-02', `B→A video (congested sender's uplink) resumes within ${resumeLimitMs / 1000} s after every clear`, okBtoA ? 'PASS' : 'FAIL',
    `resume ms: ${fmt('resumeBtoA')}; full 640x480 ms: ${fmt('fullBtoA')}`);
  record('M11-03', 'time to full resolution after each clear (both directions)', 'INFO',
    `A→B ${fmt('fullAtoB')} | B→A ${fmt('fullBtoA')}`);
}
