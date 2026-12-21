// Long-session stability from run-benchmark-linux.mjs runs with a long BENCH_SCROLL_S.
// usage: node summarize-long.mjs <run-dir>
// Per configuration (median over complete runs): PSS and RSS in the first 10 s of scrolling and in the last 10 s,
// the growth between them, a least-squares slope of PSS over the whole scroll (MB per minute), frame-time
// p50/p99 and dropped frames for the first and last minute, and CPU while scrolling.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
const q = (v, p) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const median = (v) => q(v.filter((x) => x !== null && Number.isFinite(x)), 0.5);
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const byName = {};
for (const r of runs) {
  const file = path.join(dir, `${String(r.round).padStart(2, '0')}-${r.name}`, 'samples.csv');
  const entry = { complete: r.complete };
  if (r.complete && fs.existsSync(file)) {
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
    // The list workload scrolls; the chat workload (native long sessions) streams messages.
    const s0 = r.marks.scroll_start ?? r.marks.stream_start, s1 = r.marks.scroll_end ?? r.marks.stream_end;
    const scroll = rows.filter((x) => x[0] >= s0 && x[0] <= s1);
    const first = scroll.filter((x) => x[0] < s0 + 10_000), last = scroll.filter((x) => x[0] > s1 - 10_000);
    const mb = (x, i) => x[i] / 2 ** 20;
    // Slope of PSS against minutes since the scroll started.
    const xs = scroll.map((x) => (x[0] - s0) / 60_000), ys = scroll.map((x) => mb(x, 3));
    const mx = mean(xs), my = mean(ys);
    const slope = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    // Frame intervals, split into the first and last minute by cumulative time.
    let t = 0; const early = [], late = [];
    const total = r.frames.reduce((a, b) => a + b, 0);
    for (const f of r.frames) { t += f; if (t <= 60_000) early.push(f); if (t >= total - 60_000) late.push(f); }
    Object.assign(entry, {
      pssStart: mean(first.map((x) => mb(x, 3))), pssEnd: mean(last.map((x) => mb(x, 3))),
      rssStart: mean(first.map((x) => mb(x, 2))), rssEnd: mean(last.map((x) => mb(x, 2))),
      pssSlopeMBperMin: slope,
      cpuPct: scroll.length > 1 ? (100 * (scroll.at(-1)[4] - scroll[0][4]) / 1e7) / ((scroll.at(-1)[0] - scroll[0][0]) / 1000) : null,
      p50First: q(early, 0.5), p99First: q(early, 0.99), p50Last: q(late, 0.5), p99Last: q(late, 0.99),
      droppedFirstPct: early.length ? (100 * early.filter((f) => f > 25).length) / early.length : null,
      droppedLastPct: late.length ? (100 * late.filter((f) => f > 25).length) / late.length : null,
      minutes: total / 60_000,
    });
  }
  (byName[r.name] ??= []).push(entry);
}
const out = {};
for (const [name, list] of Object.entries(byName)) {
  const ok = list.filter((e) => e.pssStart !== undefined);
  const col = (k) => { const v = median(ok.map((e) => e[k])); return v === null ? null : Number(v.toFixed(2)); };
  out[name] = {
    complete: `${ok.length}/${list.length}`, minutes: col('minutes'),
    pssStartMB: col('pssStart'), pssEndMB: col('pssEnd'), pssGrowthMB: Number((median(ok.map((e) => e.pssEnd - e.pssStart)) ?? NaN).toFixed(2)),
    rssStartMB: col('rssStart'), rssEndMB: col('rssEnd'), pssSlopeMBperMin: col('pssSlopeMBperMin'),
    maxSlopeMBperMin: ok.length ? Number(Math.max(...ok.map((e) => e.pssSlopeMBperMin)).toFixed(2)) : null,
    cpuPct: col('cpuPct'), p50FirstMin: col('p50First'), p99FirstMin: col('p99First'), p50LastMin: col('p50Last'), p99LastMin: col('p99Last'),
    droppedFirstPct: col('droppedFirstPct'), droppedLastPct: col('droppedLastPct'),
  };
}
fs.writeFileSync(path.join(dir, 'summary-long.json'), JSON.stringify(out, null, 1));
console.table(out);
