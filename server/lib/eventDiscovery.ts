// server/lib/eventDiscovery.ts — events found across communities in Discover (D10-14-02).
//
// Only what anyone who joins the community would see on its event list, and less:
//   · only communities that asked to be listed in Discover, with members, where the viewer is not banned;
//   · only events for the whole community, or for a channel that everyone in it may see (checked with the same
//     permission resolver as a member with no role: a channel kept for a role never shows its events here);
//   · only the next occurrence that has not been cancelled, from now to DISCOVER_EVENTS_DAYS ahead;
//   · never the place, the cover picture, the channel, who made it or who is going: the title, the words, the times,
//     the activity and how many said they would come.
// The order is the time of the next occurrence. Nothing is ranked by what the viewer did (D10-14-11).

import type { DiscoverableEventRow } from '../db/repositories/ServerEventRepository';

export const DISCOVER_EVENTS_DAYS = 60;
export const DISCOVER_EVENTS_DEFAULT = 30;
export const DISCOVER_EVENTS_MAX = 100;
/** Candidates read before the channel check; more than a page so that private ones taken out still leave a page. */
export const DISCOVER_EVENTS_SCAN = 400;

export interface EventCommunity {
  _id: string;
  name: string;
  iconUrl: string | null;
  category: string;
  memberCount: number;
}

export interface DiscoveredEvent {
  id: string;
  title: string;
  description: string;
  startsAt: string;
  endsAt: string | null;
  recurring: boolean;
  activity: string | null;
  going: number;
  community: EventCommunity;
  /** The viewer is already in the community. */
  member: boolean;
}

const iso = (d: Date | string): string => new Date(d).toISOString();

/** The next occurrence with its own end: an occurrence lasts as long as the first one. */
export function discoveredEvent(row: DiscoverableEventRow, community: EventCommunity, member: boolean): DiscoveredEvent {
  const next = new Date(row.next_occurrence_at);
  const length = row.ends_at ? new Date(row.ends_at).getTime() - new Date(row.starts_at).getTime() : null;
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? '',
    startsAt: iso(next),
    endsAt: length !== null && length > 0 ? iso(new Date(next.getTime() + length)) : null,
    recurring: Boolean(row.recurrence_freq),
    activity: row.activity ?? null,
    going: Number(row.rsvp_count) || 0,
    community,
    member,
  };
}

/** A page size from the query string: the default when absent, null when it is not a positive integer. */
export function eventsLimitOf(v: unknown): number | null {
  if (v === undefined) return DISCOVER_EVENTS_DEFAULT;
  if (typeof v !== 'string' || !/^\d{1,4}$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 ? Math.min(n, DISCOVER_EVENTS_MAX) : null;
}
