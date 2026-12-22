// A passing media scenario is not a completed experiment until its lab has
// shut down. These functions deliberately keep exceptions out of reports:
// cleanup errors may contain process arguments, credentials or local paths.
import { evaluateLabReport } from './acceptance-gates.mjs';

export async function timedOutcome(action, timeoutMs) {
  if (typeof action !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('action and positive integer deadline required');
  }
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(action).then(
        () => ({ ok: true }),
        () => ({ ok: false, reason: 'error' }),
      ),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Best effort across all resources, but never silently accept a failed step. */
export async function cleanupSteps(steps, { timeoutMs = 15_000 } = {}) {
  if (!Array.isArray(steps)) throw new TypeError('cleanup steps must be an array');
  const failures = [];
  for (const step of steps) {
    if (!step || typeof step.name !== 'string' || !/^[a-z0-9:-]+$/.test(step.name)) {
      throw new TypeError('cleanup step requires safe name');
    }
    const outcome = await timedOutcome(step.run, timeoutMs);
    if (!outcome.ok) failures.push({ step: step.name, reason: outcome.reason });
  }
  return { ok: failures.length === 0, failures };
}

/** Final verdict is computed only AFTER teardown settles or times out. */
export async function finalizeLabRun(results, selected, teardown, { timeoutMs = 60_000 } = {}) {
  const outcome = await timedOutcome(teardown, timeoutMs);
  const rows = [...results];
  if (!outcome.ok) {
    rows.push({
      scenario: 'lab', id: 'lab:teardown', name: 'lab teardown', status: 'FAIL',
      detail: outcome.reason === 'timeout' ? 'lab teardown exceeded deadline' : 'lab teardown failed',
    });
  }
  return {
    results: rows,
    teardown: { status: outcome.ok ? 'PASS' : 'FAIL', ...(outcome.reason ? { reason: outcome.reason } : {}) },
    verdict: evaluateLabReport(rows, selected),
  };
}
