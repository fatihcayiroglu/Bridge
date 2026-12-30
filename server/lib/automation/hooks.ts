// server/lib/automation/hooks.ts — where people's events reach the workflows (runtime.ts), loaded only when one fires.
// The message, reaction and join paths import this file, not runtime.ts: runtime.ts pulls in the repositories, the
// cache and the content policy, which those paths (and their tests) must not load just by being imported.
type Runtime = typeof import('./runtime');

function runtime(): Runtime | null {
  try {
    // Workflows live in PostgreSQL (migration 127). The in-memory store of the unit tests has none, so no event is
    // passed on there; the runtime has its own tests (tests/automation-runtime.test.ts).
    const db = (require('../../db/loader') as { default?: { _pool?: unknown } }).default;
    if (!db?._pool) return null;
    return require('./runtime') as Runtime;
  } catch {
    return null;
  }
}

export async function onMessageCreated(m: Parameters<Runtime['onMessageCreated']>[0]): Promise<void> {
  await runtime()?.onMessageCreated(m);
}

export async function onMemberJoined(m: Parameters<Runtime['onMemberJoined']>[0]): Promise<void> {
  await runtime()?.onMemberJoined(m);
}

export async function onReactionAdded(r: Parameters<Runtime['onReactionAdded']>[0]): Promise<void> {
  await runtime()?.onReactionAdded(r);
}
