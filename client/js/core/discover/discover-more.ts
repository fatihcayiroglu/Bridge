// client/js/core/discover/discover-more.ts — events across communities and creators in Discover (D10-14-02, -03),
// and the person's own creator listing. Pure: the calls, and a strict reading of every answer, because what comes back
// was written by other people and the network is a trust boundary.

export type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface EventCommunity { _id: string; name: string; iconUrl: string | null; category: string; memberCount: number }
export interface FoundEvent {
  id: string;
  title: string;
  description: string;
  startsAt: number;
  endsAt: number | null;
  recurring: boolean;
  going: number;
  member: boolean;
  community: EventCommunity;
}

export interface CreatorLink { label: string; url: string }
export interface CreatorCommunity { _id: string; name: string; iconUrl: string | null; memberCount: number }
export interface FoundCreator {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  avatarColor: string | null;
  name: string;
  headline: string;
  bio: string;
  links: CreatorLink[];
  fields: Array<{ label: string; value: string }>;
  communities: CreatorCommunity[];
}

export type ListingReason = 'NO_CREATOR_FACET' | 'CREATOR_FACET_NOT_PUBLIC' | 'TEEN' | 'HELD';
export interface Listing { listed: boolean; held: boolean; eligible: boolean; reason: ListingReason | null }

const REASONS = new Set<ListingReason>(['NO_CREATOR_FACET', 'CREATOR_FACET_NOT_PUBLIC', 'TEEN', 'HELD']);
const ID = /^[\w-]{1,64}$/;

const obj = (v: unknown): Record<string, unknown> | null =>
  (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const text = (v: unknown, max: number): string =>
  (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, max) : '');
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.trunc(v), 1e9) : 0);
const id = (v: unknown): string => (typeof v === 'string' && ID.test(v) ? v : '');
const time = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const at = Date.parse(v);
  return Number.isFinite(at) ? at : null;
};

/** Only a path on this server or an https address: an avatar or icon from anywhere else is not drawn. */
export function safeImage(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  if (/^\/(?!\/)[^\s]*$/.test(v)) return v;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null; } catch { return null; }
}

/** Only http(s) links without a name and password in them; anything else is not made a link. */
export function safeLink(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.toString() : null; } catch { return null; }
}

export function readEvent(v: unknown): FoundEvent | null {
  const e = obj(v);
  const c = obj(e?.community);
  if (!e || !c) return null;
  const eventId = id(e.id);
  const communityId = id(c._id);
  const title = text(e.title, 100);
  const startsAt = time(e.startsAt);
  if (!eventId || !communityId || !title || startsAt === null) return null;
  const endsAt = time(e.endsAt);
  return {
    id: eventId, title, description: text(e.description, 1000), startsAt,
    endsAt: endsAt !== null && endsAt > startsAt ? endsAt : null,
    recurring: e.recurring === true, going: count(e.going), member: e.member === true,
    community: { _id: communityId, name: text(c.name, 100) || communityId, iconUrl: safeImage(c.iconUrl), category: text(c.category, 20), memberCount: count(c.memberCount) },
  };
}

export function readCreator(v: unknown): FoundCreator | null {
  const r = obj(v);
  const f = obj(r?.creator);
  if (!r || !f) return null;
  const creatorId = id(r.id);
  const username = text(r.username, 64);
  if (!creatorId || !username) return null;
  const links = (Array.isArray(f.links) ? f.links : []).slice(0, 3).flatMap((l) => {
    const o = obj(l);
    const url = safeLink(o?.url);
    return o && url ? [{ label: text(o.label, 24) || new URL(url).hostname, url }] : [];
  });
  const fields = (Array.isArray(f.fields) ? f.fields : []).slice(0, 4).flatMap((x) => {
    const o = obj(x);
    const label = text(o?.label, 24);
    const value = text(o?.value, 60);
    return label && value ? [{ label, value }] : [];
  });
  const communities = (Array.isArray(r.communities) ? r.communities : []).slice(0, 3).flatMap((x) => {
    const o = obj(x);
    const cid = id(o?._id);
    return o && cid ? [{ _id: cid, name: text(o.name, 100) || cid, iconUrl: safeImage(o.iconUrl), memberCount: count(o.memberCount) }] : [];
  });
  const color = typeof r.avatarColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(r.avatarColor) ? r.avatarColor : null;
  return {
    id: creatorId, username, displayName: text(r.displayName, 64) || username, avatarUrl: safeImage(r.avatarUrl), avatarColor: color,
    name: text(f.name, 32), headline: text(f.headline, 80), bio: text(f.bio, 190), links, fields, communities,
  };
}

export function readListing(v: unknown): Listing | null {
  const o = obj(v);
  if (!o || typeof o.listed !== 'boolean') return null;
  const reason = typeof o.reason === 'string' && REASONS.has(o.reason as ListingReason) ? o.reason as ListingReason : null;
  return { listed: o.listed, held: o.held === true, eligible: o.eligible === true && reason === null, reason };
}

async function json(res: Response): Promise<unknown> {
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, body: await res.json().catch(() => null) });
  return res.json();
}

export async function fetchEvents(api: ApiFetch, base: string, category = ''): Promise<FoundEvent[]> {
  const q = new URLSearchParams({ limit: '60' });
  if (category) q.set('category', category);
  const body = obj(await json(await api(`${base}/api/discover/events?${q}`)));
  return (Array.isArray(body?.events) ? body.events : []).map(readEvent).filter((e): e is FoundEvent => e !== null);
}

export async function fetchCreators(api: ApiFetch, base: string, query = '', after: string | null = null)
  : Promise<{ creators: FoundCreator[]; next: string | null }> {
  const q = new URLSearchParams({ limit: '24' });
  if (query.trim()) q.set('q', query.trim().slice(0, 80));
  if (after) q.set('after', after);
  const body = obj(await json(await api(`${base}/api/discover/creators?${q}`)));
  const next = typeof body?.next === 'string' && /^\d{1,16}\.[\w-]{1,64}$/.test(body.next) ? body.next : null;
  return { creators: (Array.isArray(body?.creators) ? body.creators : []).map(readCreator).filter((c): c is FoundCreator => c !== null), next };
}

export async function readCreatorListing(api: ApiFetch, base: string): Promise<Listing> {
  const listing = readListing(await json(await api(`${base}/api/account/profile-faces/creator-listing`)));
  if (!listing) throw new Error('unreadable');
  return listing;
}

/** The listing as it now stands; a refusal (409) gives back its reason instead of throwing. */
export async function setCreatorListing(api: ApiFetch, base: string, listed: boolean): Promise<Listing | { refused: ListingReason }> {
  const res = await api(`${base}/api/account/profile-faces/creator-listing`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ listed }),
  });
  if (res.status === 409) {
    const code = obj(await res.json().catch(() => null))?.code;
    if (typeof code === 'string' && REASONS.has(code as ListingReason)) return { refused: code as ListingReason };
  }
  const listing = readListing(await json(res));
  if (!listing) throw new Error('unreadable');
  return listing;
}

/** Events grouped by the viewer's own day, in order. */
export function byDay(events: readonly FoundEvent[], dayKey: (at: number) => string): Array<{ day: string; events: FoundEvent[] }> {
  const out: Array<{ day: string; events: FoundEvent[] }> = [];
  for (const e of [...events].sort((a, b) => a.startsAt - b.startsAt)) {
    const day = dayKey(e.startsAt);
    const last = out[out.length - 1];
    if (last && last.day === day) last.events.push(e);
    else out.push({ day, events: [e] });
  }
  return out;
}
