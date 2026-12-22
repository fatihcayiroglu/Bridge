// Per configuration: GPU evidence and frame pacing for one run directory.
// usage: node summarize-gpu.mjs <run-dir> <gpu.csv> [nvidia-luid] [amd-luid] [warp-luid]
// GPU columns come from gpu-sampler.ps1 (Windows counters, 1 s resolution). WSL apps render through the
// host driver, so the GPU figures are whole-adapter values during the scroll phase, with one app running.
import fs from 'node:fs';
import path from 'node:path';

const [dir, gpuCsv, nvLuid = '0x00000000_0x00012def', amdLuid = '0x00000000_0x00010e2b', warpLuid = '0x00000000_0x00012d76'] = process.argv.slice(2);
// Windows PowerShell writes UTF-8 with a byte-order mark.
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8').replace(/^﻿/, ''));
const gpu = fs.existsSync(gpuCsv ?? '')
  ? fs.readFileSync(gpuCsv, 'utf8').trim().split(/\r?\n/).slice(1).map((l) => {
    const [t, luid, util3d, ded, shared, nvW, nvU, , other] = l.split(',');
    return { t: Number(t), luid, util3d: Number(util3d), ded: Number(ded), shared: Number(shared), nvW: Number(nvW), nvU: Number(nvU), other: Number(other ?? 0) };
  })
  : [];
const q = (v, p) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); const i = (s.length - 1) * p; const lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const r1 = (v) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(1)));

const by = {};
for (const run of runs) {
  const e = (by[run.name] ??= { runs: 0, complete: 0, renderer: new Set(), compositing: new Set(), v: {} });
  e.runs += 1;
  if (run.info?.renderer) e.renderer.add(run.info.renderer);
  if (run.info?.gpu_compositing) {
    const c = run.info.gpu_compositing.split(' ')[0];
    e.compositing.add(c);
    if (c !== 'enabled') e.fallbacks = (e.fallbacks ?? 0) + 1;
  }
  if (!run.complete) continue;
  e.complete += 1;
  const add = (k, x) => { if (x !== null && Number.isFinite(x)) (e.v[k] ??= []).push(x); };
  const f = run.frames;
  add('fps', (f.length / f.reduce((a, b) => a + b, 0)) * 1000);
  add('p50', q(f, 0.5)); add('p95', q(f, 0.95)); add('p99', q(f, 0.99));
  // A frame interval over 1.5 display periods (60 Hz) means at least one refresh was missed.
  add('droppedPct', (f.filter((x) => x > 25).length / f.length) * 100);
  const { scroll_start: a, scroll_end: b, first_frame: ff } = run.marks;
  const inScroll = gpu.filter((g) => g.t >= a && g.t <= b);
  const before = gpu.filter((g) => g.t >= run.spawn - 4000 && g.t < run.spawn);
  for (const [label, luid] of [['nv', nvLuid], ['amd', amdLuid], ['warp', warpLuid]]) {
    add(`${label}3d`, mean(inScroll.filter((g) => g.luid === luid).map((g) => g.util3d)));
    add(`${label}Other`, mean(inScroll.filter((g) => g.luid === luid).map((g) => g.other)));
    const base = mean(before.filter((g) => g.luid === luid).map((g) => g.ded));
    const peak = Math.max(...inScroll.filter((g) => g.luid === luid).map((g) => g.ded));
    if (base !== null && Number.isFinite(peak)) add(`${label}VramDeltaMB`, peak - base);
  }
  add('nvPowerW', mean([...new Map(inScroll.map((g) => [g.t, g.nvW])).values()]));
  add('startupMs', ff - run.spawn);
}
const out = {};
for (const [name, e] of Object.entries(by)) {
  out[name] = { runs: e.runs, complete: e.complete, softwareFallbacks: e.fallbacks ?? 0, renderer: [...e.renderer], gpuCompositing: [...e.compositing] };
  for (const [k, v] of Object.entries(e.v)) out[name][k] = { p50: r1(q(v, 0.5)), p95: r1(q(v, 0.95)), n: v.length };
}
fs.writeFileSync(path.join(dir, 'summary-gpu.json'), `${JSON.stringify(out, null, 1)}\n`);
const cols = ['complete', 'startupMs', 'fps', 'p50', 'p95', 'p99', 'droppedPct', 'nv3d', 'nvOther', 'amd3d', 'amdOther', 'warp3d', 'nvVramDeltaMB', 'amdVramDeltaMB', 'nvPowerW'];
console.log(['config', ...cols].join(' | '));
for (const [name, s] of Object.entries(out)) console.log([name, ...cols.map((c) => (c === 'complete' ? `${s.complete}/${s.runs}` : s[c]?.p50 ?? '-'))].join(' | '));
for (const [name, s] of Object.entries(out)) if (s.renderer.length || s.gpuCompositing.length) console.log(`${name}: renderer=${s.renderer.join(';')} gpu_compositing=${s.gpuCompositing.join(';')} software_fallback_runs=${s.softwareFallbacks}`);
