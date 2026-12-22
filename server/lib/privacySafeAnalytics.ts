/**
 * X-P10-H / P10-06 — privacy-safe community analytics: the aggregation rules.
 *
 * The owner-only participation view uses these rules with existing message data. Collection and
 * a retention policy for additional analytics are pending (N6).
 *
 * What it guarantees about anything it returns:
 *   · only AGGREGATES leave: a count below `k` distinct people is withheld (small-cell suppression), so a
 *     dashboard cannot single out one member;
 *   · complementary suppression: if exactly one cell of a total is withheld the total would reveal it by
 *     subtraction, so the next-smallest cell is withheld too;
 *   · time is coarsened to the day, never finer, and old buckets are dropped after the retention window;
 *   · no identifier of any kind is accepted into or returned from an aggregate (a "member id" field is a
 *     programming error and is refused).
 *
 * What it does NOT do: it adds no noise, so it is not differential privacy and makes no such claim. With
 * unbounded repeated queries over changing data, k-anonymity can be defeated; callers must keep the number
 * of published views small and fixed.
 */

export const DEFAULT_MIN_GROUP = 5;
export const MAX_RETENTION_DAYS = 400;
export const DAY_MS = 86_400_000;

export interface EventRow {
  /** Never leaves: used only to count DISTINCT people, then discarded. */
  actor: string;
  /** Epoch ms. */
  at: number;
  /** A bounded, non-identifying category such as "message" or "voice_join". */
  kind: string;
}

export interface Cell { key: string; people: number | null; events: number | null; suppressed: boolean }

const KIND = /^[a-z][a-z0-9_]{0,31}$/;

/** UTC midnight of the day containing `ms`. */
export function dayStart(ms: number): number {
  if (!Number.isFinite(ms)) throw new RangeError('invalid time');
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function assertMinGroup(k: number): void {
  if (!Number.isInteger(k) || k < 2) throw new RangeError('minimum group size must be an integer >= 2');
}

function suppressCell(key: string, people: number, events: number, k: number): Cell {
  return people >= k
    ? { key, people, events, suppressed: false }
    : { key, people: null, events: null, suppressed: true };
}

/** Seven complete UTC days, ending at the start of this Monday. */
export function previousUtcWeek(now: number): { start: number; end: number } {
  const today = dayStart(now);
  const daysSinceMonday = (new Date(today).getUTCDay() + 6) % 7;
  const end = today - daysSinceMonday * DAY_MS;
  return { start: end - 7 * DAY_MS, end };
}

/** One band per day, with the same shape for empty and suppressed cells. */
export function publishDailyParticipation(start: number, dayCounts: ReadonlyMap<number, number>) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const timestamp = start + i * DAY_MS;
    const day = new Date(timestamp).toISOString().slice(0, 10);
    const { people } = suppressCell(day, dayCounts.get(timestamp) ?? 0, 0, DEFAULT_MIN_GROUP);
    return { day, minimumPeople: people === null ? null : Math.floor(people / DEFAULT_MIN_GROUP) * DEFAULT_MIN_GROUP };
  });
  assertNoIdentifiers(days);
  return days;
}

/**
 * Groups rows by (day, kind) and reports distinct people and event counts per cell, withholding any cell with
 * fewer than `k` distinct people. Rows outside `[now - retentionDays, now]` are dropped, not reported.
 */
export function aggregateDaily(
  rows: readonly EventRow[], now: number, retentionDays: number, k: number = DEFAULT_MIN_GROUP,
): Cell[] {
  assertMinGroup(k);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) throw new RangeError('retentionDays out of range');
  const oldest = dayStart(now) - (retentionDays - 1) * DAY_MS;
  const cells = new Map<string, { people: Set<string>; events: number }>();
  for (const r of rows) {
    if (typeof r.actor !== 'string' || r.actor === '' || !Number.isFinite(r.at) || !KIND.test(r.kind)) continue;
    if (r.at < oldest || r.at > now) continue;
    const key = `${new Date(dayStart(r.at)).toISOString().slice(0, 10)}|${r.kind}`;
    let c = cells.get(key);
    if (!c) { c = { people: new Set(), events: 0 }; cells.set(key, c); }
    c.people.add(r.actor);
    c.events += 1;
  }
  return [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, c]) => suppressCell(key, c.people.size, c.events, k));
}

/**
 * Given the parts of a published total, withholds the smallest remaining part when exactly one part was
 * already withheld: otherwise `total - sum(visible)` would reveal the hidden number.
 */
export function complementarySuppress(parts: readonly Cell[]): Cell[] {
  const hidden = parts.filter((p) => p.suppressed).length;
  if (hidden !== 1) return parts.map((p) => ({ ...p }));
  let smallest = -1;
  let smallestPeople = Number.POSITIVE_INFINITY;
  parts.forEach((p, i) => {
    if (!p.suppressed && p.people !== null && (smallest < 0 || p.people < smallestPeople)) { smallest = i; smallestPeople = p.people; }
  });
  return parts.map((p, i) => (i === smallest ? { key: p.key, people: null, events: null, suppressed: true } : { ...p }));
}

/** Refuses any value that looks like it carries a personal identifier, before it can be published. */
export function assertNoIdentifiers(published: unknown): void {
  const text = JSON.stringify(published);
  if (/"(actor|userId|memberId|user_id|email|username|ip)"\s*:/i.test(text)) throw new Error('aggregate contains an identifier field');
}

/** The rows older than the retention window, which a retention job should delete. */
export function expiredBefore(now: number, retentionDays: number): number {
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) throw new RangeError('retentionDays out of range');
  return dayStart(now) - (retentionDays - 1) * DAY_MS;
}
