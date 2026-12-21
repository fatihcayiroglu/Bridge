/**
 * P10-05 / X-P10-F — provider-neutral entitlements: INTERFACE, EVALUATION AND ISSUER AUTHORITY ONLY.
 *
 * Owner guidance (docs/p7-p10-offline/P8-P10-DECISION-OPTIONS.md, "Payment activation"):
 * implement provider-neutral entitlements with explicit issuer authority BEFORE reviewing payment
 * activation. This module moves no value, contacts no provider and stores nothing. There is no
 * amount, currency, price or payment reference anywhere in a record; payment collection, provider
 * provisioning and value transfer need explicit owner approval and compliance review.
 *
 * Rules enforced here:
 *   - An issuer exists only if the operator registered it explicitly, together with the exact
 *     capabilities it may grant. Unknown issuers and capabilities outside the issuer's authority
 *     are refused; nothing is registered by default.
 *   - Evaluation fails closed: a malformed record or request is never "entitled". The caller
 *     supplies `now`; an entitlement is valid on the half-open interval [notBefore, expiresAt).
 *     A null `expiresAt` means no expiry.
 *   - Revocation is a permanent tombstone: once `revokedAt` is set, no time makes the record
 *     grant again, and a second revocation is refused so the first timestamp cannot be replaced.
 *   - Nothing calls this module yet. Wiring it to routes, storage or exports is a separate step
 *     with its own tests (public API changes are compatibility commitments, N4).
 */

export const MAX_ISSUER_CAPABILITIES = 64;
export const MAX_ENTITLEMENT_RECORDS = 1_000;

const ISSUER_ID = /^[a-z][a-z0-9-]{2,63}$/;
const CAPABILITY = /^[a-z][a-z0-9._:-]{1,63}$/;
/** Record ids and subjects: 1..128 printable ASCII characters without whitespace or controls. */
const IDENTIFIER = /^[\x21-\x7E]{1,128}$/;

export type EntitlementErrorCode =
  | 'invalid_issuer'
  | 'invalid_input'
  | 'unknown_issuer'
  | 'issuer_not_authorized'
  | 'already_revoked';

export class EntitlementError extends Error {
  readonly code: EntitlementErrorCode;

  constructor(code: EntitlementErrorCode, message: string) {
    super(message);
    this.name = 'EntitlementError';
    this.code = code;
  }
}

export interface EntitlementIssuer {
  /** Stable id, lowercase [a-z][a-z0-9-]{2,63}. */
  readonly id: string;
  /** The exact capabilities this issuer may grant — nothing else. */
  readonly authority: readonly string[];
}

export interface Entitlement {
  readonly id: string;
  readonly subjectId: string;
  readonly capability: string;
  readonly issuerId: string;
  readonly issuedAt: number;
  readonly notBefore: number;
  /** Epoch ms; the grant stops being valid at this instant. `null` means no expiry. */
  readonly expiresAt: number | null;
  /** Epoch ms tombstone; any non-null value permanently refuses the grant. */
  readonly revokedAt: number | null;
}

export interface IssueEntitlementInput {
  id: string;
  subjectId: string;
  capability: string;
  issuerId: string;
  issuedAt: number;
  /** Defaults to `issuedAt`. Must not be earlier than `issuedAt`. */
  notBefore?: number;
  /** Defaults to `null` (no expiry). When set, must be later than `notBefore`. */
  expiresAt?: number | null;
}

export interface EntitlementRequest {
  subjectId: string;
  capability: string;
  now: number;
}

export type EntitlementDenial =
  | 'invalid_request'
  | 'invalid_record'
  | 'unknown_issuer'
  | 'issuer_not_authorized'
  | 'subject_mismatch'
  | 'capability_mismatch'
  | 'revoked'
  | 'not_yet_valid'
  | 'expired';

export type EntitlementDecision =
  | { entitled: true; reason: 'granted' }
  | { entitled: false; reason: EntitlementDenial };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function isCapability(value: unknown): value is string {
  return typeof value === 'string' && CAPABILITY.test(value);
}

function isIssuerId(value: unknown): value is string {
  return typeof value === 'string' && ISSUER_ID.test(value);
}

const issuers = new Map<string, EntitlementIssuer>();

