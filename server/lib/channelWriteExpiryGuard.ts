/**
 * P7 D2: authoritative write preflight for channel content mutations.
 *
 * The read surfaces (message history, search, saved, inbox) already re-check
 * PostgreSQL on every channel-content access. This module gives the WRITE
 * surfaces — message create/edit/react/pin, thread replies, scheduled dispatch
 * — the SAME single expiry policy: one tenant-scoped statement reading the
 * channel row, the durable tombstone and the database clock together
 * (lib/channelReadExpiryGuard.ts). There is deliberately NO second expiry
 * implementation here; the name differs by surface, the policy does not.
 *
 * Result semantics:
 *   'live'         — the channel is a permanent or active channel for this
 *                    tenant and has no tombstone. Writes may proceed.
 *   'denied'       — missing, expired, tombstoned, malformed or mismatched
 *                    channel state. Callers must refuse the mutation exactly
 *                    as a missing channel (404 / CHANNEL_NOT_FOUND): no
 *                    existence oracle, no partial write.
 *   'unverifiable' — PostgreSQL could not be consulted (no pool outside tests,
 *                    or the query failed). Callers must fail closed with a
 *                    retryable refusal (503), never write into a channel whose
 *                    liveness cannot be proven.
 *
 * The preflight is not transaction-scoped around the later write: a channel
 * can still expire in the window between this check and the INSERT. That
 * residual race is documented in docs/P7_D2_MESSAGE_WRITE_FENCE.md and is
 * bounded by the same acknowledgement the read preflight accepts; closing it
 * needs row locks in the expiry claim/cleanup state machine, which is still
 * unimplemented (issue #321).
 */
import db from '../db/loader';
import { classifyChannelExpiryWithTombstone } from './channelExpiry';
import { channelLiveForMessageRead } from './channelReadExpiryGuard';

export type ChannelWritePreflight = 'live' | 'denied' | 'unverifiable';

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

/**
 * Affirmative liveness proof for a channel content write. Never trusts the
 * 60s channel cache, the first-page message cache or the client clock.
 */
export async function preflightChannelWrite(
  channelId: unknown,
  serverId: unknown,
): Promise<ChannelWritePreflight> {
  if (!validId(channelId) || !validId(serverId)) return 'denied';

  if (db._pool) {
    try {
      return (await channelLiveForMessageRead(db._pool, channelId, serverId)) ? 'live' : 'denied';
    } catch {
      // The HTTP/socket boundary must fail closed, including on cache hits.
      return 'unverifiable';
    }
  }

  if (process.env.NODE_ENV !== 'test') return 'unverifiable';

  // Unit-test store: no pool and no tombstone table. Classify the STORED
  // channel record — the record itself is the only durable evidence there.
  // A missing record is denied: unlike list surfaces (which treat an
  // unrecorded legacy channel as permanent), a write must be provably live.
  // Any malformed expiry metadata fails closed inside the classifier.
  try {
    const record = await db.channels.findOne({ _id: channelId, serverId });
    if (!record) return 'denied';
    return classifyChannelExpiryWithTombstone(record, null, Date.now()).accessible
      ? 'live'
      : 'denied';
  } catch {
    return 'denied';
  }
}

// Reads and writes share the same authoritative channel/tenant/tombstone/clock
// policy. A read-named alias avoids a second classifier or cache-based policy.
export const preflightChannelRead = preflightChannelWrite;
