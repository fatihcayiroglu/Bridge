import { validScenarioSelection } from './scenario-selection.mjs';
// MEDIA-11 / media lab verdicts. Keep the exit gate independent of the
// experiment runner so it can be unit-tested without root or a mediasoup worker.
const STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'INFO'];
// A scenario-level PASS is not proof that every independent safety assertion ran.
// Keep the MEDIA-11 contract explicit: both video directions and the physical
// warm-up/impairment preconditions must each be observed separately.
const REQUIRED_PASS_IDS = {
  media11: ['M11-04', 'M11-01', 'M11-02'],
  'signaling-resume': ['SIG-1-resume', 'SIG-1-leave', 'SIG-2-resume', 'SIG-2-leave'],
};

export function evaluateLabReport(results, selected) {
  const summary = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const reasons = [];
  if (!Array.isArray(results) || !Array.isArray(selected)) return { ok: false, summary, reasons: ['malformed result/selection'] };
  if (!validScenarioSelection(selected)) {
    reasons.push('no valid, allowed, distinct scenarios selected');
  }
  for (const r of results) {
    if (!r || typeof r.scenario !== 'string' || !STATUSES.includes(r.status)) {
      reasons.push('malformed result row');
      continue;
    }
    summary[r.status]++;
    if (!selected.includes(r.scenario)) reasons.push(`unexpected scenario: ${r.scenario}`);
  }
  for (const s of selected) {
    if (!results.some((r) => r?.scenario === s && r?.status === 'PASS')) reasons.push(`scenario lacks PASS: ${s}`);
  }
  for (const s of selected) {
    for (const id of REQUIRED_PASS_IDS[s] ?? []) {
      if (!results.some((r) => r?.scenario === s && r?.id === id && r?.status === 'PASS')) {
        reasons.push(`required ${s} check lacks PASS: ${id}`);
      }
    }
  }
  if (summary.FAIL) reasons.push(`${summary.FAIL} FAIL result(s)`);
  if (summary.BLOCKED) reasons.push(`${summary.BLOCKED} BLOCKED result(s)`);
  if (summary.SKIPPED) reasons.push(`${summary.SKIPPED} SKIPPED result(s)`);
  if (!summary.PASS) reasons.push('no passing checks');
  return { ok: reasons.length === 0, summary, reasons };
}

export function evaluateFingerprints(baseline, candidate) {
  const reasons = [];
  const valid = (r, label) => !!r && r.label === label && Number.isInteger(r.trials) && r.trials === 12 && r.plainTrials === 6 && r.srtpTrials === 6 &&
    Number.isInteger(r.sharedCounterTrials) && r.sharedCounterTrials >= 0 &&
    Number.isInteger(r.plainRefusedTrials) && r.plainRefusedTrials >= 0 && r.plainRefusedTrials <= 6 &&
    Number.isInteger(r.srtpRefusedTrials) && r.srtpRefusedTrials >= 0 && r.srtpRefusedTrials <= 6 &&
    Number.isInteger(r.indexTooOldWarnings) && r.indexTooOldWarnings >= 0;
  if (!valid(baseline, 'baseline')) reasons.push('baseline fingerprint missing/incomplete (need 12 trials)');
  if (!valid(candidate, 'candidate')) reasons.push('candidate fingerprint missing/incomplete (need 12 trials)');
  if (valid(baseline, 'baseline') && baseline.sharedCounterTrials === 0) reasons.push('negative control did not reproduce shared sequence defect');
  if (valid(candidate, 'candidate') && candidate.sharedCounterTrials !== 0) reasons.push('candidate shared sequence defect persists');
  if (valid(candidate, 'candidate') && (candidate.srtpRefusedTrials !== 0 || candidate.plainRefusedTrials !== 0)) {
    reasons.push('candidate failed to deliver C1 probation after C2 on one or more trials');
  }
  if (valid(candidate, 'candidate') && candidate.indexTooOldWarnings !== 0) reasons.push('candidate SRTP replay warnings persist');
  return { ok: reasons.length === 0, reasons };
}
