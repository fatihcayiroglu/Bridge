// scripts/medialab/scenarios/imp04diag.mjs
//
// IMP-04 diagnostic (MEDIA-11). Diagnostic only: it reuses impair.mjs's PROFILES verbatim and its IMP-04 procedure
// and pass criterion unchanged, and adds synchronized tracing so client and SFU events can be lined up.
//
//   IMP04_SEQ   which profile sequence precedes IMP-04 (all profiles come from impair.mjs PROFILES):
//     full        the whole impair matrix in order (the sequence that preceded the original IMP-04 failure)
//     loss20      loss-20% only
//     loss20-150k loss-20% → bw-severe-150k → bw-comfortable-2000k
//     150k        bw-severe-150k → bw-comfortable-2000k (no preceding loss)
//     reverse     bw-severe-150k → loss-20% → bw-comfortable-2000k
//   IMP04_FRESH=1  if A→B video is still stalled after IMP-04, first republish A's camera (fresh producer), then
//                  have B leave and rejoin (fresh transports and consumers), timing A→B video after each.
//
// Client trace: every 1 s, a full __mlSample() of each browser (getStats of every peer connection: outbound and
// inbound RTP bytes/packets, frames encoded/sent/received/decoded/dropped, frame size and rate, available outgoing
// bitrate, NACK/PLI/FIR/retransmissions, ICE/DTLS state, audio concealment, decoded tone and video frame) is
// appended to <work>/client-trace.jsonl with the browser's Date.now() (s.t), runner
// collection start/end (tNodeStart/tNode), and monotonic clock (m). The actual
// browser measurement time—not the runner's pre-await time—is used by ICE evidence
// analysis. Phase changes go to the same file. The SFU side logs ML_* lines with the same clocks
// (dist-only ML_DIAG patch). All processes run on one host, so Date.now() is one clock.

import fs from 'node:fs';
import path from 'node:path';
import { PROFILES } from './impair.mjs';
import { startReceiverCapture } from '../lib/wire-capture.mjs';
import { collectBrowserTraceSample } from '../lib/browser-trace.mjs';
import { rates } from '../lib/analysis.mjs';
import { sleep, waitAudible, waitUntil } from '../lib/util.mjs';

const both = [0, 1];
const sym = (p) => ({ up: p, down: p });
const byName = Object.fromEntries(PROFILES);
const SEQS = {
  full: PROFILES.map(([n]) => n),
  loss20: ['loss-20%'],
  'loss20-150k': ['loss-20%', 'bw-severe-150k', 'bw-comfortable-2000k'],
  '150k': ['bw-severe-150k', 'bw-comfortable-2000k'],
  reverse: ['bw-severe-150k', 'loss-20%', 'bw-comfortable-2000k'],
};
const mono = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;

