// scripts/check-media11-timeline.mjs
//
// MEDIA-11 evidence analysis (no lab required): rebuilds the per-cycle recovery
// timeline of a traced media11 arm (browser.jsonl + sfu.*.jsonl + report.json)
// onto one clock, so the delay between a congestion clear and video resume can
// be attributed to a mechanism instead of a single number.
//
// Usage: node scripts/check-media11-timeline.mjs ARM_DIR
//   ARM_DIR: a lab output directory produced by scripts/medialab/run.mjs
//            --scenarios media11 with MEDIA11_TRACE_FILE/MEDIA11_SFU_TRACE set
//            (see .evren-handoff/codex-20261122/continuation/media11-paired.sh).
//
// Output: one JSON object on stdout:
//   { version, cycles: [{ cycle, verdict, directions: [...], estimate: [...] }] }
//
// The analysis is read-only and deterministic; it never mutates the arm.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const arm = process.argv[2];
if (!arm) {
  console.error('usage: node scripts/check-media11-timeline.mjs ARM_DIR [--compact]');
  process.exit(2);
}
const compact = process.argv.includes('--compact');

const read = (file) => readFileSync(join(arm, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const browser = read('browser.jsonl');
const sfu = readdirSync(arm)
  .filter((name) => /^sfu\.\d+\.jsonl$/.test(name))
  .flatMap(read)
  .sort((a, b) => a.t - b.t);
const sfuVersions = [...new Set(sfu.filter((row) => row.ev === 'preload').map((row) => row.version))];
assert.equal(sfuVersions.length, 1, 'Expected one worker API version');

const live = (sample) => sample.pcs.filter((pc) => pc.conn !== 'closed');
const streams = (sample, side) => live(sample).flatMap((pc) => pc[side]).filter((row) => row.kind === 'video' && row.mid !== 'probator');
const sum = (stats, field) => stats.reduce((total, row) => total + (row[field] ?? 0), 0);
const delta = (a, b, field) => sum(b, field) - sum(a, field);
const probeCount = (sample) => sum(live(sample).flatMap((pc) => pc.inbound).filter((row) => row.mid === 'probator'), 'packetsReceived');
const latest = (rows, t) => rows.findLast((r) => r.t <= t && r.t >= t - 2000);

function direction(clear, windows, source, receiver) {
  const senderSsrcs = new Set(streams(clear.before[source], 'outbound').map((row) => row.ssrc));
  assert.ok(senderSsrcs.size, 'The sender must have identified video SSRCs before the clear');
  const producers = sfu.filter((row) => row.ev === 'producer' && row.stats.some((r) => senderSsrcs.has(r.ssrc)));
  const ids = new Set(producers.map((row) => row.id));
  assert.ok(ids.size, 'The browser sender could not be matched to an SFU producer');
  const consumers = sfu.filter((row) => row.ev === 'consumer' && ids.has(row.producerId));
  assert.ok(consumers.length, 'The SFU consumer could not be matched to the producer');
  const transports = new Set(consumers.map((row) => row.transport));
  const downlink = sfu.filter((row) => row.ev === 'transport' && transports.has(row.id));
  const events = sfu.filter((row) => row.t >= clear.t0 && row.t <= clear.t0 + (windows.at(-1)?.elapsedMs ?? 0));
  const firstDecoded = windows.find((w) => delta(streams(w.before[receiver], 'inbound'), streams(w.after[receiver], 'inbound'), 'framesDecoded') > 0);
  const gate = windows.find((w) => w.rates[receiver].confirmedVideoFps >= 1);
  const confirmedAt = gate?.elapsedMs ?? null;
  return {
    from: source,
    to: receiver,
    confirmedAt,
    decodedInWindowAt: firstDecoded?.elapsedMs ?? null,
    sfuProbeCount: events.filter((row) => row.ev === 'probation' && transports.has(row.id)).length,
    firstSfuProbeMs: events.find((row) => row.ev === 'probation' && transports.has(row.id))?.t - clear.t0,
    browserProbeDelta: probeCount(windows.at(-1)?.after[receiver] ?? clear.before[receiver]) - probeCount(clear.before[receiver]),
    keyframeTrace: events
      .filter((row) => row.ev === 'frameTrace' && (ids.has(row.id) || (row.producerId && ids.has(row.producerId))))
      .map((row) => ({ ms: row.t - clear.t0, type: row.type, direction: row.direction, on: ids.has(row.id) ? 'producer' : 'consumer' })),
    windows: windows.map((w) => {
      const sender = w.after[source];
      const target = w.after[receiver];
      const p = latest(producers, sender.t);
      const c = latest(consumers, target.t);
      const d = latest(downlink, target.t);
      const senderPc = live(sender).find((pc) => pc.outbound.some((row) => row.kind === 'video'));
      return {
        ms: w.elapsedMs,
        senderKbps: w.rates[source].videoOutKbps,
        senderEstimate: senderPc?.pair?.availableOutgoingBitrate,
        senderIce: senderPc?.ice,
        ingressBps: p ? sum(p.stats, 'bitrate') : null,
        consumerBps: c ? sum(c.stats.filter((s) => s.type === 'outbound-rtp'), 'bitrate') : null,
        consumerLayer: c?.layers?.spatialLayer ?? null,
        egressEstimate: d?.availableOutgoingBitrate,
        sfuIce: d?.iceState,
        sfuDtls: d?.dtlsState,
        rxVideoKbps: w.rates[receiver].videoInKbps,
        rxFrames: delta(streams(w.before[receiver], 'inbound'), streams(target, 'inbound'), 'framesDecoded'),
        rxKeyFrames: delta(streams(w.before[receiver], 'inbound'), streams(target, 'inbound'), 'keyFramesDecoded'),
        rxPli: w.rates[receiver].pli,
        rxNack: w.rates[receiver].nack,
        rxProbeTotal: probeCount(target),
      };
    }),
  };
}

/** Egress estimate trace of the congested receiver's downlink, per recovery second. */
function estimateTrace(clear, windows, receiver, source) {
  const senderSsrcs = new Set(streams(clear.before[source], 'outbound').map((row) => row.ssrc));
  const producers = sfu.filter((row) => row.ev === 'producer' && row.stats.some((r) => senderSsrcs.has(r.ssrc)));
  const ids = new Set(producers.map((row) => row.id));
  const consumers = sfu.filter((row) => row.ev === 'consumer' && ids.has(row.producerId));
  const transports = new Set(consumers.map((row) => row.transport));
  const downlink = sfu.filter((row) => row.ev === 'transport' && transports.has(row.id));
  const span = windows.at(-1)?.elapsedMs ?? 0;
  return windows.map((w) => {
    const d = latest(downlink, w.after[receiver].t);
    return { ms: w.elapsedMs, bps: d?.availableOutgoingBitrate ?? null };
  }).filter((row) => row.ms <= span);
}

const report = JSON.parse(readFileSync(join(arm, 'report.json'), 'utf8'));
const cycles = report.measurements['media11.media11.cycles'].value;
const built = browser
  .filter((row) => row.phase === 'clear')
  .map((clear) => {
    const windows = browser.filter((row) => row.phase === 'recovery' && row.cycle === clear.cycle);
    return {
      cycle: clear.cycle,
      verdict: cycles.find((row) => row.cycle === clear.cycle),
      directions: [direction(clear, windows, 'A', 'B'), direction(clear, windows, 'B', 'A')],
      aToBgressEstimate: estimateTrace(clear, windows, 'B', 'A'),
    };
  });

if (compact) {
  // One line per cycle and direction: the resume verdict next to the SFU-side
  // mechanisms (probe arrival, egress estimate, consumer layer) so a slow
  // recovery can be attributed at a glance.
  for (const c of built) {
    for (const d of c.directions) {
      const est = d.windows.filter((w) => w.ms % 5000 < 1100 || w.ms <= 2000).map((w) => `${w.ms}:${w.egressEstimate ?? '?'}`).join(' ');
      const lay = d.windows.filter((w) => w.ms % 5000 < 1100 || w.ms <= 2000).map((w) => `${w.ms}:L${w.consumerLayer ?? '-'}/${w.consumerBps ?? 0}`).join(' ');
      console.log(`cycle=${c.cycle} ${d.from}->${d.to} resume=${d.confirmedAt ?? '>60000'} firstSfuProbe=${d.firstSfuProbeMs ?? '-'} browserProbeDelta=${d.browserProbeDelta} sfuProbeCount=${d.sfuProbeCount}`);
      console.log(`  egress(bps): ${est}`);
      console.log(`  layer/consumerBps: ${lay}`);
      const kf = d.keyframeTrace.filter((k) => k.on === 'consumer').slice(0, 6).map((k) => `${k.ms}ms:${k.type}:${k.direction}`).join(' ');
      console.log(`  firstConsumerKeyframes: ${kf || 'none'}`);
    }
  }
} else {
  console.log(JSON.stringify({ version: sfuVersions[0], cycles: built }, null, 2));
}
