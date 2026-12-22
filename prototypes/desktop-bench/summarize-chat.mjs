// Summary of the chat workload (runs.json from run-benchmark-linux.mjs with BENCH_MODE=chat).
// usage: node summarize-chat.mjs <run-dir> [gpu.csv]
// Per configuration (median over runs, with the spread): startup, channel-switch time, delivery time of
// streamed messages, frame-time percentiles and dropped frames while streaming, key-to-frame latency,
// peak RSS and process-tree CPU. With gpu.csv, the Windows GPU counters per adapter (see summarize-gpu.mjs).
import fs from 'node:fs';
import path from 'node:path';

const [dir, gpuCsv] = process.argv.slice(2);
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
const nums = (s) => (s ? String(s).split(',').filter(Boolean).map(Number).filter(Number.isFinite) : []);
const q = (values, p) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
};
const median = (values) => q(values.filter((v) => v !== null && Number.isFinite(v)), 0.5);
const round = (v, d = 1) => (v === null || v === undefined ? null : Number(v.toFixed(d)));

let gpu = null;
if (gpuCsv && fs.existsSync(gpuCsv)) {
  const [head, ...lines] = fs.readFileSync(gpuCsv, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/);
  const cols = head.split(',');
  gpu = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], cols[i] === 'luid' ? v : Number(v)])));
}
const LUID = { nv: '12def', amd: '10e2b', warp: '12d76' };

