// Capture the host's before/after time as well as Chromium's own getStats
// sample time. A Node timestamp taken before awaiting Playwright is not the
// time at which Chromium measured its RTC stats.
export const MAX_BROWSER_CLOCK_SKEW_MS = 1000;

export function validBrowserSampleInterval(record, slackMs = MAX_BROWSER_CLOCK_SKEW_MS) {
  const { tNodeStart, tNode, s } = record ?? {};
  return Number.isSafeInteger(tNodeStart) && Number.isSafeInteger(tNode)
    && Number.isSafeInteger(s?.t) && tNodeStart <= tNode
    && s.t >= tNodeStart - slackMs && s.t <= tNode + slackMs;
}

// Per-peer timestamps are essential when one __mlSample() sequentially waits
// for several RTCPeerConnections: the aggregate s.t is not the time at which
// the selected video transport was measured.
export function validPeerStatsInterval(record, pc, slackMs = MAX_BROWSER_CLOCK_SKEW_MS) {
  const { tNodeStart, tNode, s } = record ?? {};
  const start = pc?.statsSampleStartMs, end = pc?.statsSampleEndMs;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && Number.isSafeInteger(tNodeStart) && Number.isSafeInteger(tNode)
    && Number.isSafeInteger(s?.t) && start <= end
    && start >= tNodeStart - slackMs && end <= tNode + slackMs
    && end <= s.t;
}

export async function collectBrowserTraceSample({ client, phase, sample, now = Date.now }) {
  const tNodeStart = now();
  let tNode;
  try {
    const s = await sample();
    tNode = now();
    const record = { ev: 'sample', client, tNodeStart, tNode, phase, s };
    if (!validBrowserSampleInterval(record)) {
      throw new Error('browser measurement timestamp outside Node collection clock bounds');
    }
    return record;
  } catch (error) {
    return { ev: 'sample-error', client, tNodeStart, tNode: tNode ?? now(), phase,
      err: String(error).slice(0, 200) };
  }
}
