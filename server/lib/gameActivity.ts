/**
 * X-P8-D / P8-06 — game activity presence ("Playing X · In a match"), production path.
 *
 * The user sets it themselves (no external game SDK: that transport is an open owner decision). The text is
 * validated by lib/gamePresence.ts (bounded, no control characters, no links). Visibility is the USER's choice and
 * is evaluated for every viewer on every read (pull model, no fan-out broadcast):
 *   · self always; blocked (either direction) never;
 *   · 'everyone' = friends and people who share a community; 'friends' = accepted friends only; 'hidden' = nobody;
 *   · the account-wide "appear offline" setting (presenceCache) hides it from everyone else as well.
 * A party id/size is never shown to anyone but the owner (no party relation exists without the SDK).
 * Absent and hidden activity give the SAME answer to a viewer (no oracle).
 * Storage: the authoritative cache with a TTL (Redis when configured, fail-closed when it is unavailable).
 *
 * P10-04 / X-P10-G (2026-11-25): the same rules carry a second, independent activity KIND, "listening" (music
 * presence, user-entered; no media is streamed and no provider is contacted — see lib/listeningProviders.ts).
 * Each kind has its own key and throttle; every function defaults to 'game', so existing callers are unchanged.
 */
import { cache } from './redisAdapter';
import { gameSdkEnabled } from './gameSdk';
import { GameSdkGrants, type GameSdkGrantRow } from '../db/repositories/GameSdkGrantRepository';
import { parseGamePresence, presenceForViewer, PresenceThrottle, type GamePresence, type PublicPresence, type Relation, type Visibility } from './gamePresence';

export type ActivityVisibility = Extract<Visibility, 'everyone' | 'friends' | 'hidden'>;
export const ACTIVITY_VISIBILITIES: readonly ActivityVisibility[] = ['everyone', 'friends', 'hidden'];
/** An activity not refreshed for this long is gone (a crashed client cannot leave "Playing X" forever). */
export const ACTIVITY_TTL_SECONDS = 6 * 60 * 60;
export const MAX_LOOKUP = 100;

export interface StoredActivity { presence: GamePresence; visibility: ActivityVisibility; updatedAt: number }
type CachedActivity = StoredActivity & { sdkGrantId?: string };

export interface RelationSources {
  isBlocked(a: string, b: string): Promise<boolean>;
  isFriend(a: string, b: string): Promise<boolean>;
  serverIds(userId: string): Promise<string[]>;
  presenceVisible(userId: string): Promise<boolean>;
}

export type ActivityKind = 'game' | 'listening';
const PREFIX: Record<ActivityKind, string> = { game: 'gameact:', listening: 'listenact:' };
const key = (userId: string, kind: ActivityKind = 'game') => `${PREFIX[kind]}${userId}`;
const throttles: Record<ActivityKind, PresenceThrottle> = { game: new PresenceThrottle(3, 5_000), listening: new PresenceThrottle(3, 5_000) };

export type SetResult = { ok: true; activity: StoredActivity } | { ok: false; code: 'invalid' | 'bad_visibility' | 'rate_limited'; reason?: string };

export async function setActivity(userId: string, raw: unknown, visibility: unknown, now = Date.now(), kind: ActivityKind = 'game', grant?: GameSdkGrantRow): Promise<SetResult> {
  if (!ACTIVITY_VISIBILITIES.includes(visibility as ActivityVisibility)) return { ok: false, code: 'bad_visibility' };
  const parsed = parseGamePresence(raw, now);
  if (!parsed.ok) return { ok: false, code: 'invalid', reason: parsed.reason };
  if (!throttles[kind].take(userId, now)) return { ok: false, code: 'rate_limited' };
  const activity: StoredActivity = { presence: parsed.value, visibility: visibility as ActivityVisibility, updatedAt: now };
  const ttl = grant ? Math.min(ACTIVITY_TTL_SECONDS, Math.max(1, Math.ceil((grant.expiresAt - now) / 1000))) : ACTIVITY_TTL_SECONDS;
  await cache.setAuthoritative(key(userId, kind), grant ? { ...activity, sdkGrantId: grant._id } : activity, ttl);
  return { ok: true, activity };
}

export async function clearActivity(userId: string, kind: ActivityKind = 'game'): Promise<void> {
  await cache.delAuthoritative(key(userId, kind));
}

export async function clearSdkActivity(grant: GameSdkGrantRow): Promise<void> {
  await cache.delAuthoritativeIfField(key(grant.userId), 'sdkGrantId', grant._id);
}

export async function getOwnActivity(userId: string, kind: ActivityKind = 'game'): Promise<StoredActivity | null> {
  const cached = isStored(await cache.getAuthoritative<unknown>(key(userId, kind)));
  if (!cached || cached.sdkGrantId === undefined) return cached;
  if (!gameSdkEnabled() || !await GameSdkGrants.isPresenceGrantActive(userId, cached.sdkGrantId, Date.now())) return null;
  const { presence, visibility, updatedAt } = cached;
  return { presence, visibility, updatedAt };
}

function isStored(v: unknown): CachedActivity | null {
  const s = v as Partial<CachedActivity> | null;
  if (!s || typeof s !== 'object' || !s.presence || !ACTIVITY_VISIBILITIES.includes(s.visibility as ActivityVisibility)) return null;
  return s as CachedActivity;
}

/** The viewer's relation to the target (never 'party': no party relation exists without the SDK). */
export async function relationOf(viewerId: string, targetId: string, src: RelationSources, viewerServers?: ReadonlySet<string>): Promise<Relation> {
  if (viewerId === targetId) return 'self';
  if (await src.isBlocked(viewerId, targetId)) return 'blocked';
  if (await src.isFriend(viewerId, targetId)) return 'friend';
  const mine = viewerServers ?? new Set(await src.serverIds(viewerId));
  const theirs = await src.serverIds(targetId);
  return theirs.some((s) => mine.has(s)) ? 'member' : 'stranger';
}

/** What `viewerId` may see of `targetId`'s activity, or null (absent, hidden, blocked, stranger: same answer). */
export async function activityForViewer(viewerId: string, targetId: string, src: RelationSources, viewerServers?: ReadonlySet<string>, kind: ActivityKind = 'game'): Promise<PublicPresence | null> {
  let stored: StoredActivity | null;
  try { stored = await getOwnActivity(targetId, kind); }
  catch { return null; }                                   // authority unavailable: show nothing (fail closed)
  if (!stored) return null;
  if (viewerId !== targetId && !(await src.presenceVisible(targetId))) return null;
  const relation = await relationOf(viewerId, targetId, src, viewerServers);
  return presenceForViewer(stored.presence, relation, stored.visibility);
}

/** Batch lookup for member lists: only visible activities are returned; at most MAX_LOOKUP distinct ids. */
export async function lookupActivities(viewerId: string, targetIds: readonly string[], src: RelationSources, kind: ActivityKind = 'game'): Promise<Record<string, PublicPresence>> {
  const ids = [...new Set(targetIds)].slice(0, MAX_LOOKUP);
  const viewerServers = new Set(await src.serverIds(viewerId));
  const out: Record<string, PublicPresence> = {};
  for (const id of ids) {
    const visible = await activityForViewer(viewerId, id, src, viewerServers, kind);
    if (visible) out[id] = visible;
  }
  return out;
}

/** Test seam. */
export function _resetActivityThrottle_TEST_ONLY(): void {
  for (const t of Object.values(throttles)) (t as unknown as { buckets: Map<string, unknown> }).buckets.clear();
}