/** Registers an issuer and its explicit authority. Duplicate, malformed or empty authority is refused. */
export function registerEntitlementIssuer(issuer: EntitlementIssuer): void {
  const raw: unknown = issuer;
  if (!isRecord(raw)) throw new EntitlementError('invalid_issuer', 'entitlement issuer must be an object');
  const { id, authority } = raw;
  if (!isIssuerId(id)) throw new EntitlementError('invalid_issuer', 'invalid entitlement issuer id');
  if (issuers.has(id)) throw new EntitlementError('invalid_issuer', `entitlement issuer ${id} already registered`);
  if (!Array.isArray(authority) || authority.length === 0 || authority.length > MAX_ISSUER_CAPABILITIES) {
    throw new EntitlementError('invalid_issuer', `issuer authority must list 1..${MAX_ISSUER_CAPABILITIES} capabilities`);
  }
  const copy: string[] = [];
  for (const capability of authority) {
    if (!isCapability(capability)) throw new EntitlementError('invalid_issuer', 'invalid capability in issuer authority');
    if (copy.includes(capability)) throw new EntitlementError('invalid_issuer', 'duplicate capability in issuer authority');
    copy.push(capability);
  }
  issuers.set(id, Object.freeze({ id, authority: Object.freeze(copy) }));
}

/** The registered issuer (frozen), or undefined. */
export function getEntitlementIssuer(id: string): EntitlementIssuer | undefined {
  return issuers.get(id);
}

/** Ids of the explicitly registered issuers, sorted. Empty by default. */
export function entitlementIssuers(): string[] {
  return [...issuers.keys()].sort();
}

/** Test seam. */
export function _resetEntitlementIssuers_TEST_ONLY(): void {
  issuers.clear();
}

/** Creates a frozen grant. The issuer must be registered and authorised for the capability. */
export function issueEntitlement(input: IssueEntitlementInput): Entitlement {
  const raw: unknown = input;
  if (!isRecord(raw)) throw new EntitlementError('invalid_input', 'entitlement input must be an object');
  const { id, subjectId, capability, issuerId, issuedAt, notBefore, expiresAt } = raw;
  if (!isIdentifier(id)) throw new EntitlementError('invalid_input', 'invalid entitlement id');
  if (!isIdentifier(subjectId)) throw new EntitlementError('invalid_input', 'invalid entitlement subject');
  if (!isCapability(capability)) throw new EntitlementError('invalid_input', 'invalid entitlement capability');
  if (!isIssuerId(issuerId)) throw new EntitlementError('invalid_input', 'invalid entitlement issuer id');
  if (!isPositiveSafeInteger(issuedAt)) throw new EntitlementError('invalid_input', 'issuedAt must be a positive safe integer');

  let opens = issuedAt;
  if (notBefore !== undefined) {
    if (!isPositiveSafeInteger(notBefore) || notBefore < issuedAt) {
      throw new EntitlementError('invalid_input', 'notBefore must be a positive safe integer not earlier than issuedAt');
    }
    opens = notBefore;
  }

  let expires: number | null = null;
  if (expiresAt !== undefined && expiresAt !== null) {
    if (!isPositiveSafeInteger(expiresAt) || expiresAt <= opens) {
      throw new EntitlementError('invalid_input', 'expiresAt must be null or a positive safe integer later than notBefore');
    }
    expires = expiresAt;
  }

  const issuer = issuers.get(issuerId);
  if (!issuer) throw new EntitlementError('unknown_issuer', `entitlement issuer ${issuerId} is not registered`);
  if (!issuer.authority.includes(capability)) {
    throw new EntitlementError('issuer_not_authorized', `issuer ${issuerId} has no authority for ${capability}`);
  }

  return Object.freeze({
    id,
    subjectId,
    capability,
    issuerId,
    issuedAt,
    notBefore: opens,
    expiresAt: expires,
    revokedAt: null,
  });
}

