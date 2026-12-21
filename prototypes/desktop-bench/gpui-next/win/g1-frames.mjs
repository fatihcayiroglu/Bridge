// G1: summarises the fork's frame-phase timings (frames.csv, GPUI_FRAME_STATS) and the per-thread CPU split
// (threads.csv) of a g1-matrix.ps1 result directory (layout <dir>/<phase>/<config>/rNN/).
// usage: node g1-frames.mjs <dir>   -> compact lines on stdout, full numbers in <dir>/summary-g1-frames.json
// Frames: dirty frames ('d') only, the first 10 dropped (startup, atlas warm-up). Per run: median and p95 of each
// phase in microseconds and the median primitive counts. Per configuration: median of the per-run medians.
// Threads: CPU milliseconds per thread-start module between the first and last sample of the run
// (threads that exit between samples are under-counted; the totals are cross-checked against samples.csv).
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
const q = (v, p) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const med = (v) => q(v.filter((x) => x != null), 0.5);
const cols = ['build_us', 'render_us', 'encode_us', 'present_us', 'gpu_wait_us', 'quads', 'mono', 'poly', 'paths', 'shadows', 'underlines', 'batches', 'clear_us', 'shadow_us', 'quad_us', 'path_us', 'underline_us', 'mono_us', 'poly_us', 'surface_us'];

function frames(file) {
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter((l) => !l.startsWith('t_ms'));
  const rows = lines.map((l) => l.split(',')).filter((r) => r[1] === 'd').slice(10);
  const out = { dirty: rows.length, represent: lines.filter((l) => l.split(',')[1] === 'p').length };
  cols.forEach((c, i) => {
    const v = rows.map((r) => Number(r[i + 2])).filter(Number.isFinite);
    out[c] = { p50: q(v, 0.5), p95: q(v, 0.95) };
  });
  return out;
}
function threads(file) {
  const rows = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
  const byTid = new Map();
  for (const [ms, tid, mod, cpu] of rows) {
    const t = byTid.get(tid) ?? { mod, first: Number(cpu), last: Number(cpu) };
    t.last = Number(cpu);
    byTid.set(tid, t);
  }
  const byMod = {};
  for (const t of byTid.values()) byMod[t.mod] = (byMod[t.mod] ?? 0) + (t.last - t.first);
  return { threads: byTid.size, cpuMsByModule: byMod };
}

const summary = {};
for (const phase of fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory())) {
  for (const config of fs.readdirSync(path.join(root, phase))) {
    const cdir = path.join(root, phase, config);
    if (!fs.statSync(cdir).isDirectory()) continue;
    const runs = [];
    for (const r of fs.readdirSync(cdir).sort()) {
      const rdir = path.join(cdir, r);
      const run = { run: r };
      if (fs.existsSync(path.join(rdir, 'frames.csv'))) run.frames = frames(path.join(rdir, 'frames.csv'));
      if (fs.existsSync(path.join(rdir, 'threads.csv'))) run.threads = threads(path.join(rdir, 'threads.csv'));
      runs.push(run);
    }
    const withFrames = runs.filter((r) => r.frames);
    const agg = {};
    for (const c of cols) agg[c] = med(withFrames.map((r) => r.frames[c].p50));
    for (const c of ['build_us', 'render_us', 'present_us', 'gpu_wait_us']) agg[c + '_p95'] = med(withFrames.map((r) => r.frames[c].p95));
    agg.dirty = med(withFrames.map((r) => r.frames.dirty));
    agg.represent = med(withFrames.map((r) => r.frames.represent));
    const mods = {};
    for (const r of runs.filter((x) => x.threads)) for (const [m, v] of Object.entries(r.threads.cpuMsByModule)) (mods[m] ??= []).push(v);
    const modMed = Object.fromEntries(Object.entries(mods).map(([m, v]) => [m, med(v)]).sort((a, b) => b[1] - a[1]));
    summary[`${phase}/${config}`] = { runs: runs.length, agg, cpuMsByModule: modMed, perRun: runs };
    if (withFrames.length) {
      console.log(`${phase}/${config} n=${withFrames.length} dirty=${agg.dirty} re=${agg.represent} build=${agg.build_us}/${agg.build_us_p95} render=${agg.render_us}/${agg.render_us_p95} enc=${agg.encode_us} present=${agg.present_us}/${agg.present_us_p95} gpu=${agg.gpu_wait_us}/${agg.gpu_wait_us_p95} q=${agg.quads} mono=${agg.mono} poly=${agg.poly} paths=${agg.paths} sh=${agg.shadows} batches=${agg.batches} | clear=${agg.clear_us} quad=${agg.quad_us} mono=${agg.mono_us} path=${agg.path_us} under=${agg.underline_us} poly=${agg.poly_us}`);
    }
    if (Object.keys(modMed).length) console.log(`  cpuMs ${Object.entries(modMed).slice(0, 6).map(([m, v]) => `${m}=${v}`).join(' ')}`);
  }
}
fs.writeFileSync(path.join(root, 'summary-g1-frames.json'), JSON.stringify(summary, null, 1));