const byName = new Map();
for (const r of runs) {
  if (!byName.has(r.name)) byName.set(r.name, []);
  byName.get(r.name).push(r);
}
const result = {};
for (const [name, list] of byName) {
  const per = list.map((r) => {
    const dirName = path.join(dir, `${String(r.round).padStart(2, '0')}-${name}`);
    let peakRss = null, cpuS = null, idleRss = null;
    const samplesFile = path.join(dirName, 'samples.csv');
    if (fs.existsSync(samplesFile)) {
      const rows = fs.readFileSync(samplesFile, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
      if (rows.length) {
        peakRss = Math.max(...rows.map((x) => x[2])) / 2 ** 20;
        cpuS = (rows.at(-1)[4] - rows[0][4]) / 1e7;
        // Idle: the last sample before the channel switches start (3 s after the first frame).
        const before = rows.filter((x) => r.marks.first_frame && x[0] < r.marks.first_frame + 2900);
        if (before.length) idleRss = before.at(-1)[2] / 2 ** 20;
      }
    }
    const keys = nums(r.info?.keys);
    const injected = nums(r.info?.inject_end);
    const injectedStart = nums(r.info?.inject_start);
    // Each shown key against the latest injection that started before it (keys are 100 ms apart and can be
    // shown before xdotool has exited). This includes xdotool's own start-up and focus round trip, the same
    // for every toolkit; injectMs reports that cost.
    const keyLatency = keys.map((t) => { const prior = injectedStart.filter((x) => x <= t); return prior.length ? t - prior.at(-1) : null; }).filter((v) => v !== null);
    const injectMs = injected.map((e, i) => e - injectedStart[i]).filter(Number.isFinite);
    const keyLatencyFromStart = keyLatency;
    const frames = r.frames ?? [];
    let gpuStats = null;
    if (gpu && r.marks.stream_start && r.marks.stream_end) {
      const window = gpu.filter((g) => g.t >= r.marks.stream_start && g.t <= r.marks.stream_end);
      const pick = (id, key) => { const v = window.filter((g) => g.luid.includes(id)).map((g) => g[key]); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
      gpuStats = { nv3d: pick(LUID.nv, 'util3d'), amd3d: pick(LUID.amd, 'util3d'), warp3d: pick(LUID.warp, 'util3d') };
    }
    return {
      complete: r.complete,
      startup: r.marks.first_frame ? r.marks.first_frame - r.spawn : null,
      switch: median(nums(r.info?.switch)),
      deliverP50: q(nums(r.info?.deliver), 0.5), deliverP95: q(nums(r.info?.deliver), 0.95),
      delivered: nums(r.info?.deliver).length,
      fps: frames.length ? 1000 / (frames.reduce((a, b) => a + b, 0) / frames.length) : null,
      p50: q(frames, 0.5), p95: q(frames, 0.95), p99: q(frames, 0.99),
      dropped: frames.length ? (100 * frames.filter((f) => f > 25).length) / frames.length : null,
      keysShown: keys.length, keyP50: q(keyLatency, 0.5), keyP95: q(keyLatency, 0.95), keyFromStartP50: q(keyLatencyFromStart, 0.5),
      injectP50: q(injectMs, 0.5),
      idleRss, peakRss, cpuS, gpu: gpuStats, renderer: r.info?.renderer, compositing: r.info?.gpu_compositing,
    };
  });
  const ok = per.filter((p) => p.complete);
  const col = (k) => median(ok.map((p) => p[k]));
  const spread = (k) => { const v = ok.map((p) => p[k]).filter((x) => x !== null && Number.isFinite(x)); return v.length ? [round(Math.min(...v)), round(Math.max(...v))] : null; };
  result[name] = {
    runs: list.length, complete: ok.length,
    startupMs: round(col('startup'), 0), startupRange: spread('startup'),
    switchMs: round(col('switch')), deliverP50Ms: round(col('deliverP50')), deliverP95Ms: round(col('deliverP95')), delivered: col('delivered'),
    fps: round(col('fps')), frameP50: round(col('p50')), frameP95: round(col('p95')), frameP99: round(col('p99')), droppedPct: round(col('dropped')),
    keysShown: col('keysShown'), keyP50Ms: round(col('keyP50')), keyP95Ms: round(col('keyP95')), injectToolMs: round(col('injectP50')),
    // Key latency pooled over every shown key of every complete run (runs with few keys still count).
    keyPooledP50Ms: round(q(list.filter((r) => r.complete).flatMap((r) => { const s = nums(r.info?.inject_start); return nums(r.info?.keys).map((t) => { const p = s.filter((x) => x <= t); return p.length ? t - p.at(-1) : null; }).filter((v) => v !== null); }), 0.5)),
    keyPooledP95Ms: round(q(list.filter((r) => r.complete).flatMap((r) => { const s = nums(r.info?.inject_start); return nums(r.info?.keys).map((t) => { const p = s.filter((x) => x <= t); return p.length ? t - p.at(-1) : null; }).filter((v) => v !== null); }), 0.95)),
    keysShownTotal: list.filter((r) => r.complete).reduce((a, r) => a + nums(r.info?.keys).length, 0),
    idleRssMB: round(col('idleRss'), 0), peakRssMB: round(col('peakRss'), 0), cpuSeconds: round(col('cpuS'), 2),
    nv3dPct: round(median(ok.map((p) => p.gpu?.nv3d ?? null))), amd3dPct: round(median(ok.map((p) => p.gpu?.amd3d ?? null))), warp3dPct: round(median(ok.map((p) => p.gpu?.warp3d ?? null))),
    softwareCompositingRuns: per.filter((p) => p.compositing && !p.compositing.startsWith('enabled')).length,
  };
}
const outFile = path.join(dir, 'summary-chat.json');
fs.writeFileSync(outFile, JSON.stringify(result, null, 1));
console.table(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, {
  ok: `${v.complete}/${v.runs}`, start: v.startupMs, sw: v.switchMs, dlv50: v.deliverP50Ms, dlv95: v.deliverP95Ms, fps: v.fps, p99: v.frameP99, drop: v.droppedPct,
  keys: v.keysShownTotal, key50: v.keyPooledP50Ms, key95: v.keyPooledP95Ms, xdo: v.injectToolMs, idleMB: v.idleRssMB, peakMB: v.peakRssMB, cpu: v.cpuSeconds, nv: v.nv3dPct, amd: v.amd3dPct,
}])));
