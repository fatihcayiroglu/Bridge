// Runner-side storage for decoded-media timelines drained before heap samples.
// Retain the same 30000-entry window as the existing browser instrumentation.
export function createTimelineAccumulator({ cap = 30000 } = {}) {
  let entries = [];
  return {
    cap,
    get size() { return entries.length; },
    append(drained) {
      if (!Array.isArray(drained)) throw new TypeError('drained timeline must be an array');
      for (const entry of drained) entries.push(entry);
      if (entries.length > cap) entries = entries.slice(entries.length - cap);
    },
    since(t = 0) { return entries.filter((entry) => entry.t >= t); },
  };
}
