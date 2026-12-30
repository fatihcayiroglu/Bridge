// server/lib/loginGuard.ts — guessing at one account from many addresses.
//
// The lock in captcha.ts counts per address, so somebody with a thousand addresses had a thousand times as many tries.
// This one counts per name, and for the second factor per account. It must not become a way to lock people out of their
// own account: whoever signs in from a place this account has been used from before, or has just set a new password by
// mail there, is let through and is only held by the limits of the address (captcha.isKnownDevice).
// A name nobody has is counted exactly like one that exists, so the answer says nothing about it.
//
// A try is counted before it is looked at and given back when it was right. Counted afterwards, a thousand tries sent at
// the same moment would all have found the counter empty.
import { createHash } from 'node:crypto';
import { cache } from './redisAdapter';
import { envSafeInt } from './envNumbers';

const WINDOW_SEC = envSafeInt('LOGIN_ACCOUNT_WINDOW_SEC', 15 * 60, { min: 60, max: 24 * 60 * 60 });

export interface Try {
  /** Too many before this one: it is not to be looked at, except from a known place. */
  over: boolean;
  /** The one with which the limit is reached. */
  last: boolean;
  /** Seconds until the counter starts anew. */
  secondsLeft: () => Promise<number>;
  /** It was right, and does not count. The wrong ones of others stay. */
  right: () => Promise<void>;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);
const nameKey = (username: string): string => `login:failures:${digest(username.trim().toLowerCase())}`;

async function count(key: string, most: number): Promise<Try> {
  const seen = Number(await cache.increment(key, WINDOW_SEC));
  return {
    over: seen > most,
    last: seen === most,
    secondsLeft: async () => Math.max(1, await cache.counterSecondsLeft(key)),
    right: () => cache.giveBack(key),
  };
}

const MOST_PASSWORDS = envSafeInt('LOGIN_ACCOUNT_MAX_FAILURES', 20, { min: 3, max: 100_000 });
/** Fewer than passwords: a code has six digits, and three of them are right at any moment. */
const MOST_CODES = envSafeInt('TWO_FACTOR_ACCOUNT_MAX_FAILURES', 10, { min: 3, max: 100_000 });

/** Whether too many have failed at this name lately. Asks only. */
export async function isNameUnderAttack(username: string): Promise<boolean> {
  return Number(await cache.getAuthoritative<number>(nameKey(username)) ?? 0) >= MOST_PASSWORDS;
}

export const tryPasswordOf = (username: string): Promise<Try> => count(nameKey(username), MOST_PASSWORDS);
export const tryCodeOf = (userId: string): Promise<Try> => count(`login:codes:${digest(userId)}`, MOST_CODES);
