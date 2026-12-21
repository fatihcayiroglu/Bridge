// Summary of interactive Windows runs made by run-win-matrix.ps1 (layout <dir>/<phase>/<config>/rNN/00-<tag>/).
// usage: node summarize-win.mjs <dir> [phase]   -> prints compact tables and writes <dir>/summary-win.json
// Per run: startup (spawn -> first_frame), frame intervals (fps, p50/p95/p99, dropped = interval > 1.5 x median),
// idle memory (last sample before the active phase), peak memory and CPU while active, total CPU, process count,
// and for the chat workload: channel switch, delivery time of streamed messages, messages shown, key-to-frame
// latency (frame time minus injection time, paired in order; upper bound, includes injection overhead).
// Per configuration: completed/total, then the median of the per-run values with [min-max] across runs.
// Incomplete runs are counted and listed, never dropped silently.
import fs from 'node:fs';
import path from 'node:path';

const [root, only] = process.argv.slice(2);
const read = (f) => fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
const nums = (s) => (s ? String(s).split(',').filter(Boolean).map(Number).filter(Number.isFinite) : []);
const q = (v, p) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const fin = (v) => v.filter((x) => x !== null && Number.isFinite(x));
const r1 = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

function samples(file) {
  if (!fs.existsSync(file)) return [];
  const [head, ...lines] = read(file).replaceAll('"', '').trim().split(/\r?\n/);
  if (!head) return [];
  const cols = head.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], Number(v)])));
}

function perRun(runDir, run) {
  const tagDir = fs.readdirSync(runDir).find((d) => d.startsWith('00-'));
  const base = path.join(runDir, tagDir || '');
  const rows = samples(path.join(base, 'samples.csv'));
  const m = run.marks || {};
  const info = run.info || {};
  const stderr = fs.existsSync(path.join(base, 'stderr.txt')) ? read(path.join(base, 'stderr.txt')) : '';
  const renderer = [info.renderer, info.gpu_compositing ? 'gpu_compositing ' + info.gpu_compositing.split(' ')[0] : null,
    ...(stderr.match(/Using GPU: [^\r\n]+|AdapterInfo[^\r\n]{0,160}|adapter[^\r\n]{0,120}|panicked[^\r\n]{0,160}/g) || []).slice(0, 2)]
    .filter(Boolean).join(' | ');
  const a0 = m.scroll_start ?? m.stream_start; const a1 = m.scroll_end ?? m.stream_end;
  const before = rows.filter((x) => a0 && x.t < a0);
  const active = rows.filter((x) => a0 && x.t >= a0 && x.t <= a1);
  const f = (run.frames || []).map(Number);
  const med = q(f, 0.5);
  const keysShown = nums(info.keys); const inj = (run.injected || []).map(Number);
  const keyLat = keysShown.length && keysShown.length <= inj.length ? keysShown.map((t, i) => t - inj[i]) : [];
  return {
    complete: !!run.complete, timedOut: !!run.timedOut, renderer,
    startup: m.first_frame ? m.first_frame - run.spawn : null,
    fps: f.length ? 1000 / (f.reduce((a, b) => a + b, 0) / f.length) : null,
    p50: q(f, 0.5), p95: q(f, 0.95), p99: q(f, 0.99),
    dropped: f.length ? (100 * f.filter((x) => x > 1.5 * med).length) / f.length : null,
    idleWs: before.length ? before.at(-1).workingSet / 2 ** 20 : null,
    idlePriv: before.length ? before.at(-1).privateBytes / 2 ** 20 : null,
    peakWs: rows.length ? Math.max(...rows.map((x) => x.workingSet)) / 2 ** 20 : null,
    activeCores: active.length > 1 ? (active.at(-1).cpu100ns - active[0].cpu100ns) / 1e7 / ((active.at(-1).t - active[0].t) / 1000) : null,
    cpuSeconds: rows.length > 1 ? (rows.at(-1).cpu100ns - rows[0].cpu100ns) / 1e7 : null,
    processes: rows.length ? Math.max(...rows.map((x) => x.processes)) : null,
    switchMs: q(nums(info.switch), 0.5),
    deliverP50: q(nums(info.deliver), 0.5), deliverP95: q(nums(info.deliver), 0.95), shown: info.deliver !== undefined ? nums(info.deliver).length : null,
    keysArrived: info.keys !== undefined ? keysShown.length : null, keyP50: q(keyLat, 0.5), keyP95: q(keyLat, 0.95),
  };
}

const out = {};
for (const phase of fs.readdirSync(root).filter((p) => fs.statSync(path.join(root, p)).isDirectory() && (!only || p === only))) {
  out[phase] = {};
  for (const config of fs.readdirSync(path.join(root, phase)).sort()) {
    const cdir = path.join(root, phase, config);
    if (!fs.statSync(cdir).isDirectory()) continue;
    const list = [];
    for (const rd of fs.readdirSync(cdir).filter((d) => /^r\d+$/.test(d)).sort()) {
      const rj = path.join(cdir, rd, 'runs.json');
      if (!fs.existsSync(rj)) { list.push({ complete: false, missing: true, round: rd }); continue; }
      const runs = [].concat(JSON.parse(read(rj)));
      for (const run of runs) list.push({ round: rd, ...perRun(path.join(cdir, rd), run) });
    }
    const ok = list.filter((x) => x.complete);
    const agg = {};
    for (const k of ['startup', 'fps', 'p50', 'p95', 'p99', 'dropped', 'idleWs', 'idlePriv', 'peakWs', 'activeCores', 'cpuSeconds', 'processes', 'switchMs', 'deliverP50', 'deliverP95', 'shown', 'keysArrived', 'keyP50', 'keyP95']) {
      const v = fin(ok.map((x) => x[k]));
      if (v.length) agg[k] = { median: r1(q(v, 0.5), 2), min: r1(Math.min(...v), 2), max: r1(Math.max(...v), 2), n: v.length };
    }
    const renderers = [...new Set(list.map((x) => x.renderer).filter(Boolean))];
    out[phase][config] = { total: list.length, complete: ok.length, incompleteRounds: list.filter((x) => !x.complete).map((x) => x.round), renderers, agg, runs: list };
  }
}
fs.writeFileSync(path.join(root, only ? `summary-win-${only}.json` : 'summary-win.json'), JSON.stringify(out, null, 1));
const cell = (a, k, d = 0) => (a[k] ? `${r1(a[k].median, d)}` : '-');
for (const [phase, configs] of Object.entries(out)) {
  console.log(`## ${phase}`);
  for (const [name, c] of Object.entries(configs)) {
    const a = c.agg;
    console.log(`${name} ${c.complete}/${c.total} start=${cell(a, 'startup')} fps=${cell(a, 'fps', 1)} p99=${cell(a, 'p99', 1)} drop%=${cell(a, 'dropped', 1)} idleWS=${cell(a, 'idleWs')} idlePriv=${cell(a, 'idlePriv')} peakWS=${cell(a, 'peakWs')} cores=${cell(a, 'activeCores', 2)} cpuS=${cell(a, 'cpuSeconds', 1)} procs=${cell(a, 'processes')}` +
      (a.switchMs || a.deliverP50 || a.keysArrived ? ` switch=${cell(a, 'switchMs')} deliv=${cell(a, 'deliverP50')}/${cell(a, 'deliverP95')} shown=${cell(a, 'shown')} keys=${cell(a, 'keysArrived')} key=${cell(a, 'keyP50')}/${cell(a, 'keyP95')}` : ''));
  }
}
