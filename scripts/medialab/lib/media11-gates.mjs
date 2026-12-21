// Fail-closed MEDIA-11 evidence: every cycle is a unique attempt with
// its own measured warm-up, impairment duration/rate, and two-way recovery.
// Scenario PASS rows are not sufficient without independently assessed data.
export function assessMedia11(rows, cycles, resumeLimitMs, { congestionKbps, squeezeMs } = {}) {
  const planValid = Number.isInteger(cycles) && cycles > 0 && cycles <= 100 &&
    Number.isFinite(resumeLimitMs) && resumeLimitMs > 0 && resumeLimitMs <= 60_000 &&
    Number.isFinite(congestionKbps) && congestionKbps > 0 &&
    Number.isFinite(squeezeMs) && squeezeMs > 0 && squeezeMs <= 300_000;
  const complete = planValid && Array.isArray(rows) && rows.length === cycles &&
    rows.every((r, i) => r && r.cycle === i + 1 &&
      Number.isFinite(r.warmMs) && r.warmMs > 0 &&
      r.impairmentObserved === true &&
      Number.isFinite(r.squeezeReceiverKbps) && r.squeezeReceiverKbps >= 0 &&
      r.squeezeReceiverKbps <= congestionKbps * 2 &&
      Number.isFinite(r.squeezeElapsedMs) && r.squeezeElapsedMs >= squeezeMs);
  const resumed = (v) => Number.isFinite(v) && v >= 0 && v <= resumeLimitMs;
  return {
    complete: Boolean(complete),
    aToB: Boolean(complete && rows.every((r) => resumed(r.resumeAtoB))),
    bToA: Boolean(complete && rows.every((r) => resumed(r.resumeBtoA))),
  };
}

// MEDIA-11 recovery is a liveness assertion: an RTP stats object first
// appearing after congestion may already have historical framesDecoded.
// Only matching per-consumer counter increases across two observations count.
export function hasConfirmedVideo(rate) {
  return Number.isFinite(rate?.confirmedVideoFps) && rate.confirmedVideoFps >= 1 &&
    Array.isArray(rate.confirmedVideoInRes) && rate.confirmedVideoInRes.length > 0;
}

export function hasConfirmedFullVideo(rate) {
  return hasConfirmedVideo(rate) && Array.isArray(rate.confirmedVideoInRes) &&
    rate.confirmedVideoInRes.includes('640x480');
}
