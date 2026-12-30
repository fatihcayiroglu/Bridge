// server/lib/creatorDiscovery.ts — who may be found as a creator in Discover, and what is shown of them (D10-14-03).
//
// Nobody is listed unless they asked. A listing shows only what the person already shows to everyone: their creator
// facet (lib/profileFacets.ts) while its audience is "everyone", their name and picture, and the communities they own
// that are themselves listed in Discover. No other facet, no field with a narrower audience, nothing of their activity.
//
// What keeps a person out, whatever they asked:
//   · no creator facet, or one that not everyone may see (taking it away, or narrowing it, takes them out at once);
//   · a teen (lib/ageAssurance.ts): a list of young people for anyone to browse is what the age policy prevents;
//   · staff took the listing out (creatorHeldAt); only staff put it back;
//   · either of the two blocked the other: neither sees the other in the list.
//
// The order is the newest listing first. Nothing is ranked by follows, views or time spent (D10-14-11).

import { storedFacets, type Facet } from './profileFacets';
import { ageBand, type AgeFields } from './ageAssurance';

export const CREATORS_PAGE_MAX = 50;
export const CREATORS_PAGE_DEFAULT = 24;
export const QUERY_MAX = 80;

export interface CreatorRow extends AgeFields {
  _id: string;
  username: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  avatarColor?: string | null;
  facets?: unknown;
  creatorListedAt?: number | string | null;
  creatorHeldAt?: number | string | null;
}

export type Refusal = 'NO_CREATOR_FACET' | 'CREATOR_FACET_NOT_PUBLIC' | 'TEEN' | 'HELD';

/** The creator facet everyone may see, or why there is none to list. */
export function publicCreatorFacet(row: Pick<CreatorRow, 'facets'>): { ok: true; facet: Facet } | { ok: false; why: Refusal } {
  const facet = storedFacets(row.facets).creator;
  if (!facet) return { ok: false, why: 'NO_CREATOR_FACET' };
  if (facet.audience !== 'everyone') return { ok: false, why: 'CREATOR_FACET_NOT_PUBLIC' };
  return { ok: true, facet };
}

/** Whether the person may be listed now, and if not, the first reason. */
export function mayBeListed(row: CreatorRow, now: Date = new Date()): { ok: true; facet: Facet } | { ok: false; why: Refusal } {
  if (row.creatorHeldAt !== null && row.creatorHeldAt !== undefined) return { ok: false, why: 'HELD' };
  if (ageBand(row, now) === 'teen') return { ok: false, why: 'TEEN' };
  return publicCreatorFacet(row);
}

export interface CreatorCommunity { _id: string; name: string; iconUrl: string | null; memberCount: number }

export interface CreatorCard {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  avatarColor: string | null;
  creator: Pick<Facet, 'name' | 'headline' | 'bio' | 'links' | 'fields'>;
  communities: CreatorCommunity[];
  listedAt: number;
}

export function cardOf(row: CreatorRow, facet: Facet, communities: CreatorCommunity[]): CreatorCard {
  return {
    id: row._id,
    username: row.username,
    displayName: row.displayName || row.username,
    avatarUrl: row.avatarUrl || null,
    avatarColor: row.avatarColor || null,
    creator: { name: facet.name, headline: facet.headline, bio: facet.bio, links: facet.links, fields: facet.fields },
    communities,
    listedAt: Number(row.creatorListedAt) || 0,
  };
}

/** Lower case text, at most QUERY_MAX characters, with no control characters; '' for anything else. */
export function queryOf(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().toLowerCase().slice(0, QUERY_MAX);
}

/** Whether a card matches what was typed: the user name, the shown name, or the words of the creator facet. */
export function matches(card: CreatorCard, query: string): boolean {
  if (!query) return true;
  const words = [card.username, card.displayName, card.creator.name, card.creator.headline, card.creator.bio,
    ...card.creator.fields.map((f) => `${f.label} ${f.value}`)];
  return words.some((w) => w.toLowerCase().includes(query));
}

/** A page size from the query string: CREATORS_PAGE_DEFAULT when absent, null when it is not a positive integer. */
export function pageSizeOf(v: unknown): number | null {
  if (v === undefined) return CREATORS_PAGE_DEFAULT;
  if (typeof v !== 'string' || !/^\d{1,4}$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 ? Math.min(n, CREATORS_PAGE_MAX) : null;
}

/** A cursor "<listedAt>.<id>" from the previous page, null for the first page; undefined when it is not one. */
export function cursorOf(v: unknown): { at: number; id: string } | null | undefined {
  if (v === undefined || v === '') return null;
  if (typeof v !== 'string') return undefined;
  const m = /^(\d{1,16})\.([A-Za-z0-9_-]{1,64})$/.exec(v);
  return m ? { at: Number(m[1]), id: m[2]! } : undefined;
}

export const cursorText = (c: { at: number; id: string } | null): string | null => (c ? `${c.at}.${c.id}` : null);
