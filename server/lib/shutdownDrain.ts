// server/lib/shutdownDrain.ts
//
// In-flight work that MUST finish before shared dependencies (Redis) are closed
// during a graceful shutdown: socket disconnect cleanup releases voice-room
// membership, presence and the shared WS connection lease in Redis. Socket.IO /
// EventEmitter do not await async listeners, so without tracking that work
// races the dependency teardown and leaves stale shared state behind
// (measured: MEDIA-11 lab, "Redis authoritative cache unavailable" on every SIGTERM).
//
// The drain itself is unbounded on purpose: the caller's forced-exit timer
// (lib/gracefulShutdown.ts, 10 s) remains the single upper bound.

const inflight = new Set<Promise<unknown>>();

/** Register work that shutdown must await. Returns the original promise unchanged. */
export function trackShutdownWork<T>(work: Promise<T>): Promise<T> {
  inflight.add(work);
  const settle = (): void => { inflight.delete(work); };
  // The tracking branch must never create an unhandled rejection of its own;
  // the caller still observes the original promise (and its rejection).
  work.then(settle, settle);
  return work;
}

/** Resolve once every tracked item (including ones added while draining) has settled. */
export async function drainShutdownWork(): Promise<void> {
  while (inflight.size > 0) {
    await Promise.allSettled([...inflight]);
  }
}

export function pendingShutdownWork(): number {
  return inflight.size;
}
