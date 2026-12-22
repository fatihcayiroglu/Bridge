// Summarise one benchmark run directory. usage: node summarize.mjs <run-dir>
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const read = (file) => fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
const runs = JSON.parse(read(path.join(dir, 'runs.json')));
const quantile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (at - low);
};
const median = (values) => quantile(values, 0.5);
const round = (v, digits = 1) => (v === null ? null : Number(v.toFixed(digits)));

function samples(run) {
  const file = path.join(dir, `${String(run.round).padStart(2, '0')}-${run.name}`, 'samples.csv');
  const [header, ...rows] = read(file).trim().split(/\r?\n/).map((line) => line.split(',').map((c) => c.replace(/"/g, '')));
  return rows.map((cells) => Object.fromEntries(header.map((key, i) => [key, Number(cells[i])])));
}

// CPU as a percentage of one logical processor across the window.
const cpu = (window) => {
  if (window.length < 2) return null;
  const first = window[0];
  const last = window[window.length - 1];
  return ((last.cpu100ns - first.cpu100ns) / 10000 / (last.t - first.t)) * 100;
};

const byName = {};
for (const run of runs) {
  const entry = (byName[run.name] ??= { runs: 0, incomplete: 0, values: {}, client: new Set() });
  entry.runs += 1;
  if (!run.complete) { entry.incomplete += 1; continue; }
  entry.client.add(run.client);
  const all = samples(run);
  const { first_frame: first, scroll_start: start, scroll_end: end, done } = run.marks;
  const idle = all.filter((s) => s.t > first + 1500 && s.t < start);
  const scroll = all.filter((s) => s.t >= start && s.t <= end);
  const after = all.filter((s) => s.t > end + 1500 && s.t < done);
  const add = (key, value) => { if (value !== null && Number.isFinite(value)) (entry.values[key] ??= []).push(value); };
  add('startupMs', first - run.spawn);
  add('idlePrivateMB', median(idle.map((s) => s.privateBytes / 2 ** 20)));
  add('idleWorkingSetMB', median(idle.map((s) => s.workingSet / 2 ** 20)));
  add('peakPrivateMB', Math.max(...all.map((s) => s.privateBytes / 2 ** 20)));
  add('processes', median(idle.map((s) => s.processes)));
  add('idleCpuPct', cpu(idle));
  add('scrollCpuPct', cpu(scroll));
  add('afterCpuPct', cpu(after));
  add('fps', (run.frames.length / run.frames.reduce((a, b) => a + b, 0)) * 1000);
  add('frameP50Ms', quantile(run.frames, 0.5));
  add('frameP95Ms', quantile(run.frames, 0.95));
  add('frameP99Ms', quantile(run.frames, 0.99));
}

const summary = Object.fromEntries(Object.entries(byName).map(([name, e]) => [name, {
  runs: e.runs,
  incomplete: e.incomplete,
  client: [...e.client],
  ...Object.fromEntries(Object.entries(e.values).map(([k, v]) => [k, { p50: round(median(v)), p95: round(quantile(v, 0.95)), min: round(Math.min(...v)), max: round(Math.max(...v)), n: v.length }])),
}]));
fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);

const keys = ['startupMs', 'idlePrivateMB', 'idleWorkingSetMB', 'peakPrivateMB', 'processes', 'idleCpuPct', 'scrollCpuPct', 'fps', 'frameP50Ms', 'frameP95Ms', 'frameP99Ms'];
console.log(['metric (median of runs)', ...Object.keys(summary)].join(' | '));
for (const key of keys) console.log([key, ...Object.values(summary).map((s) => s[key]?.p50 ?? '-')].join(' | '));
console.log(['incomplete', ...Object.values(summary).map((s) => `${s.incomplete}/${s.runs}`)].join(' | '));
console.log(['client', ...Object.values(summary).map((s) => s.client.join(' '))].join(' | '));
