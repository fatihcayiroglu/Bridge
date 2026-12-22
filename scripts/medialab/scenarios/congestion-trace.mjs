// scripts/medialab/scenarios/congestion-trace.mjs
//
// Diagnostic trace for MEDIA-11 (not an acceptance gate): one 64 kbit/s squeeze of B's link, then a 1 s
// timeline of both directions until both reach full resolution (or 60 s). Per second it records, for the
// B→A direction, B's send-side estimate (availableOutgoingBitrate) and every simulcast layer B encodes
// (rid, resolution, fps, active, qualityLimitationReason, target bitrate), and what A decodes; for A→B the
// same from A's sender and B's receiver. Sender adaptation, layer selection and keyframe gaps can then be
// told apart from the timestamps instead of from one "time to full resolution" figure.
// Findings (2026-11-04, report P7-MEDIA11-WEBSOCKET-CONTINUATION-20261104.md): CTRACE_NUDGE did not change
// B→A recovery; the A→B stall is the SFU egress estimate stuck at its 30 kbps floor with no layer selected.

import { rates } from '../lib/analysis.mjs';
import { sleep, waitAudible } from '../lib/util.mjs';

const both = [0, 1];
const sym = (p) => ({ up: p, down: p });

export async function run({ lab, record, measure }) {
  const [ua, ub] = await lab.users(2, 'ctrace');
  const room = await lab.voiceRoom(ua, [ub]);
  const A = await lab.client(0, ua);
  const B = await lab.client(1, ub);
  await A.joinVoice(room);
  await sleep(1000);
  await B.joinVoice(room);
  if (!((await waitAudible(B, [0], both, 15_000)).ok && (await waitAudible(A, [1], both, 15_000)).ok)) {
    record('CTRACE-00', 'two-way audio before congestion', 'FAIL', 'no baseline media');
    return;
  }
  await A.toggleVideo();
  await B.toggleVideo();
  const kbps = Number(process.env.CONGESTION_KBPS || 64);
  const squeezeMs = Number(process.env.CONGESTION_SECONDS || 20) * 1000;
  const cycles = Number(process.env.CONGESTION_CYCLES || 3);
  const layers = (r) => (r.videoOutLayers || []).map((l) => `${l.rid ?? '-'}:${l.w ?? 0}x${l.h ?? 0}@${Math.round(l.fps ?? 0)}${l.active === false ? ':off' : ''}:${l.limit ?? '?'}:${Math.round((l.target ?? 0) / 1000)}k`);
  const row = (t, aR, bR) => ({
    t,
    BtoA: { senderAvailKbps: bR.availableOutKbps, senderOutKbps: bR.videoOutKbps, senderLayers: layers(bR), recvRes: aR.videoInRes, recvKbps: aR.videoInKbps, recvFps: aR.videoFps, recvPli: aR.pli, recvNack: aR.nack },
    AtoB: { senderAvailKbps: aR.availableOutKbps, senderOutKbps: aR.videoOutKbps, senderLayers: layers(aR), recvRes: bR.videoInRes, recvKbps: bR.videoInKbps, recvFps: bR.videoFps, recvPli: bR.pli, recvNack: bR.nack },
  });
  const sampleBoth = async () => { const [a0, b0] = await Promise.all([A.sample(), B.sample()]); await sleep(1000); const [a1, b1] = await Promise.all([A.sample(), B.sample()]); return [rates(a0, a1), rates(b0, b1)]; };
  const full = (r) => r.videoFps >= 1 && r.videoInRes.some((x) => x.startsWith('640x480'));
  // Same warm-up rule as congestion.mjs: both directions at full resolution before each squeeze (max 90 s).
  const until = async (limitMs) => {
    const t0 = Date.now(); const timeline = []; let fullAtoB = null; let fullBtoA = null;
    while (Date.now() - t0 < limitMs && (fullAtoB === null || fullBtoA === null)) {
      const [aR, bR] = await sampleBoth();
      const t = Date.now() - t0;
      timeline.push(row(t, aR, bR));
      if (fullBtoA === null && full(aR)) fullBtoA = t;
      if (fullAtoB === null && full(bR)) fullAtoB = t;
    }
    return { timeline, fullAtoB, fullBtoA };
  };
  const results = [];
  for (let i = 0; i < cycles; i++) {
    const warm = await until(90_000);
    await lab.net.impair(1, sym({ rate_kbps: kbps, queue_ms: 300 }));
    await sleep(squeezeMs);
    const squeezed = await sampleBoth();
    await lab.net.impair(1, sym({}));
    // CTRACE_NUDGE=1 (experiment only): change B's top-layer maxBitrate by 1 bit/s right after the link clears,
    // which changes libwebrtc's max allocated bitrate and so triggers a bandwidth probe. Tests the hypothesis
    // that B's estimate stays low only because its camera sender is application-limited (no ALR probing).
    if (process.env.CTRACE_NUDGE === '1') {
      measure(`ctrace.nudge${i + 1}`, await B.page.evaluate(async () => {
        const out = [];
        for (const pc of window.__ml.pcs) {
          if (pc.connectionState === 'closed') continue;
          for (const s of pc.getSenders()) {
            if (s.track?.kind !== 'video') continue;
            const p = s.getParameters();
            if (!p.encodings || p.encodings.length < 2) continue;
            const top = p.encodings[p.encodings.length - 1];
            top.maxBitrate = (top.maxBitrate ?? 900000) === 900000 ? 900001 : 900000;
            try { await s.setParameters(p); out.push({ ok: true, top: top.maxBitrate }); } catch (e) { out.push({ ok: false, e: String(e) }); }
          }
        }
        return out;
      }));
    }
    const rec = await until(60_000);
    measure(`ctrace.cycle${i + 1}`, { warmMs: { AtoB: warm.fullAtoB, BtoA: warm.fullBtoA }, squeezed: row(0, ...squeezed), timeline: rec.timeline });
    results.push(`#${i + 1} A→B ${rec.fullAtoB ?? '>60000'} / B→A ${rec.fullBtoA ?? '>60000'} ms`);
  }
  record('CTRACE-01', 'MEDIA-11 trace: time to full resolution after each squeeze clears', 'INFO',
    `${results.join('; ')}; per-second timelines in measurements ctrace.cycleN`);
}
