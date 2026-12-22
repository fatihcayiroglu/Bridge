/**
 * X-P8-D / P8-06 — game integration core: presence validation, visibility, consent grants
 * and an update throttle. Pure logic.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED, dormant. No socket handler, route or table uses this yet;
 * wiring needs the owner's call on the SDK transport and on persistence (docs/p7-p10-offline).
 * It exists so the rules are written, tested and reviewable before anything is exposed.
 *
 * Principles:
 *   · a game is an untrusted third party. It can only do what the user granted, per scope,
 *     with an expiry, and the user can revoke at any time (`GameGrant`);
 *   · presence text is untrusted display data: bounded, control characters refused,
 *     links refused (a presence string must not become a phishing surface);
 *   · what other people see is decided by the USER's visibility choice, not by the game;
 *   · a position is never part of presence; sharing one is its own scope.
 */

export type GameScope = 'presence:write' | 'voice:party' | 'voice:proximity' | 'position:share' | 'overlay:show';

export const ALL_GAME_SCOPES: readonly GameScope[] = ['presence:write', 'voice:party', 'voice:proximity', 'position:share', 'overlay:show'];

export interface GameGrant {
  userId: string;
  gameId: string;
  scopes: readonly GameScope[];
  grantedAt: number;
  /** Absolute expiry; a grant never lasts forever. */
  expiresAt: number;
  revokedAt?: number | null;
}

/** Longest grant a game can be given: 30 days. */
export const MAX_GRANT_MS = 30 * 24 * 60 * 60 * 1000;

export function grantAllows(grant: GameGrant | null | undefined, gameId: string, scope: GameScope, now: number): boolean {
  if (!grant || grant.gameId !== gameId) return false;
  if (grant.revokedAt != null) return false;
  if (!(grant.expiresAt > now) || !(grant.grantedAt <= now)) return false;
  if (grant.expiresAt - grant.grantedAt > MAX_GRANT_MS) return false;
  return grant.scopes.includes(scope);
}

const GAME_ID = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const CONTROL = new RegExp("[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]");
const LINKISH = /(?:https?:|ftp:|www\.|\/\/|[a-z0-9-]+\.(?:com|net|org|io|gg|xyz|ru|cn|tk|ly|me|app|dev)\b)/i;

export interface GamePresence {
  gameId: string;
  /** What the player is doing, e.g. "In a match". */
  state: string;
  /** Optional map/mode name. */
  detail: string;
  partyId: string | null;
  partySize: number;
  partyMax: number;
  /** Epoch ms when the current activity began; never in the future. */
  startedAt: number;
}

export type PresenceRefusal =
  | 'not_object' | 'bad_game_id' | 'bad_state' | 'bad_detail' | 'bad_party' | 'bad_party_size' | 'bad_started_at';

export type PresenceParse = { ok: true; value: GamePresence } | { ok: false; reason: PresenceRefusal };

function cleanText(raw: unknown, max: number, required: boolean): string | null {
  if (raw === undefined || raw === null || raw === '') return required ? null : '';
  if (typeof raw !== 'string') return null;
  const text = raw.normalize('NFC').trim();
  if (text.length === 0) return required ? null : '';
  if (text.length > max || CONTROL.test(text) || LINKISH.test(text)) return null;
  return text;
}

/** Validates a presence update from a game. Never throws; refuses rather than repairs. */
export function parseGamePresence(raw: unknown, now: number): PresenceParse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'not_object' };
  const r = raw as Record<string, unknown>;
  if (typeof r.gameId !== 'string' || !GAME_ID.test(r.gameId)) return { ok: false, reason: 'bad_game_id' };
  const state = cleanText(r.state, 64, true);
  if (state === null) return { ok: false, reason: 'bad_state' };
  const detail = cleanText(r.detail, 64, false);
  if (detail === null) return { ok: false, reason: 'bad_detail' };

  let partyId: string | null = null;
  if (r.partyId !== undefined && r.partyId !== null && r.partyId !== '') {
    if (typeof r.partyId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r.partyId)) return { ok: false, reason: 'bad_party' };
    partyId = r.partyId;
  }
  const size = r.partySize === undefined ? (partyId ? 1 : 0) : r.partySize;
  const max = r.partyMax === undefined ? (partyId ? 1 : 0) : r.partyMax;
  if (!Number.isInteger(size) || !Number.isInteger(max) || (size as number) < 0 || (max as number) < 0
    || (size as number) > (max as number) || (max as number) > 100 || (!partyId && ((size as number) > 0 || (max as number) > 0))) {
    return { ok: false, reason: 'bad_party_size' };
  }

  const startedAt = r.startedAt === undefined ? now : r.startedAt;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt > now + 60_000 || startedAt < now - 7 * 24 * 3600 * 1000) {
    return { ok: false, reason: 'bad_started_at' };
  }
  return {
    ok: true,
    value: { gameId: r.gameId, state, detail, partyId, partySize: size as number, partyMax: max as number, startedAt: Math.min(startedAt, now) },
  };
}

export type Visibility = 'everyone' | 'friends' | 'party' | 'hidden';
export type Relation = 'self' | 'party' | 'friend' | 'member' | 'blocked' | 'stranger';

/** Who may see a user's game presence, given the viewer's relation and the user's choice. */
export function canViewPresence(visibility: Visibility, relation: Relation): boolean {
  if (relation === 'blocked') return false;
  if (relation === 'self') return true;
  switch (visibility) {
    case 'everyone': return relation !== 'stranger';
    case 'friends': return relation === 'friend' || relation === 'party';
    case 'party': return relation === 'party';
    default: return false;
  }
}

export interface PublicPresence {
  gameId: string; state: string; detail: string; startedAt: number;
  /** Party identity and counts only for people in it. */
  party?: { size: number; max: number };
}

/** What a viewer actually receives: a party id is never sent to non-members. */
export function presenceForViewer(p: GamePresence, relation: Relation, visibility: Visibility): PublicPresence | null {
  if (!canViewPresence(visibility, relation)) return null;
  const out: PublicPresence = { gameId: p.gameId, state: p.state, detail: p.detail, startedAt: p.startedAt };
  if (p.partyId && (relation === 'party' || relation === 'self')) out.party = { size: p.partySize, max: p.partyMax };
  return out;
}

/** Token bucket: a game may update presence this often, and not faster. */
export class PresenceThrottle {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly burst = 3, private readonly refillMs = 5_000, private readonly maxKeys = 10_000) {
    if (!(burst >= 1) || !(refillMs > 0)) throw new RangeError('invalid throttle');
  }

  /** True when the update may proceed. */
  take(key: string, now: number): boolean {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.evict(now);
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
    }
    const gained = Math.max(0, (now - b.at) / this.refillMs);
    b.tokens = Math.min(this.burst, b.tokens + gained);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private evict(now: number): void {
    for (const [k, b] of this.buckets) if (now - b.at > this.refillMs * this.burst) this.buckets.delete(k);
    if (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
  }

  size(): number { return this.buckets.size; }
}
