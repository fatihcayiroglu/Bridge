// P8-11 / X-P8-H: shared rules of the OFFLINE, file-based Matrix/IRC migration
// gateway. Pure functions only: no network, no database, no filesystem.
// Everything read here is treated as hostile.
import { createHash } from 'node:crypto';
import { PERMS, parsePermissionMask } from './permissionMaskInvariant';

export const GATEWAY_SUPPORTED_VERSIONS: readonly number[] = Object.freeze([1]);
export const GATEWAY_MATRIX_FORMAT = 'bridge-gateway-matrix-room-events';
export const GATEWAY_IRC_FORMAT = 'bridge-gateway-irc-log';
/** Reserved TLD (RFC 2606): an exported identity can never address a real homeserver. */
export const GATEWAY_PLACEHOLDER_DOMAIN = 'bridge.invalid';
export const GATEWAY_REDACTED_MXID = `@redacted:${GATEWAY_PLACEHOLDER_DOMAIN}`;
export const GATEWAY_REDACTED_NICK = 'redacted';

export const GATEWAY_LIMITS = Object.freeze({
  maxBytes: 1024 * 1024,
  maxDepth: 16,
  maxNodes: 100_000,
  maxRooms: 200,
  maxEvents: 5000,
  maxIdentities: 1000,
  maxLinks: 1000,
  maxLineLength: 2048,
  maxIdLength: 255,
  maxNameLength: 200,
  maxTextLength: 10_000,
});

export type GatewayErrorCode =
  | 'GATEWAY_INVALID_INPUT'
  | 'GATEWAY_LIMIT_EXCEEDED'
  | 'GATEWAY_UNSUPPORTED_VERSION'
  | 'GATEWAY_UNSUPPORTED_FORMAT';

/** The message is the code: hostile input is never echoed back. */
export class GatewayError extends Error {
  constructor(readonly code: GatewayErrorCode) {
    super(code);
    this.name = 'GatewayError';
  }
}

export function refuse(code: GatewayErrorCode = 'GATEWAY_INVALID_INPUT'): never {
  throw new GatewayError(code);
}

export type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own-property read: inherited members are never treated as input. */
export function own(value: unknown, key: string): unknown {
  return isDict(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

/**
 * Highest version offered by the caller that this gateway also speaks.
 * Anything malformed or without an overlap is refused; there is no fallback.
 */
export function negotiateGatewayVersion(offered: unknown): number {
  const list: unknown[] = Array.isArray(offered) ? offered : [offered];
  if (list.length === 0 || list.length > 16 ||
      list.some(v => typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)) {
    return refuse('GATEWAY_UNSUPPORTED_VERSION');
  }
  const common = (list as number[]).filter(v => GATEWAY_SUPPORTED_VERSIONS.includes(v));
  if (common.length === 0) return refuse('GATEWAY_UNSUPPORTED_VERSION');
  return Math.max(...common);
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Bounds an untrusted JSON value BEFORE anything walks it recursively
 * (JSON.stringify included): depth, node count, text volume, plain objects
 * only, no prototype-pollution keys.
 */
export function assertBoundedJson(input: unknown): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: input, depth: 0 }];
  let nodes = 0;
  let bytes = 0;
  const addText = (text: string): void => {
    bytes += Buffer.byteLength(text, 'utf8') + 2;
    if (bytes > GATEWAY_LIMITS.maxBytes) refuse('GATEWAY_LIMIT_EXCEEDED');
  };
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (++nodes > GATEWAY_LIMITS.maxNodes || depth > GATEWAY_LIMITS.maxDepth) {
      refuse('GATEWAY_LIMIT_EXCEEDED');
    }
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) refuse();
      continue;
    }
    if (typeof value === 'string') {
      addText(value);
      continue;
    }
    if (typeof value !== 'object') refuse();
    const isArray = Array.isArray(value);
    if (!isArray) {
      const proto: unknown = Object.getPrototypeOf(value);
      // A foreign-realm plain object still has a prototype whose prototype is null.
      if (proto !== null && Object.getPrototypeOf(proto) !== null) refuse();
    }
    const entries = Object.entries(value as object);
    if (nodes + stack.length + entries.length > GATEWAY_LIMITS.maxNodes) refuse('GATEWAY_LIMIT_EXCEEDED');
    for (const [key, child] of entries) {
      if (!isArray) {
        if (FORBIDDEN_KEYS.has(key)) refuse();
        addText(key);
      }
      stack.push({ value: child, depth: depth + 1 });
    }
  }
}

// Invisible controls and bidirectional overrides: they can disguise one name as
// another and corrupt terminals that render a log.
const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g;

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.slice(0, max).replace(UNSAFE_TEXT, '');
}

