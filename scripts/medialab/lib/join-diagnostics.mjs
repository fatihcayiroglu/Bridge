// scripts/medialab/lib/join-diagnostics.mjs
//
// A voice join that never enables `#vc-mute` used to surface only as a bare
// Playwright timeout, with none of the client's own state. Intermittent join
// failures (for example TURN-09 on 2026-12-02) were then undiagnosable after
// the fact. This builds the error the lab reports instead: the original
// message, the client's UI state and the SFU/RTC console lines logged since
// the click. Diagnostics only: the pass/fail criterion is unchanged.
//
// `consoleExcerpt` is shared with other failure details (IMP-INT recovery,
// 2026-12-02 impair-r3: the report then held only ICE state changes).

export const JOIN_CONSOLE_LINES = 12;

/**
 * The last `max` captured console lines at or after `since`, each relative to `since`
 * and truncated to 200 characters.
 * @param {Array<{t:number,type:string,text:string}>|undefined} console
 * @param {number} since wall-clock ms; non-finite means "everything"
 * @param {number} [max]
 * @returns {string[]}
 */
export function consoleExcerpt(console, since, max = JOIN_CONSOLE_LINES) {
  const from = Number.isFinite(since) ? since : 0;
  return (console ?? [])
    .filter((m) => m && m.t >= from)
    .slice(-max)
    .map((m) => `+${m.t - from}ms ${m.type}: ${String(m.text).slice(0, 200)}`);
}

/** `label (n): a | b` or `label (0): none`. */
export function formatExcerpt(label, lines) {
  return `${label} (${lines.length}): ${lines.length ? lines.join(' | ') : 'none'}`;
}

/**
 * @param {unknown} cause original failure (Playwright timeout or other)
 * @param {{ label?: string, clickedAt: number, console?: Array<{t:number,type:string,text:string}>, ui?: unknown, uiError?: unknown }} ctx
 * @returns {Error}
 */
export function joinTimeoutError(cause, ctx) {
  const reason = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
  const lines = consoleExcerpt(ctx.console, ctx.clickedAt);
  const ui = ctx.uiError !== undefined
    ? `unavailable (${ctx.uiError instanceof Error ? ctx.uiError.message.split('\n')[0] : String(ctx.uiError)})`
    : JSON.stringify(ctx.ui ?? null);
  const err = new Error(
    `voice join${ctx.label ? ` (${ctx.label})` : ''} did not complete: ${reason}; ui ${ui}; ` +
    formatExcerpt('console since click', lines),
  );
  err.cause = cause;
  return err;
}
