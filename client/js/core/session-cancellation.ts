// client/js/core/session-cancellation.ts
//
// P7 — measured on 143/143 instrumented lab page loads: `startApp()` (fresh login AND session restore)
// advances apiFetch's auth generation, and apiFetch then replaces any in-flight response with a synthetic
// `409 {"error":"AUTH_SESSION_CHANGED"}` so a previous account's data can never reach the next account.
// That fence is correct and stays. But consumers reported the cancellation as a real failure:
// `[ApiError] 409 error_conflict` (no URL — the Response was synthesized) and "Members could not be
// loaded." for a perfectly valid, same-account session.
//
// A cancellation is not a failure. Consumers must be able to recognise THIS client's cancellation without
// trusting a response body (a server can send the same JSON). Same pattern as apiFetch's
// `confirmedAccountDeletions`: a client-owned, per-Response marker no server can forge.

const cancellations = new WeakSet<object>();

/** Called by apiFetch for every response it synthesizes because the auth session changed mid-request. */
export function markSessionChangeCancellation<T extends object>(response: T): T {
  cancellations.add(response);
  return response;
}

/** True only for a response apiFetch itself cancelled because the auth session changed. */
export function isSessionChangeCancellation(response: unknown): boolean {
  return typeof response === 'object' && response !== null && cancellations.has(response);
}
