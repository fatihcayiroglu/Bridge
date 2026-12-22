// The official plan is independent of the scenario runner and its diagnostic filters.
export const REQUIRED_IMPAIRMENT_PROFILES = Object.freeze([
  'baseline', 'latency-low-20ms', 'latency-moderate-75ms', 'latency-high-200ms',
  'jitter-low-30±5ms', 'jitter-moderate-50±20ms', 'jitter-severe-100±60ms',
  'loss-1%', 'loss-3%', 'loss-5%', 'loss-10%', 'loss-20%', 'burst-loss-GE',
  'bw-comfortable-2000k', 'bw-constrained-500k', 'bw-severe-150k', 'bw-extreme-64k',
  'latency+jitter-100±30ms', 'latency+loss-100ms+5%', 'loss+bw-5%+500k',
]);

const mild = new Set([
  'baseline', 'latency-low-20ms', 'latency-moderate-75ms', 'jitter-low-30±5ms',
  'loss-1%', 'loss-3%', 'bw-comfortable-2000k',
]);
const requiredChecks = ['IMP-02', 'IMP-03', 'IMP-04', ...[2, 5, 10, 20, 40].map(seconds => `IMP-INT-${seconds}s`)];
const prefix = 'impair.profile.';
const isPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;

export function impairmentEvidenceErrors(results, measurements) {
  const reasons = [];
  const checks = Array.isArray(results) ? results : [];
  for (const id of requiredChecks) {
    if (!checks.some(row => row?.scenario === 'impair' && row.id === id && row.status === 'PASS')) {
      reasons.push(`required impair check lacks PASS: ${id}`);
    }
  }
  const observed = Object.keys(measurements ?? {}).filter(key => key.startsWith(prefix))
    .map(key => key.slice(prefix.length));
  if (observed.length !== REQUIRED_IMPAIRMENT_PROFILES.length) {
    reasons.push(`impair requires ${REQUIRED_IMPAIRMENT_PROFILES.length} measured profiles, observed ${observed.length}`);
  }
  for (const profile of REQUIRED_IMPAIRMENT_PROFILES) {
    const row = measurements?.[`${prefix}${profile}`]?.value;
    const audio = [row?.downlink_AtoB, row?.uplink_BtoA];
    if (row?.profile !== profile || !audio.every(side => isPercent(side?.toneAudiblePct) && isPercent(side?.concealedPct))) {
      reasons.push(`impair profile missing valid bidirectional audio evidence: ${profile}`);
      continue;
    }
    if (mild.has(profile) && !audio.every(side => side.toneAudiblePct >= 95 && side.concealedPct <= 5)) {
      reasons.push(`impair mild-profile audio failed: ${profile}`);
    }
    if (profile === 'bw-severe-150k' && row.downlink_AtoB.toneAudiblePct < 90) {
      reasons.push(`impair severe-profile audio failed: ${profile}`);
    }
  }
  return reasons;
}
