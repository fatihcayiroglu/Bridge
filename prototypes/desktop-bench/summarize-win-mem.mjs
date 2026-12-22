// Memory and CPU of the native Windows runs from bench-win.ps1 (layout rNN-<config>/00-<config>/samples.csv).
// usage: node summarize-win-mem.mjs <run-dir>
// Idle = the last sample before scrolling starts; peak = the highest sample; CPU = process-tree CPU seconds
// over the whole run; only complete runs count.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8').replace(/^﻿/, ''));
const median = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const per = {};
for (const r of runs) {
  if (!r.complete) continue;
  const file = path.join(dir, `r${String(r.round).padStart(2, '0')}-${r.name}`, `00-${r.name}`, 'samples.csv');
  if (!fs.existsSync(file)) continue;
  const [head, ...lines] = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replaceAll('"', '').trim().split(/\r?\n/);
  const cols = head.split(',');
  const rows = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], Number(v)])));
  const before = rows.filter((x) => x.t < r.marks.scroll_start);
  const scroll = rows.filter((x) => x.t >= r.marks.scroll_start && x.t <= r.marks.scroll_end);
  const cpuScroll = scroll.length > 1 ? (scroll.at(-1).cpu100ns - scroll[0].cpu100ns) / 1e7 / ((scroll.at(-1).t - scroll[0].t) / 1000) : null;
  (per[r.name] ??= []).push({
    idleWs: before.length ? before.at(-1).workingSet / 2 ** 20 : null,
    idlePriv: before.length ? before.at(-1).privateBytes / 2 ** 20 : null,
    peakWs: Math.max(...rows.map((x) => x.workingSet)) / 2 ** 20,
    peakPriv: Math.max(...rows.map((x) => x.privateBytes)) / 2 ** 20,
    processes: Math.max(...rows.map((x) => x.processes)),
    cpuSeconds: (rows.at(-1).cpu100ns - rows[0].cpu100ns) / 1e7,
    cpuCoresWhileScrolling: cpuScroll,
  });
}
const out = {};
for (const [name, list] of Object.entries(per)) {
  out[name] = Object.fromEntries(Object.keys(list[0]).map((k) => [k, Number((median(list.map((x) => x[k])) ?? NaN).toFixed(2))]));
  out[name].runs = list.length;
}
fs.writeFileSync(path.join(dir, 'summary-mem.json'), JSON.stringify(out, null, 1));
console.table(out);
