// server/lib/trustedSessions.ts — what a name for one of the owner's own devices may be (migration 145, D10-04-12).

export const DEVICE_NAME_MAX = 40;

/**
 * The name to keep: null for none, undefined when what was sent is no name. A name is one line of at most 40 characters,
 * with no control or invisible formatting characters, trimmed; an empty one is none.
 */
export function deviceNameOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return undefined;
  const name = value.normalize('NFC').trim();
  if (!name) return null;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name) || [...name].length > DEVICE_NAME_MAX) return undefined;
  return name;
}