/** Returns a canonical copy of an untrusted record, or null when any field is malformed. */
function parseEntitlement(record: unknown): Entitlement | null {
  if (!isRecord(record)) return null;
  const { id, subjectId, capability, issuerId, issuedAt, notBefore, expiresAt, revokedAt } = record;
  if (!isIdentifier(id) || !isIdentifier(subjectId) || !isCapability(capability) || !isIssuerId(issuerId)) return null;
  if (!isPositiveSafeInteger(issuedAt) || !isPositiveSafeInteger(notBefore) || notBefore < issuedAt) return null;

  let expires: number | null;
  if (expiresAt === null) expires = null;
  else if (isPositiveSafeInteger(expiresAt) && expiresAt > notBefore) expires = expiresAt;
  else return null;

  let revoked: number | null;
  if (revokedAt === null) revoked = null;
  else if (isPositiveSafeInteger(revokedAt) && revokedAt >= issuedAt) revoked = revokedAt;
  else return null;

  return { id, subjectId, capability, issuerId, issuedAt, notBefore, expiresAt: expires, revokedAt: revoked };
}

/** Decides whether `record` grants `request` at `request.now`. Never throws; fails closed. */
export function evaluateEntitlement(record: unknown, request: EntitlementRequest): EntitlementDecision {
  const req: unknown = request;
  if (!isRecord(req)) return { entitled: false, reason: 'invalid_request' };
  const { subjectId, capability, now } = req;
  if (!isIdentifier(subjectId) || !isCapability(capability) || !isPositiveSafeInteger(now)) {
    return { entitled: false, reason: 'invalid_request' };
  }

  const entitlement = parseEntitlement(record);
  if (!entitlement) return { entitled: false, reason: 'invalid_record' };

  const issuer = issuers.get(entitlement.issuerId);
  if (!issuer) return { entitled: false, reason: 'unknown_issuer' };
  if (!issuer.authority.includes(entitlement.capability)) return { entitled: false, reason: 'issuer_not_authorized' };
  if (entitlement.subjectId !== subjectId) return { entitled: false, reason: 'subject_mismatch' };
  if (entitlement.capability !== capability) return { entitled: false, reason: 'capability_mismatch' };
  if (entitlement.revokedAt !== null) return { entitled: false, reason: 'revoked' };
  if (now < entitlement.notBefore) return { entitled: false, reason: 'not_yet_valid' };
  if (entitlement.expiresAt !== null && now >= entitlement.expiresAt) return { entitled: false, reason: 'expired' };
  return { entitled: true, reason: 'granted' };
}

/** Returns a frozen copy with `revokedAt` set. A second revocation is refused. */
export function revokeEntitlement(entitlement: Entitlement, revokedAt: number): Entitlement {
  const parsed = parseEntitlement(entitlement);
  if (!parsed) throw new EntitlementError('invalid_input', 'cannot revoke an invalid entitlement record');
  if (!isPositiveSafeInteger(revokedAt) || revokedAt < parsed.issuedAt) {
    throw new EntitlementError('invalid_input', 'revokedAt must be a positive safe integer not earlier than issuedAt');
  }
  if (parsed.revokedAt !== null) throw new EntitlementError('already_revoked', 'entitlement is already revoked');
  return Object.freeze({ ...parsed, revokedAt });
}

/** True when any record in the list grants the request. Oversized or non-array lists fail closed. */
export function hasEntitlement(records: unknown, request: EntitlementRequest): boolean {
  if (!Array.isArray(records) || records.length > MAX_ENTITLEMENT_RECORDS) return false;
  const req: unknown = request;
  if (!isRecord(req)) return false;
  const { subjectId, capability, now } = req;
  if (!isIdentifier(subjectId) || !isCapability(capability) || !isPositiveSafeInteger(now)) return false;
  const checked: EntitlementRequest = { subjectId, capability, now };
  for (const record of records) {
    if (evaluateEntitlement(record, checked).entitled) return true;
  }
  return false;
}

/** Capabilities currently granted to `subjectId`, sorted and unique. Fails closed to an empty list. */
export function grantedCapabilities(records: unknown, subjectId: string, now: number): string[] {
  if (!Array.isArray(records) || records.length > MAX_ENTITLEMENT_RECORDS) return [];
  if (!isIdentifier(subjectId) || !isPositiveSafeInteger(now)) return [];
  const granted = new Set<string>();
  for (const record of records) {
    const parsed = parseEntitlement(record);
    if (!parsed || parsed.subjectId !== subjectId) continue;
    if (evaluateEntitlement(record, { subjectId, capability: parsed.capability, now }).entitled) granted.add(parsed.capability);
  }
  return [...granted].sort();
}
