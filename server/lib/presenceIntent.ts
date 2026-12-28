// server/lib/presenceIntent.ts — what a person is open to now (D10-22-15) and when their status goes (D10-22-16).
//
// An intent is one word from a short list, never free text: it is shown beside the name to everyone who may see the
// person's status, and a list keeps it readable in every language and free of anything to moderate.

export const INTENTS = ['chat', 'play', 'voice', 'help', 'quiet'] as const;
export type Intent = typeof INTENTS[number];

/** A status may last at most this long; longer is refused, not shortened. */
export const LONGEST_STATUS_MS = 30 * 24 * 60 * 60 * 1000;

export function normalizeIntent(value: unknown): Intent | '' {
  return typeof value === 'string' && (INTENTS as readonly string[]).includes(value) ? value as Intent : '';
}

/**
 * The end of a status as asked for: null to keep it, a time to clear it then. Undefined when the ask makes no sense
 * (not a whole number, in the past, or further than 30 days away).
 */
export function statusEnd(value: unknown, now = Date.now()): number | null | undefined {
  if (value === null || value === undefined || value === 0) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  if (value <= now || value > now + LONGEST_STATUS_MS) return undefined;
  return value;
}
