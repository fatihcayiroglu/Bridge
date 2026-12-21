// client/staging/bridge-core/gaming/game-sdk-protocol.ts
//
// X-P8-D / P8-06 — the wire protocol between a game and the Bridge client (game SDK).
//
// STATUS: IMPLEMENTED_UNVERIFIED, dormant. The transport (local IPC from the Electron app, or a localhost
// WebSocket) is an owner decision and is NOT implemented; this module is the message layer both ends
// would share, with the server rules in server/lib/gamePresence.ts.
//
// Rules:
//   · a session starts with a HELLO carrying the protocol version and the scopes the game asks for;
//     the user (not the game) grants a subset; everything else is refused per message;
//   · every inbound message is untrusted: unknown types, oversize payloads and malformed fields are
//     refused with a reason, never coerced;
//   · positions are only accepted with the `position:share` scope, are validated, quantised before
//     they leave the device, and rate-limited;
//   · the protocol never carries tokens, user ids of other people, or message content.

import { checkPosition, quantizePosition, type Vec3 } from './proximity-audio.ts';

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 4096;

export type GameScope = 'presence:write' | 'voice:party' | 'voice:proximity' | 'position:share' | 'overlay:show';
const SCOPES: ReadonlySet<string> = new Set(['presence:write', 'voice:party', 'voice:proximity', 'position:share', 'overlay:show']);

export type GameMessage =
  | { type: 'hello'; version: number; gameId: string; scopes: GameScope[] }
  | { type: 'presence'; state: string; detail?: string; partyId?: string; partySize?: number; partyMax?: number }
  | { type: 'position'; x: number; y: number; z: number; yaw: number }
  | { type: 'party_voice'; action: 'join' | 'leave'; partyId: string }
  | { type: 'overlay'; action: 'show' | 'hide' };

export type Refusal =
  | 'too_large' | 'not_json' | 'unknown_type' | 'bad_field' | 'version' | 'no_session' | 'scope_denied' | 'rate_limited';

export type Parsed = { ok: true; message: GameMessage } | { ok: false; reason: Refusal };

const GAME_ID = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const PARTY = /^[A-Za-z0-9_-]{1,64}$/;

/** Parses one raw frame from a game. Never throws. */
export function parseGameFrame(raw: string): Parsed {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_json' };
  if (new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES) return { ok: false, reason: 'too_large' };
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return { ok: false, reason: 'not_json' }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: 'not_json' };
  const m = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => typeof x === 'string' && x.length > 0 && x.length <= max;
  switch (m.type) {
    case 'hello':
      if (!Number.isInteger(m.version) || typeof m.gameId !== 'string' || !GAME_ID.test(m.gameId) || !Array.isArray(m.scopes)
        || m.scopes.length > SCOPES.size || !m.scopes.every((s) => typeof s === 'string' && SCOPES.has(s))) return { ok: false, reason: 'bad_field' };
      return { ok: true, message: { type: 'hello', version: m.version as number, gameId: m.gameId, scopes: [...new Set(m.scopes as GameScope[])] } };
    case 'presence':
      if (!str(m.state, 64) || (m.detail !== undefined && !(typeof m.detail === 'string' && m.detail.length <= 64))
        || (m.partyId !== undefined && !(typeof m.partyId === 'string' && PARTY.test(m.partyId)))
        || (m.partySize !== undefined && !Number.isInteger(m.partySize)) || (m.partyMax !== undefined && !Number.isInteger(m.partyMax))) {
        return { ok: false, reason: 'bad_field' };
      }
      return { ok: true, message: { type: 'presence', state: m.state as string, ...(m.detail !== undefined ? { detail: m.detail as string } : {}), ...(m.partyId !== undefined ? { partyId: m.partyId as string } : {}), ...(m.partySize !== undefined ? { partySize: m.partySize as number } : {}), ...(m.partyMax !== undefined ? { partyMax: m.partyMax as number } : {}) } };
    case 'position': {
      const p = checkPosition({ x: m.x, y: m.y, z: m.z });
      if (!p.ok || typeof m.yaw !== 'number' || !Number.isFinite(m.yaw)) return { ok: false, reason: 'bad_field' };
      return { ok: true, message: { type: 'position', ...p.value, yaw: m.yaw } };
    }
    case 'party_voice':
      if ((m.action !== 'join' && m.action !== 'leave') || typeof m.partyId !== 'string' || !PARTY.test(m.partyId)) return { ok: false, reason: 'bad_field' };
      return { ok: true, message: { type: 'party_voice', action: m.action, partyId: m.partyId } };
    case 'overlay':
      if (m.action !== 'show' && m.action !== 'hide') return { ok: false, reason: 'bad_field' };
      return { ok: true, message: { type: 'overlay', action: m.action } };
    default:
      return { ok: false, reason: 'unknown_type' };
  }
}

const REQUIRED: Record<Exclude<GameMessage['type'], 'hello'>, GameScope> = {
  presence: 'presence:write', position: 'position:share', party_voice: 'voice:party', overlay: 'overlay:show',
};

export interface SessionOptions {
  /** Asks the USER which of the requested scopes to grant. The game never decides. */
  consent(gameId: string, requested: readonly GameScope[]): GameScope[];
  now?(): number;
  /** Minimum ms between accepted position updates (default 100 ms = 10 Hz). */
  positionIntervalMs?: number;
  /** Grid used to coarsen positions before they leave the device. */
  positionGrid?: number;
}

export type Accepted =
  | { ok: true; message: GameMessage; outbound?: { position?: Vec3 & { yaw: number } } }
  | { ok: false; reason: Refusal };

/** One game connection: handshake, scope enforcement, position throttling and quantisation. */
export class GameSession {
  private gameId: string | null = null;
  private granted = new Set<GameScope>();
  private lastPositionAt = -Infinity;
  private readonly now: () => number;

  constructor(private readonly opts: SessionOptions) { this.now = opts.now ?? Date.now; }

  get id(): string | null { return this.gameId; }
  scopes(): GameScope[] { return [...this.granted].sort(); }

  /** The user withdraws a scope (or everything) at any time. */
  revoke(scope?: GameScope): void { if (scope) this.granted.delete(scope); else this.granted.clear(); }

  handle(raw: string): Accepted {
    const parsed = parseGameFrame(raw);
    if (!parsed.ok) return parsed;
    const m = parsed.message;
    if (m.type === 'hello') {
      if (m.version !== PROTOCOL_VERSION) return { ok: false, reason: 'version' };
      const granted = this.opts.consent(m.gameId, m.scopes).filter((s) => m.scopes.includes(s));
      this.gameId = m.gameId;
      this.granted = new Set(granted);
      return { ok: true, message: m };
    }
    if (!this.gameId) return { ok: false, reason: 'no_session' };
    if (!this.granted.has(REQUIRED[m.type])) return { ok: false, reason: 'scope_denied' };
    if (m.type === 'position') {
      const t = this.now();
      if (t - this.lastPositionAt < (this.opts.positionIntervalMs ?? 100)) return { ok: false, reason: 'rate_limited' };
      this.lastPositionAt = t;
      const q = quantizePosition(m, this.opts.positionGrid ?? 0.5);
      return { ok: true, message: m, outbound: { position: { ...q, yaw: Math.round(m.yaw * 100) / 100 } } };
    }
    return { ok: true, message: m };
  }
}
