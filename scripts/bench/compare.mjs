#!/usr/bin/env node
// scripts/bench/compare.mjs — compare two measurement files, and say only what the evidence supports (directive 43).
//
//   node scripts/bench/compare.mjs before.json after.json
//
// A result file is { product, environment, workload, samples: { step: [ms, ...] } } (environment.mjs). The rules:
//   * Different workloads are not compared at all (equivalent workloads).
//   * On different machines, or a different browser or database, only each run's own numbers are given, with the
//     difference in environment; no "faster" or "slower" (documented hardware, reproducible measurements).
//   * On the same machine, a step is called faster or slower only when the difference is outside what the runs'
//     own spread allows (a Mann-Whitney U test at p < 0.05 and at least 5 samples each), else "no clear difference".
//   * Between two products the same rules hold; one is never called better overall, only step by step, and only
//     where both measured the step (do not claim superiority without comparable evidence).
import { readFileSync } from 'node:fs';
import { sameEnvironment } from './environment.mjs';

const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

/** Two-sided Mann-Whitney U with the normal approximation and tie correction; returns p. */
export function mannWhitney(a, b) {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array(all.length);
  let tie = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j += 1;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[k] = r;
    const t = j - i + 1; tie += t ** 3 - t;
    i = j + 1;
  }
  const n1 = a.length, n2 = b.length, n = n1 + n2;
  const r1 = all.reduce((sum, x, i) => (x.g === 0 ? sum + ranks[i] : sum), 0);
  const u = r1 - (n1 * (n1 + 1)) / 2;
  const mean = (n1 * n2) / 2;
  const sd = Math.sqrt(((n1 * n2) / 12) * ((n + 1) - tie / (n * (n - 1))));
  if (sd === 0) return 1;
  const z = (Math.abs(u - mean) - 0.5) / sd;
  // Two-sided p from the normal tail (Abramowitz-Stegun 7.1.26).
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-((z / Math.SQRT2) ** 2));
  return Math.max(0, Math.min(1, 1 - erf));
}

export function compare(before, after, { alpha = 0.05, minSamples = 5 } = {}) {
  if (before?.workload?.fingerprint == null || before.workload.fingerprint !== after?.workload?.fingerprint) {
    return { comparable: false, reason: 'different_workload', steps: [] };
  }
  const differs = sameEnvironment(before.environment, after.environment);
  const steps = [];
  for (const step of Object.keys(before.samples ?? {}).sort()) {
    const a = before.samples[step], b = after.samples?.[step];
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) { steps.push({ step, verdict: 'not_measured_in_both' }); continue; }
    const entry = { step, before: { n: a.length, p50: quantile(a, 0.5), p95: quantile(a, 0.95) }, after: { n: b.length, p50: quantile(b, 0.5), p95: quantile(b, 0.95) } };
    if (differs.length > 0) { steps.push({ ...entry, verdict: 'different_environment' }); continue; }
    if (a.length < minSamples || b.length < minSamples) { steps.push({ ...entry, verdict: 'too_few_samples' }); continue; }
    const p = mannWhitney(a, b);
    const verdict = p >= alpha ? 'no_clear_difference' : entry.after.p50 < entry.before.p50 ? 'faster' : 'slower';
    steps.push({ ...entry, p: Number(p.toFixed(4)), verdict });
  }
  return { comparable: differs.length === 0, environmentDiffers: differs, steps };
}

function words(result, before, after) {
  if (result.reason === 'different_workload') return 'These runs did different work, so they are not compared.';
  const lines = [];
  const who = (r) => r.product ?? r.label ?? 'run';
  if (result.environmentDiffers.length) lines.push(`Different environment (${result.environmentDiffers.join(', ')}): numbers are shown side by side, not compared.`);
  for (const s of result.steps) {
    if (s.verdict === 'not_measured_in_both') { lines.push(`${s.step}: not measured in both.`); continue; }
    const tail = s.verdict === 'faster' ? `${who(after)} faster (p=${s.p})` : s.verdict === 'slower' ? `${who(after)} slower (p=${s.p})`
      : s.verdict === 'no_clear_difference' ? `no clear difference (p=${s.p})` : s.verdict === 'too_few_samples' ? 'too few samples to say' : 'not compared';
    lines.push(`${s.step}: ${who(before)} p50 ${s.before.p50} ms, ${who(after)} p50 ${s.after.p50} ms; ${tail}.`);
  }
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , first, second] = process.argv;
  if (!first || !second) { console.error('usage: compare.mjs before.json after.json'); process.exit(2); }
  const before = JSON.parse(readFileSync(first, 'utf8'));
  const after = JSON.parse(readFileSync(second, 'utf8'));
  const result = compare(before, after);
  process.stdout.write(`${words(result, before, after)}\n`);
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
