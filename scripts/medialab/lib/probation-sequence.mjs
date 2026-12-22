// Reproducer-only analysis: classify observed RTP sequence gaps by whether
// they precede or follow the start of the second consumer's construction.
// This is an indicator for the shared-state hypothesis, not proof of causation.
export function sequencePhaseStats(packets, c2StartedAtMs) {
  if (!Array.isArray(packets) || !Number.isFinite(c2StartedAtMs) || c2StartedAtMs < 0) {
    throw new TypeError('valid observed RTP packets and C2 construction timestamp required');
  }
  let previousTime = -1;
  for (const p of packets) {
    if (!p || !Number.isFinite(p.t) || p.t < 0 || p.t < previousTime ||
        !Number.isInteger(p.seq) || p.seq < 0 || p.seq > 65535) {
      throw new Error('invalid or unordered RTP packet evidence');
    }
    previousTime = p.t;
  }
  const beforeC2 = packets.filter((p) => p.t < c2StartedAtMs).length;
  const afterC2 = packets.length - beforeC2;
  let nonContiguous = 0;
  let preC2NonContiguous = 0;
  let postC2NonContiguous = 0;
  const firstJumps = [];
  for (let i = 1; i < packets.length; i++) {
    const prev = packets[i - 1];
    const current = packets[i];
    const delta = (current.seq - prev.seq + 65536) % 65536;
    if (delta === 1) continue; // normal progression, including 65535 -> 0
    nonContiguous++;
    if (current.t < c2StartedAtMs) preC2NonContiguous++;
    else postC2NonContiguous++;
    if (firstJumps.length < 6) firstJumps.push({t: current.t, from: prev.seq, to: current.seq,
      delta: delta > 32768 ? delta - 65536 : delta});
  }
  return {probes: packets.length, beforeC2, afterC2, nonContiguous,
    preC2NonContiguous, postC2NonContiguous, firstJumps};
}
