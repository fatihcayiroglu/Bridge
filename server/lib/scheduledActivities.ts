/**
 * X-P10-C (migration 105) — activities a scheduled event can be for.
 *
 * Only activities the client can actually mount in a voice room are schedulable. The socket allow-list in
 * socket/handlers/activities.ts is wider (it also admits activities without a client page), and scheduling
 * one of those would advertise an event nobody can join. The CHECK in migration 105 carries the same list.
 */
export const SCHEDULED_ACTIVITY_IDS = ['watch-together', 'chess', 'draw-together'] as const;
export type ScheduledActivityId = typeof SCHEDULED_ACTIVITY_IDS[number];

const IDS: ReadonlySet<string> = new Set(SCHEDULED_ACTIVITY_IDS);

export function isScheduledActivityId(value: unknown): value is ScheduledActivityId {
  return typeof value === 'string' && IDS.has(value);
}

/** undefined = not given, null = clear, otherwise exactly one known id; anything else is refused. */
export function parseScheduledActivity(raw: unknown):
  { ok: true; value: ScheduledActivityId | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  return isScheduledActivityId(raw) ? { ok: true, value: raw } : { ok: false };
}

/**
 * Activities a NEW schedule may name: those the client host can mount today (ActivityHostPanel MOUNTABLE).
 * Watch Together stays a valid stored value but has no client mount until the owner's YouTube CSP frame-src
 * decision, so advertising it would announce an event nobody can join (conservative choice, 2026-12-03).
 */
export const SCHEDULABLE_ACTIVITY_IDS = ['chess', 'draw-together'] as const satisfies readonly ScheduledActivityId[];
const SCHEDULABLE: ReadonlySet<string> = new Set(SCHEDULABLE_ACTIVITY_IDS);

export function isSchedulableActivityId(value: unknown): boolean {
  return typeof value === 'string' && SCHEDULABLE.has(value);
}

/** Activities run inside a voice room. */
export const ACTIVITY_CHANNEL_TYPE = 'voice';
