/**
 * X-P10-C — event recurrence: a deliberately small rule, the same one stored in server_events (migration 099):
 * every day / week / month, a fixed number of occurrences (2..52). No open-ended series. Single occurrences can be
 * cancelled (migration 101): their 0-based indexes are stored in server_events.recurrence_skips; at least one
 * occurrence always remains. "Next" and "last" occurrence everywhere mean the next / last one NOT cancelled.
 *
 * All repeats are anchored in UTC. Month steps clamp to the last day of the target month
 * from the original day (Jan 31 → Feb 28/29 → Mar 31).
 */

export type RecurrenceFreq = 'daily' | 'weekly' | 'monthly';
export const RECURRENCE_FREQS: readonly RecurrenceFreq[] = ['daily', 'weekly', 'monthly'];
export const MIN_OCCURRENCES = 2;
export const MAX_OCCURRENCES = 52;

export interface Recurrence { freq: RecurrenceFreq; count: number }

export function isRecurrence(value: unknown): value is Recurrence {
  const r = value as Partial<Recurrence> | null;
  return Boolean(r) && RECURRENCE_FREQS.includes(r!.freq as RecurrenceFreq)
    && Number.isSafeInteger(r!.count) && (r!.count as number) >= MIN_OCCURRENCES && (r!.count as number) <= MAX_OCCURRENCES;
}

/** The recurrence stored on a row, or null (also null for a half-set or invalid pair). */
export function rowRecurrence(row: { recurrence_freq?: unknown; recurrence_count?: unknown }): Recurrence | null {
  const candidate = { freq: row.recurrence_freq, count: Number(row.recurrence_count) };
  return isRecurrence(candidate) ? candidate : null;
}

/** Start of occurrence `n` (0-based), in UTC. */
export function occurrenceStart(start: Date, freq: RecurrenceFreq, n: number): Date {
  if (freq === 'daily') return new Date(start.getTime() + n * 86_400_000);
  if (freq === 'weekly') return new Date(start.getTime() + n * 7 * 86_400_000);
  const endOfMonth = new Date(start);
  endOfMonth.setUTCMonth(start.getUTCMonth() + n + 1, 0);
  endOfMonth.setUTCDate(Math.min(start.getUTCDate(), endOfMonth.getUTCDate()));
  return endOfMonth;
}

/** The first non-cancelled occurrence starting at or after `now`, or null when the series is over. */
export function nextOccurrence(start: Date, rec: Recurrence | null, now: Date, skips: readonly number[] = []): Date | null {
  if (!rec) return start.getTime() >= now.getTime() ? start : null;
  for (let n = 0; n < rec.count; n += 1) {
    if (skips.includes(n)) continue;
    const at = occurrenceStart(start, rec.freq, n);
    if (at.getTime() >= now.getTime()) return at;
  }
  return null;
}

/** Cancelled occurrence indexes stored on a row: a sorted, de-duplicated list of valid indexes (invalid → []). */
export function rowSkips(row: { recurrence_skips?: unknown }, rec: Recurrence | null): number[] {
  if (!rec || !Array.isArray(row.recurrence_skips)) return [];
  const valid = row.recurrence_skips.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0 && n < rec.count);
  return [...new Set(valid)].sort((a, b) => a - b);
}

/**
 * The index of the occurrence of `rec` that starts exactly at `at`, or null. Used to turn the date a client shows
 * into the stored index, so a client never has to know the arithmetic.
 */
export function occurrenceIndexAt(start: Date, rec: Recurrence, at: Date): number | null {
  for (let n = 0; n < rec.count; n += 1) {
    if (occurrenceStart(start, rec.freq, n).getTime() === at.getTime()) return n;
  }
  return null;
}

/** RFC 5545 RRULE value, e.g. "FREQ=WEEKLY;COUNT=6". */
export function rrule(rec: Recurrence & { freq: 'daily' | 'weekly' }): string {
  return `FREQ=${rec.freq.toUpperCase()};COUNT=${rec.count}`;
}

/** `index` is an internal SQL expression, never user input. Arithmetic stays in UTC in every DB session. */
export function occurrenceStartSql(index: string): string {
  return `(((e.starts_at AT TIME ZONE 'UTC') + (${index}) *
    (CASE e.recurrence_freq WHEN 'daily' THEN interval '1 day' WHEN 'weekly' THEN interval '1 week'
       WHEN 'monthly' THEN interval '1 month' ELSE interval '0' END)) AT TIME ZONE 'UTC')`;
}

/** SQL: is occurrence `index` of `e` cancelled? FALSE (never NULL) when nothing is cancelled. */
export function skippedSql(index: string): string {
  return `(e.recurrence_skips IS NOT NULL AND (${index}) = ANY (e.recurrence_skips))`;
}

/**
 * SQL expression for the start of the LAST non-cancelled occurrence of `e` (same arithmetic as occurrenceStart).
 * Rows without cancellations (all rows before migration 101 and most after) take the old O(1) expression; the
 * migration-101 CHECK guarantees at least one occurrence remains, so the max() below is never NULL.
 */
export const LAST_OCCURRENCE_SQL = `(CASE WHEN e.recurrence_skips IS NULL
    THEN ${occurrenceStartSql('COALESCE(e.recurrence_count, 1) - 1')}
    ELSE ${occurrenceStartSql(`(SELECT max(g_last.n) FROM generate_series(0, COALESCE(e.recurrence_count, 1) - 1) AS g_last(n)
                                WHERE NOT ${skippedSql('g_last.n')})`)} END)`;
