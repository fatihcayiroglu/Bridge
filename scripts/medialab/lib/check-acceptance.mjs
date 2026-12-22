#!/usr/bin/env node
// Validate an on-disk media-lab report, or a pair of fingerprint JSON results.
// The shell acceptance chain must fail if any expected check is missing.
import fs from 'node:fs';
import { evaluateLabReport, evaluateFingerprints } from './acceptance-gates.mjs';
import { impairmentEvidenceErrors } from './impairment-gates.mjs';
import { assessMedia11 } from './media11-gates.mjs';

function main(args) {
  if (args[0] === 'report') {
    const [, filename, requested] = args;
    if (!filename || !requested) throw new Error('usage: check-acceptance.mjs report REPORT.json scenario1,scenario2 [MEDIA11_CYCLES RESUME_LIMIT_MS CONGESTION_KBPS SQUEEZE_MS]');
    const doc = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const expected = requested.split(',').map((x) => x.trim());
    const v = evaluateLabReport(doc.results, expected);
    // Bind the report to the exact requested run, not merely to a plausible
    // PASS row transplanted from a different scenario's report.
    if (!Array.isArray(doc.selected) || doc.selected.length !== expected.length ||
        doc.selected.some((s, i) => s !== expected[i])) {
      v.ok = false; v.reasons.push('recorded scenario selection differs from requested scenarios');
    }
    if (!doc.summary || Object.keys(v.summary).some((s) => doc.summary[s] !== v.summary[s])) {
      v.ok = false; v.reasons.push('recorded summary differs from actual results');
    }
    if (!doc.teardown || doc.teardown.status !== 'PASS' || doc.teardown.reason !== undefined) {
      v.ok = false; v.reasons.push('lab teardown PASS evidence missing or invalid');
    }
    if (expected.includes('impair')) {
      const reasons = impairmentEvidenceErrors(doc.results, doc.measurements);
      if (reasons.length) {
        v.ok = false; v.reasons.push(...reasons);
      }
    }
    // A reported M11 PASS without the underlying two-direction cycle samples
    // is insufficient: independently re-assess the real measured rows.
    if (expected.includes('media11')) {
      const [cycleText, limitText, kbpsText, squeezeText] = args.slice(3, 7);
      const cycles = Number(cycleText);
      const resumeLimitMs = Number(limitText);
      const congestionKbps = Number(kbpsText);
      const squeezeMs = Number(squeezeText);
      if ([cycleText, limitText, kbpsText, squeezeText].some((v) => v === undefined || v === '') ||
          !Number.isInteger(cycles) || cycles < 1 || cycles > 100 ||
          !Number.isFinite(resumeLimitMs) || resumeLimitMs <= 0 || resumeLimitMs > 60_000 ||
          !Number.isFinite(congestionKbps) || congestionKbps <= 0 ||
          !Number.isFinite(squeezeMs) || squeezeMs <= 0 || squeezeMs > 300_000) {
        v.ok = false; v.reasons.push('MEDIA-11 requires an explicit valid four-parameter independent acceptance plan');
      } else {
        const recordedPlan = doc.measurements?.['media11.media11.plan']?.value;
        if (!recordedPlan || recordedPlan.cycles !== cycles || recordedPlan.resumeLimitMs !== resumeLimitMs ||
            recordedPlan.congestionKbps !== congestionKbps || recordedPlan.squeezeMs !== squeezeMs) {
          v.ok = false; v.reasons.push('MEDIA-11 recorded impairment/recovery plan differs from acceptance target');
        }
        const samples = doc.measurements?.['media11.media11.cycles']?.value;
        const evidence = assessMedia11(samples, cycles, resumeLimitMs, { congestionKbps, squeezeMs });
        if (!evidence.complete || !evidence.aToB || !evidence.bToA) {
          v.ok = false; v.reasons.push('MEDIA-11 unique cycles do not prove measured impairment and two-way recovery');
        }
      }
    }
    if (!doc.verdict || doc.verdict.ok !== v.ok) {
      v.ok = false; v.reasons.push('recorded verdict missing or differs from computed verdict');
    }
    return v;
  }
  if (args[0] === 'fingerprints') {
    const [_, baseline, candidate] = args;
    if (!baseline || !candidate) throw new Error('usage: check-acceptance.mjs fingerprints BASELINE.json CANDIDATE.json');
    return evaluateFingerprints(JSON.parse(fs.readFileSync(baseline, 'utf8')), JSON.parse(fs.readFileSync(candidate, 'utf8')));
  }
  throw new Error('mode must be report or fingerprints');
}

try {
  const verdict = main(process.argv.slice(2));
  console.log(JSON.stringify(verdict));
  if (!verdict.ok) process.exitCode = 1;
} catch (error) {
  console.error(`BLOCKED: ${error.message}`);
  process.exitCode = 2;
}
