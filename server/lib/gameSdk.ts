/**
 * P8-06 / X-P8-D — game SDK grants: the server side of the "SDK with permissioned presence and voice-channel API".
 *
 * Transport: plain HTTPS on the existing API (no new listener, no local server on the player's machine; see
 * docs/p7-p10-offline/P8-P10-DECISION-OPTIONS.md §1, option C). Off unless BRIDGE_GAME_SDK is set.
 *
 * A game is an untrusted third party. It holds a token the user created for it: scoped, expiring (≤ 30 days),
 * revocable, bound to the account's token version, stored only as a SHA-256 hash. It never gets a session, never
 * sees other people, and never chooses who can see presence (the user does, when creating the grant).
 */
import crypto from 'crypto';
import { Users } from '../db/repositories';
import { GameSdkGrants, type GameSdkGrantRow } from '../db/repositories/GameSdkGrantRepository';
import { MAX_GRANT_MS } from './gamePresence';
import { parseTokenVersion } from './tokenVersion';

export const SDK_SCOPES = ['presence:write', 'voice:party'] as const;
export type SdkScope = (typeof SDK_SCOPES)[number];
export const SDK_VISIBILITIES = ['everyone', 'friends', 'hidden'] as const;
export const TOKEN_PREFIX = 'bsdk_';
const TOKEN_SHAPE = /^bsdk_[A-Za-z0-9_-]{43}$/;
const GAME_ID = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const MAX_GRANT_DAYS = MAX_GRANT_MS / 86_400_000;

export function gameSdkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.BRIDGE_GAME_SDK;
  return v === '1' || v === 'true';
}

export function hashSdkToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export interface NewGrantInput { gameId: unknown; scopes: unknown; visibility: unknown; days: unknown }
export type NewGrantResult =
  | { ok: true; token: string; grant: GameSdkGrantRow }
  | { ok: false; code: 'invalid_game_id' | 'invalid_scopes' | 'invalid_visibility' | 'invalid_days' | 'too_many' | 'no_user' | 'stale_session' };

export async function createGrant(userId: string, input: NewGrantInput, sessionVersion: number, now = Date.now()): Promise<NewGrantResult> {
  const { gameId, scopes, visibility, days } = input;
  if (typeof gameId !== 'string' || !GAME_ID.test(gameId)) return { ok: false, code: 'invalid_game_id' };
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > SDK_SCOPES.length
    || !scopes.every((s) => (SDK_SCOPES as readonly unknown[]).includes(s)) || new Set(scopes).size !== scopes.length) {
    return { ok: false, code: 'invalid_scopes' };
  }
  if (!(SDK_VISIBILITIES as readonly unknown[]).includes(visibility)) return { ok: false, code: 'invalid_visibility' };
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_GRANT_DAYS) return { ok: false, code: 'invalid_days' };
  const user = await Users.findById(userId) as { tokenVersion?: unknown } | null;
  if (!user) return { ok: false, code: 'no_user' };
  if (parseTokenVersion(user.tokenVersion) !== sessionVersion) return { ok: false, code: 'stale_session' };
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const grant: GameSdkGrantRow = {
    _id: crypto.randomUUID(), userId, gameId, scopes: [...scopes] as string[], visibility: visibility as GameSdkGrantRow['visibility'],
    tokenVersion: sessionVersion, createdAt: now, expiresAt: now + days * 86_400_000, lastUsedAt: null,
  };
  if (!await GameSdkGrants.create(grant, hashSdkToken(token))) return { ok: false, code: 'too_many' };
  return { ok: true, token, grant };
}

/** The grant behind a presented token, or null (unknown, expired, revoked, or the account logged out everywhere). */
export async function authenticateSdkToken(token: string, now = Date.now()): Promise<GameSdkGrantRow | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const grant = await GameSdkGrants.findByTokenHash(hashSdkToken(token));
  if (!grant || grant.expiresAt <= now) return null;
  const user = await Users.findById(grant.userId) as { tokenVersion?: unknown } | null;
  if (!user || parseTokenVersion(user.tokenVersion) !== grant.tokenVersion) return null;
  return grant;
}

/** What the user and the game may see about a grant (never the token or its hash). */
export function publicGrant(g: GameSdkGrantRow) {
  return { id: g._id, gameId: g.gameId, scopes: g.scopes, visibility: g.visibility, createdAt: g.createdAt, expiresAt: g.expiresAt, lastUsedAt: g.lastUsedAt };
}
