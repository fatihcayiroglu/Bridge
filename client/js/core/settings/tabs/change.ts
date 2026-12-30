// client/js/core/settings/tabs/change.ts — something about how the account is opened is different now. What a part said before
// that may not be true any more: "add a passkey first" beside the passkey, "link sent" beside the address that is verified.
import { untrack } from 'svelte';

/** Who made it: a part of the page, or `elsewhere` for another tab, device or mail. */
export interface Change { by: 'password' | 'passkeys' | 'two_factor' | 'email' | 'sessions' | 'elsewhere'; at: number }

/** For an effect of a part: forget what was said, unless it is about this very change. */
export function forgetOn(change: Change | null, own: Change['by'], forget: () => void): void {
  if (change && change.by !== own) untrack(forget);
}
