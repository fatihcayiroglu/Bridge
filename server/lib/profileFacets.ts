// server/lib/profileFacets.ts — one account, several faces (D10-22-05…10).
//
// A person keeps one account and, beside the main profile, up to four facets: professional, gaming, creator and a
// pseudonym. Each facet says who may see it, and so does each field of the main profile that says something about them
// (bio, website, location, pronouns). In a community they may put one facet forward; there it is the one shown first.
//
// The pseudonym is different on purpose: it is never listed with the others, and is shown only in the communities where
// the person chose it. There the card shows its name and its words in place of the main ones, and no other facet, so
// that nothing on the card ties it to the rest. The account is the same: the user name, moderators' tools, bans and
// blocks all hold the account, whatever it is called (D10-22-19).
//
// Audiences, from widest to narrowest. "communities" is everyone who shares a community with the person, and friends.
//   everyone · communities · friends · nobody (only the person themselves)

import type { SafeUser } from './userUtils';

export const FACET_KINDS = ['professional', 'gaming', 'creator', 'pseudonym'] as const;
export type FacetKind = (typeof FACET_KINDS)[number];
export const AUDIENCES = ['everyone', 'communities', 'friends', 'nobody'] as const;
export type Audience = (typeof AUDIENCES)[number];
export const AUDIENCE_FIELDS = ['bio', 'website', 'location', 'pronouns'] as const;
export type AudienceField = (typeof AUDIENCE_FIELDS)[number];
export type Relation = 'self' | 'friend' | 'community' | 'stranger';

export const LIMITS = { name: 32, headline: 80, bio: 190, links: 3, label: 24, url: 200, fields: 4, value: 60 } as const;

export interface Facet {
  name: string;
  headline: string;
  bio: string;
  links: Array<{ label: string; url: string }>;
  fields: Array<{ label: string; value: string }>;
  /** Who may see it. A pseudonym has none: it is shown only in the communities where it was chosen. */
  audience: Audience;
}
export type Facets = Partial<Record<FacetKind, Facet>>;
export type FieldAudience = Record<AudienceField, Audience>;

export class FacetError extends Error {
  constructor(readonly code: string, readonly field?: string) { super(code); }
}

const isKind = (v: unknown): v is FacetKind => typeof v === 'string' && (FACET_KINDS as readonly string[]).includes(v);
const isAudience = (v: unknown): v is Audience => typeof v === 'string' && (AUDIENCES as readonly string[]).includes(v);
export const facetKindOf = (v: unknown): FacetKind | null => (isKind(v) ? v : null);

/** Plain text of at most `max` characters: no control characters, no surrounding space. */
function text(v: unknown, max: number, field: string): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new FacetError('INVALID_FACET', field);
  const clean = v.replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim();
  if (clean.length > max) throw new FacetError('FACET_TOO_LONG', field);
  return clean;
}

/** Only http(s) addresses, and never with a name and password in them. */
function link(v: unknown, field: string): string {
  const raw = text(v, LIMITS.url, field);
  let url: URL;
  try { url = new URL(raw); } catch { throw new FacetError('INVALID_LINK', field); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new FacetError('INVALID_LINK', field);
  return url.toString();
}

function list<T>(v: unknown, max: number, field: string, one: (item: Record<string, unknown>, at: string) => T): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new FacetError('INVALID_FACET', field);
  if (v.length > max) throw new FacetError('FACET_TOO_MANY', field);
  return v.map((item, i) => {
    if (!item || typeof item !== 'object') throw new FacetError('INVALID_FACET', `${field}.${i}`);
    return one(item as Record<string, unknown>, `${field}.${i}`);
  });
}

export function normalizeFacet(kind: FacetKind, input: unknown): Facet {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new FacetError('INVALID_FACET', kind);
  const v = input as Record<string, unknown>;
  const facet: Facet = {
    name: text(v.name, LIMITS.name, `${kind}.name`),
    headline: text(v.headline, LIMITS.headline, `${kind}.headline`),
    bio: text(v.bio, LIMITS.bio, `${kind}.bio`),
    links: list(v.links, LIMITS.links, `${kind}.links`, (l, at) => ({ label: text(l.label, LIMITS.label, `${at}.label`), url: link(l.url, `${at}.url`) })),
    fields: list(v.fields, LIMITS.fields, `${kind}.fields`, (f, at) => {
      const label = text(f.label, LIMITS.label, `${at}.label`);
      const value = text(f.value, LIMITS.value, `${at}.value`);
      if (!label || !value) throw new FacetError('INVALID_FACET', at);
      return { label, value };
    }),
    audience: kind === 'pseudonym' ? 'nobody' : isAudience(v.audience) ? v.audience : 'everyone',
  };
  // A pseudonym is a name first: without one it would show the person's own.
  if (kind === 'pseudonym' && !facet.name) throw new FacetError('PSEUDONYM_NEEDS_NAME', 'pseudonym.name');
  if (!facet.name && !facet.headline && !facet.bio && !facet.links.length && !facet.fields.length) throw new FacetError('FACET_EMPTY', kind);
  return facet;
}

