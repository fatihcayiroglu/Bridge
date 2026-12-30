// server/lib/ageAssurance.ts
//
// THE AGE POLICY OF BRIDGE (owner, 2026-12-27; register D10-38-01, -02, -03, -04, -14).
//
//   * Nobody under BRIDGE_MIN_AGE has an account. The baseline is 13; an installation in a
//     place with a stricter rule sets a higher one (BRIDGE_MIN_AGE=16, and so on). It can
//     never be set lower than 13.
//   * People from the minimum age until 18 (BRIDGE_ADULT_AGE, never lower than 18) are
//     "teen": age-appropriate defaults, no unsolicited contact from adults or from people
//     whose age is not known, no channels marked for adults (nsfw).
//   * As little as possible is kept: not the birth date, only the day on which the person
//     becomes an adult (NULL once they are one), and how the age is known.
//   * A self-declaration is only that: `ageAssurance = 'self_declared'`. Nothing here, and
//     nothing that reads it, may treat it as verified age or as legal compliance. A
//     guardian who links the account raises it to 'guardian_confirmed'; 'verified' is
//     reserved for an age-assurance provider, which needs a contract (external blocker).
//   * An account made before this policy has no declaration ('undeclared'). It is asked
//     for one; meanwhile it is not treated as a teen, and teens are protected from it as
//     from an adult.

export type AgeBand = 'teen' | 'adult' | 'undeclared';
export type AgeAssurance = 'self_declared' | 'guardian_confirmed' | 'verified';

export const BASELINE_MIN_AGE = 13;
export const BASELINE_ADULT_AGE = 18;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The minimum age of this installation: never under the baseline of 13. */
export function minimumAge(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number.parseInt(String(env.BRIDGE_MIN_AGE ?? ''), 10);
  return Number.isFinite(set) && set > BASELINE_MIN_AGE ? Math.min(set, BASELINE_ADULT_AGE) : BASELINE_MIN_AGE;
}

/** The age of an adult here: never under 18. */
export function adultAge(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number.parseInt(String(env.BRIDGE_ADULT_AGE ?? ''), 10);
  return Number.isFinite(set) && set > BASELINE_ADULT_AGE ? Math.min(set, 21) : BASELINE_ADULT_AGE;
}

interface Day { y: number; m: number; d: number }

function parseDay(value: unknown): Day | null {
  if (typeof value !== 'string') return null;
  const hit = ISO_DAY.exec(value.trim());
  if (!hit) return null;
  const [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return { y, m, d };
}

function today(now: Date): Day {
  return { y: now.getUTCFullYear(), m: now.getUTCMonth() + 1, d: now.getUTCDate() };
}

const iso = (day: Day): string =>
  `${String(day.y).padStart(4, '0')}-${String(day.m).padStart(2, '0')}-${String(day.d).padStart(2, '0')}`;

/** The day on which somebody born on `birth` turns `years` (29 February counts from 1 March). */
function birthday(birth: Day, years: number): Day {
  const y = birth.y + years;
  if (birth.m === 2 && birth.d === 29 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) return { y, m: 3, d: 1 };
  return { y, m: birth.m, d: birth.d };
}

const before = (a: Day, b: Day): boolean => iso(a) < iso(b);

export type Declaration =
  | { ok: true; band: 'teen' | 'adult'; adultOn: string | null }
  | { ok: false; code: 'AGE_INVALID' | 'AGE_TOO_YOUNG' };

/**
 * What a declared birth date means today. The birth date itself is not returned: only the
 * day the person becomes an adult, and only while they are not one yet.
 */
export function declare(birthDate: unknown, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): Declaration {
  const birth = parseDay(birthDate);
  const day = today(now);
  if (!birth || !before(birth, day) || birth.y < day.y - 130) return { ok: false, code: 'AGE_INVALID' };
  if (before(day, birthday(birth, minimumAge(env)))) return { ok: false, code: 'AGE_TOO_YOUNG' };
  const adult = birthday(birth, adultAge(env));
  return before(day, adult) ? { ok: true, band: 'teen', adultOn: iso(adult) } : { ok: true, band: 'adult', adultOn: null };
}

export interface AgeFields {
  adultOn?: unknown;
  ageAssurance?: unknown;
}

export function assuranceOf(row: AgeFields | null | undefined): AgeAssurance | null {
  const value = row?.ageAssurance;
  return value === 'self_declared' || value === 'guardian_confirmed' || value === 'verified' ? value : null;
}

/** Where a person stands today. A teen becomes an adult on their day without anything being written. */
export function ageBand(row: AgeFields | null | undefined, now: Date = new Date()): AgeBand {
  if (!assuranceOf(row)) return 'undeclared';
  const adultOn = parseDay(row?.adultOn);
  if (row?.adultOn != null && !adultOn) return 'teen'; // a damaged value fails towards protection
  return adultOn && before(today(now), adultOn) ? 'teen' : 'adult';
}

/** The defaults an account of a teen starts with. */
export const TEEN_DEFAULTS = Object.freeze({
  dmPrivacy: 'friends' as const,
  friendSuggestions: false,
});

/**
 * May `sender` start contact (a new conversation, a friend request) with `recipient`?
 * Only a teen is protected here: an adult, or a person whose age is not known, cannot reach
 * a teen who has not made them a friend; the teen can still ask them. Teens can reach each
 * other within the teen's own privacy choices, which are checked elsewhere.
 */
export function mayStartContact(
  sender: AgeFields | null | undefined,
  recipient: AgeFields | null | undefined,
  context: { friends: boolean },
  now: Date = new Date(),
): boolean {
  if (ageBand(recipient, now) !== 'teen') return true;
  if (context.friends) return true;
  return ageBand(sender, now) === 'teen';
}
