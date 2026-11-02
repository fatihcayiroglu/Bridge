// server/lib/channelWriteFenceError.ts
// P7 D2: recognition for the statement-time channel write fence
// (migrations_pg/086, trigger messages_channel_write_fence).
//
// The preflight (lib/channelWriteExpiryGuard.ts) proves liveness BEFORE a
// write; this fence is the database's own refusal AT the insert, closing
// race where the channel expired between that proof and the INSERT.
// Clock-only expiry after INSERT is not rechecked at COMMIT. Any writer
// hitting this refusal must deny the mutation exactly like the
// preflight does — bounded CHANNEL_NOT_FOUND / 404, no existence oracle,
// nothing persisted, nothing broadcast.

/** SQLSTATE raised by the trigger. Custom class 'BR' (Bridge). */
export const CHANNEL_WRITE_FENCE_SQLSTATE = 'BR001';

/** Fixed trigger RAISE message; matched as a substring for wrapper resilience. */
export const CHANNEL_WRITE_FENCE_MESSAGE = 'BRIDGE_CHANNEL_WRITE_FENCE';

/**
 * True when an error is the fence trigger's refusal. Matches the SQLSTATE
 * primarily, and the fixed message token secondarily so a wrapped or
 * rethrown error that preserves the text is still recognised.
 */
export function isChannelWriteFenceError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === CHANNEL_WRITE_FENCE_SQLSTATE) return true;
  return typeof candidate.message === 'string'
    && candidate.message.includes(CHANNEL_WRITE_FENCE_MESSAGE);
}