/** One physical line: nothing in it can start a second log line or a forged entry. */
export function singleLine(value: unknown, max: number): string {
  return cleanText(value, max).replace(/[\t\r\n\u2028\u2029]+/g, ' ').trim();
}

export function shortHash(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 24);
}

const MXID = /^@[a-z0-9._=\-/+]{1,200}:[a-z0-9.-]{1,200}(?::\d{1,5})?$/i;
const IRC_NICK = /^[A-Za-z[\]\\`_^{|}][A-Za-z0-9[\]\\`_^{|}-]{0,63}$/;

export function isMatrixUserId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= GATEWAY_LIMITS.maxIdLength && MXID.test(value);
}

export function isIrcNick(value: unknown): value is string {
  return typeof value === 'string' && IRC_NICK.test(value);
}

export type GatewayNetwork = 'matrix' | 'irc';

export interface IdentityLink {
  externalId: string;
  bridgeUserId: string;
  /** Must be the linked account itself: nobody can consent for somebody else. */
  consentedByUserId: string;
}

/** IRC nicks compare case-insensitively; Matrix user IDs are kept exact. */
export function identityKey(network: GatewayNetwork, externalId: string): string {
  return network === 'irc' ? externalId.toLowerCase() : externalId;
}

/**
 * externalId -> bridgeUserId, only from links each account owner consented to.
 * Any doubtful row refuses the whole set instead of being silently skipped.
 */
export function resolveIdentityLinks(network: GatewayNetwork, links: unknown): Map<string, string> {
  const resolved = new Map<string, string>();
  if (links === undefined) return resolved;
  if (!Array.isArray(links) || links.length > GATEWAY_LIMITS.maxLinks) return refuse();
  const valid = network === 'matrix' ? isMatrixUserId : isIrcNick;
  for (const row of links as unknown[]) {
    const externalId = own(row, 'externalId');
    const bridgeUserId = own(row, 'bridgeUserId');
    if (!valid(externalId) || typeof bridgeUserId !== 'string' || !bridgeUserId ||
        bridgeUserId.length > GATEWAY_LIMITS.maxIdLength ||
        own(row, 'consentedByUserId') !== bridgeUserId) {
      return refuse();
    }
    const key = identityKey(network, externalId);
    if (resolved.has(key)) return refuse();
    resolved.set(key, bridgeUserId);
  }
  return resolved;
}

export type GatewayTier = 'none' | 'member' | 'moderator' | 'admin';

const TIER_RANK: Record<GatewayTier, number> = { none: 0, member: 1, moderator: 2, admin: 3 };

export function lowerTier(a: GatewayTier, b: GatewayTier): GatewayTier {
  return TIER_RANK[a] <= TIER_RANK[b] ? a : b;
}

/** Only the three conventional levels are understood; everything else is least privilege. */
export function tierFromMatrixPowerLevel(level: unknown): GatewayTier {
  if (level === 100) return 'admin';
  if (level === 50) return 'moderator';
  if (level === 0) return 'member';
  return 'none';
}

/** `~`, `&` and `%` mean different things per network, so they grant nothing. */
export function tierFromIrcPrefix(prefix: string): GatewayTier {
  if (prefix === '@') return 'moderator';
  if (prefix === '+' || prefix === '') return 'member';
  return 'none';
}

const MEMBER_BITS = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.SEND_MESSAGES;
const MODERATOR_BITS = MEMBER_BITS | PERMS.MANAGE_MESSAGES | PERMS.TIMEOUT_MEMBERS | PERMS.KICK_MEMBERS;
/** An imported role never receives ADMINISTRATOR, MANAGE_ROLES, MANAGE_SERVER or webhooks. */
const ADMIN_BITS = MODERATOR_BITS | PERMS.BAN_MEMBERS | PERMS.MANAGE_CHANNELS;

export function permissionsForTier(tier: GatewayTier): number {
  return { none: 0, member: MEMBER_BITS, moderator: MODERATOR_BITS, admin: ADMIN_BITS }[tier];
}

/** Export direction. A Matrix 50 moderator can kick, ban AND redact, so all three are required. */
export function matrixLevelForRolePermissions(mask: unknown): 0 | 50 | 100 {
  let permissions: number;
  try {
    permissions = parsePermissionMask(mask, 'gateway role permissions');
  } catch {
    return 0;
  }
  if ((permissions & PERMS.ADMINISTRATOR) !== 0) return 100;
  const moderator = PERMS.KICK_MEMBERS | PERMS.BAN_MEMBERS | PERMS.MANAGE_MESSAGES;
  return (permissions & moderator) === moderator ? 50 : 0;
}