/** All facets as sent; a kind that is not there is taken away. */
export function normalizeFacets(input: unknown): Facets {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new FacetError('INVALID_FACET');
  const out: Facets = {};
  for (const [kind, value] of Object.entries(input as Record<string, unknown>)) {
    if (!isKind(kind)) throw new FacetError('INVALID_FACET', kind);
    if (value !== null) out[kind] = normalizeFacet(kind, value);
  }
  return out;
}

/** What is kept, read back; anything that is not a facet any more is left out rather than shown. */
export function storedFacets(v: unknown): Facets {
  if (!v || typeof v !== 'object') return {};
  const out: Facets = {};
  for (const kind of FACET_KINDS) {
    try { if ((v as Record<string, unknown>)[kind]) out[kind] = normalizeFacet(kind, (v as Record<string, unknown>)[kind]); } catch { /* left out */ }
  }
  return out;
}

export function normalizeFieldAudience(input: unknown, strict = true): FieldAudience {
  const v = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  if (strict && (!input || typeof input !== 'object' || Array.isArray(input))) throw new FacetError('INVALID_AUDIENCE');
  const out = {} as FieldAudience;
  for (const field of AUDIENCE_FIELDS) {
    const a = v[field];
    if (a === undefined) { out[field] = 'everyone'; continue; }
    if (!isAudience(a)) { if (strict) throw new FacetError('INVALID_AUDIENCE', field); out[field] = 'nobody'; continue; }
    out[field] = a;
  }
  if (strict) for (const key of Object.keys(v)) if (!(AUDIENCE_FIELDS as readonly string[]).includes(key)) throw new FacetError('INVALID_AUDIENCE', key);
  return out;
}

/** Whether someone in `relation` to the person is in `audience`. */
export function allows(audience: Audience, relation: Relation): boolean {
  if (relation === 'self') return true;
  switch (audience) {
    case 'everyone': return true;
    case 'communities': return relation === 'friend' || relation === 'community';
    case 'friends': return relation === 'friend';
    default: return false;
  }
}

export interface ShownFacet extends Facet { kind: FacetKind }
export interface Shown {
  /** The main fields the viewer may see, the others emptied. */
  profile: SafeUser;
  /** The facets the viewer may see, the one put forward in the community first. */
  facets: ShownFacet[];
  /** In a community where the pseudonym was chosen: the card shows it, and nothing else of the person. */
  pseudonym: boolean;
}

/** The profile as one viewer sees it, in a community or outside one (`chosen`: the facet put forward there). */
export function shownTo(base: SafeUser, stored: { facets?: unknown; profileAudience?: unknown }, relation: Relation, chosen: FacetKind | null): Shown {
  const facets = storedFacets(stored.facets);
  const audience = normalizeFieldAudience(stored.profileAudience, false);
  const profile: SafeUser = { ...base };
  for (const field of AUDIENCE_FIELDS) if (!allows(audience[field], relation)) profile[field] = '';

  if (chosen === 'pseudonym' && facets.pseudonym) {
    const p = facets.pseudonym;
    // Only the pseudonym; no main words, no other face. The user name stays: it is the account's.
    Object.assign(profile, { displayName: p.name, bio: p.bio, website: '', location: '' });
    return { profile, facets: [{ kind: 'pseudonym', ...p }], pseudonym: true };
  }
  const shown: ShownFacet[] = [];
  for (const kind of FACET_KINDS) {
    const f = facets[kind];
    if (!f || kind === 'pseudonym' || !allows(f.audience, relation)) continue;
    shown.push({ kind, ...f });
  }
  shown.sort((a, b) => Number(b.kind === chosen) - Number(a.kind === chosen));
  // The person themselves also see their pseudonym, so that they know what is there.
  if (relation === 'self' && facets.pseudonym) shown.push({ kind: 'pseudonym', ...facets.pseudonym });
  return { profile, facets: shown, pseudonym: false };
}

/** Main fields that only `everyone` may see are left in lists of people; the rest is for the profile itself. */
export function publicOnly<T extends Partial<Record<AudienceField, unknown>>>(profile: T, stored: unknown): T {
  const audience = normalizeFieldAudience(stored, false);
  for (const field of AUDIENCE_FIELDS) if (audience[field] !== 'everyone' && field in profile) (profile as Record<string, unknown>)[field] = '';
  return profile;
}