export async function run({ lab, record, measure }) {
  const seqName = process.env.IMP04_SEQ || 'full';
  const seq = SEQS[seqName];
  if (!seq) throw new Error(`unknown IMP04_SEQ ${seqName}`);
  const traceFile = path.join(lab.workDir, 'client-trace.jsonl');
  const out = fs.createWriteStream(traceFile, { flags: 'a' });
  const write = (o) => out.write(JSON.stringify(o) + '\n');
  let phase = 'setup';
  const setPhase = (p, extra = {}) => { phase = p; write({ ev: 'phase', tNode: Date.now(), m: mono(), phase: p, ...extra }); };
  setPhase('setup', { seq: seqName, profiles: seq });

  const [ua, ub] = await lab.users(2, 'imp');
  const room = await lab.voiceRoom(ua, [ub]);
  const A = await lab.client(0, ua);
  const B = await lab.client(1, ub);
  // Opt-in capture is in B's network namespace, not on the SFU host.
  // Missing tcpdump is a scenario failure, never a silent INFO-only trace.
  const wire = process.env.IMP04_WIRE_CAPTURE === '1' ? await startReceiverCapture({ lab, index: 1 }) : null;
  let tracing = true;
  const tracer = (async () => {
    while (tracing) {
      const t0 = Date.now();
      for (const [name, c] of [['A', A], ['B', B]]) {
        // Preserve both host wall-clock boundaries and Chromium's actual
        // measurement timestamp. Capturing tNode before awaiting getStats
        // mislabeled delayed samples during congestion/recovery.
        const observation = await collectBrowserTraceSample({
          client: name, phase, sample: () => c.sample(),
        });
        write({ ...observation, m: mono() });
      }
      await sleep(Math.max(0, 1000 - (Date.now() - t0)));
    }
  })();

  try {
    await A.joinVoice(room);
    await sleep(1000);
    await B.joinVoice(room);
    const ok = (await waitAudible(B, [0], both, 15_000)).ok && (await waitAudible(A, [1], both, 15_000)).ok;
    if (!ok) { record('I04-00', 'two-way audio before impairment', 'FAIL', 'no baseline media'); return; }
    await A.toggleVideo();
    await B.toggleVideo();
    await sleep(12_000);

    // Same per-profile timing as impair.mjs: apply, 6 s settle, 15 s measured window.
    const rows = [];
    for (const name of seq) {
      setPhase(`profile:${name}`);
      await lab.net.impair(1, byName[name]);
      await sleep(6000);
      const b0 = await B.sample(); const a0 = await A.sample();
      await sleep(15_000);
      const b1 = await B.sample(); const a1 = await A.sample();
      const atB = rates(b0, b1); const atA = rates(a0, a1);
      const row = { profile: name, AtoB: { res: atB.videoInRes.join(','), kbps: atB.videoInKbps, fps: atB.videoFps, nack: atB.nack, pli: atB.pli },
        BtoA: { res: atA.videoInRes.join(','), kbps: atA.videoInKbps, fps: atA.videoFps } };
      rows.push(row);
      measure(`profile.${name}`, row, 'window 15 s after 6 s settle');
    }
    setPhase('clear');
    await lab.net.impair(1, sym({}));

    // ── IMP-04, procedure and criterion unchanged from impair.mjs ──────────
    const flow = async (c) => { const s0 = await c.sample(); await sleep(2000); return rates(s0, await c.sample()); };
    const full = (r) => r.videoFps >= 1 && r.videoInRes.some((x) => x.startsWith('640x480'));
    const until = async (pred, timeoutMs) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) { if (pred(await flow(B), await flow(A))) return Date.now() - t0; }
      return null;
    };
    setPhase('imp04:warm');
    const warm = await until((b, a) => full(b) && full(a), 90_000);
    const tSqueeze = Date.now();
    setPhase('imp04:squeeze-64k');
    await lab.net.impair(1, sym({ rate_kbps: 64, queue_ms: 300 }));
    await sleep(20_000);
    const [sqB, sqA] = [await flow(B), await flow(A)];
    await lab.net.impair(1, sym({}));
    const t0 = Date.now();
    setPhase('imp04:cleared', { clearedAt: t0 });
    const replaced = async (c) => (await c.events(tSqueeze)).filter((e) => e.ev === 'created' && e.t <= t0).length;
    const [newB, newA] = [await replaced(B), await replaced(A)];
    const resumedB = await waitUntil(async () => ((await flow(B)).videoFps >= 1 ? true : null), { timeoutMs: 90_000 });
    const resumedA = await waitUntil(async () => ((await flow(A)).videoFps >= 1 ? true : null), { timeoutMs: 30_000 });
    const resumeMs = resumedB.ok && resumedA.ok ? Date.now() - t0 : null;
    const fullB = await waitUntil(async () => (full(await flow(B)) ? true : null), { timeoutMs: 90_000 });
    const fullA = await waitUntil(async () => (full(await flow(A)) ? true : null), { timeoutMs: 30_000 });
    const fullMs = fullB.ok && fullA.ok ? Date.now() - t0 : null;
    const row = { seq: seqName, fullResBeforeSqueezeMs: warm, squeezed: { AtoB: { kbps: sqB.videoInKbps, fps: sqB.videoFps }, BtoA: { kbps: sqA.videoInKbps, fps: sqA.videoFps } },
      transportsCreatedDuringSqueeze: { A: newA, B: newB }, resumedAtoB: resumedB.ok, resumedBtoA: resumedA.ok, resumeBothWaysMs: resumeMs, fullResBothWaysMs: fullMs, clearedAt: t0 };
    measure('videoAfterCongestion', row, 'ms after the 64 kbit/s squeeze cleared');
    record('IMP-04', `[${seqName}] video resumes both ways without user action once a 64 kbit/s squeeze clears`, resumeMs !== null ? 'PASS' : 'FAIL',
      `${resumeMs !== null ? `decoded video both ways ${resumeMs} ms after the link cleared` : `NOT resumed (A→B ${resumedB.ok}, B→A ${resumedA.ok})`}; full 640x480 both ways ${fullMs !== null ? `${fullMs} ms` : 'not within 90 s'}; during squeeze A→B ${sqB.videoInKbps} kbps ${sqB.videoFps} fps, B→A ${sqA.videoInKbps} kbps ${sqA.videoFps} fps; transports created during the squeeze A ${newA}, B ${newB}; before squeeze full resolution after ${warm === null ? '>90 s' : `${warm} ms`} on the clean link`);

    // ── fresh producer / fresh transport (diagnostic, only if A→B is still stalled) ──
    if (process.env.IMP04_FRESH === '1') {
      const stalledAtoB = async () => (await flow(B)).videoFps < 1;
      const timeAtoB = async (label) => {
        const ts = Date.now();
        const r = await waitUntil(async () => ((await flow(B)).videoFps >= 1 ? true : null), { timeoutMs: 60_000 });
        const f = await waitUntil(async () => (full(await flow(B)) ? true : null), { timeoutMs: 60_000 });
        const res = { resumedMs: r.ok ? Date.now() - ts : null, fullOk: f.ok };
        measure(`fresh.${label}`, res, 'ms');
        return res;
      };
      if (await stalledAtoB()) {
        // IMP04_FRESH_ORDER=transport-first: B rejoins (fresh receive transport + consumers) BEFORE A republishes.
        const transportFirst = process.env.IMP04_FRESH_ORDER === 'transport-first';
        const freshTransport = async () => {
          setPhase('fresh:transport');
          await B.leaveVoice(); await sleep(1500); await B.joinVoice(room);
          await waitAudible(B, [0], both, 20_000);
          if (!(await B.uiState()).video) await B.toggleVideo().catch(() => {});
          const ft = await timeAtoB('transport');
          record('I04-FRESH-T', `[${seqName}] A→B video after B rejoins (fresh transports and consumers)`, 'INFO', JSON.stringify(ft));
          return ft;
        };
        const freshProducer = async () => {
          setPhase('fresh:producer');
          await A.toggleVideo(); await sleep(2000); await A.toggleVideo();
          const fp = await timeAtoB('producer');
          record('I04-FRESH-P', `[${seqName}] A→B video after A republishes its camera (fresh producer)`, 'INFO', JSON.stringify(fp));
          return fp;
        };
        const first = transportFirst ? await freshTransport() : await freshProducer();
        if (first.resumedMs === null) await (transportFirst ? freshProducer() : freshTransport());
      } else {
        record('I04-FRESH', `[${seqName}] fresh producer / transport step`, 'INFO', 'not needed: A→B video not stalled');
      }
    }
  } finally {
    setPhase('end');
    tracing = false;
    await tracer;
    await new Promise((r) => out.end(r));
    if (wire) {
      const evidence = await wire.stop();
      measure('wireCapture', evidence, 'raw PCAP (sensitive diagnostic evidence; keep private)');
      record('I04-WIRE', 'B network namespace passive packet capture', 'INFO', `${evidence.bytes} bytes captured; run independent window analyzer before drawing conclusions`);
    }
  }
}
