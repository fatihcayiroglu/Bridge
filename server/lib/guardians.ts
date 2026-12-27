// server/lib/guardians.ts — parental controls (the age policy of the owner, 2026-12-27; migration 124).
//
//   * Only a teen asks, and only an adult (by their own declaration) can be asked: contact with a teen stays
//     theirs to start (lib/ageAssurance.ts). The link works once the adult accepts.
//   * While it works and the teen is under 18, the guardian's locks hold on the server: direct messages from
//     friends only (or stricter), and no friend suggestions. The guardian sees those settings and nothing else:
//     no messages, no friends, no communities.
//   * A guardian who accepts confirms the age as a parent would ('guardian_confirmed'); that is still not
//     verified age, and nothing reads it as such.
//   * The teen can end a link; the guardian then sees that it was ended. At 18 the locks stop by themselves.

import { ageBand, type AgeFields } from './ageAssurance';
import type { GuardianLocks } from '../db/repositories/GuardianRepository';

export type InviteRefusal = 'NOT_TEEN' | 'GUARDIAN_NOT_ADULT' | 'SELF';

export function inviteRefusal(teen: AgeFields & { _id?: unknown } | null, guardian: AgeFields & { _id?: unknown } | null, now = new Date()): InviteRefusal | null {
  if (!teen || ageBand(teen, now) !== 'teen') return 'NOT_TEEN';
  if (guardian && String(guardian._id) === String(teen._id)) return 'SELF';
  if (!guardian || ageBand(guardian, now) !== 'adult') return 'GUARDIAN_NOT_ADULT';
  return null;
}

/** Does a change of the teen's own settings go against a lock? Stricter choices always pass. */
export function lockedChange(
  change: { dmPrivacy?: unknown; friendSuggestions?: unknown },
  locks: GuardianLocks,
): 'dmPrivacy' | 'friendSuggestions' | null {
  if (locks.dmFriends && change.dmPrivacy === 'everyone') return 'dmPrivacy';
  if (locks.suggestionsOff && change.friendSuggestions === true) return 'friendSuggestions';
  return null;
}

export function parseLocks(body: unknown): GuardianLocks | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { dmFriends, suggestionsOff } = body as Record<string, unknown>;
  if (typeof dmFriends !== 'boolean' || typeof suggestionsOff !== 'boolean') return null;
  return { dmFriends, suggestionsOff };
}
