#!/usr/bin/env node
// scripts/bench/from-perfjson.mjs — turn the PERFJSON line of e2e/tests/perf-benchmark.spec.ts into a result file
// that compare.mjs reads, with the environment it ran on.
//
//   npx playwright test --project=perf 2>&1 | node scripts/bench/from-perfjson.mjs --product Bridge --browser "chromium 131" > run.json
import { readFileSync } from 'node:fs';
import { environment, workload } from './environment.mjs';

export function fromPerfJson(text, { product = 'Bridge', browser = null, database = null } = {}) {
  const line = text.split('\n').reverse().find((l) => l.includes('PERFJSON '));
  if (!line) throw new Error('no PERFJSON line in the input');
  const report = JSON.parse(line.slice(line.indexOf('PERFJSON ') + 9));
  if (!report.samples) throw new Error('the PERFJSON line has no raw samples');
  return {
    product,
    label: report.label,
    environment: environment({ browser, database }),
    // The spec's steps and iteration count are the work; the step names are part of it.
    workload: workload('bridge-perf-benchmark', { iterations: report.iterations, steps: Object.keys(report.samples).sort().join(',') }),
    samples: report.samples,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const result = fromPerfJson(readFileSync(0, 'utf8'), { product: arg('--product'), browser: arg('--browser') ?? null, database: arg('--database') ?? null });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
