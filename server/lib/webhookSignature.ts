/**
 * P10 external API: verification of Bridge outgoing-webhook deliveries.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P10-STATUS.md). The sender
 * (`routes/outgoingWebhooks.ts`) is UNCHANGED and keeps its own, tested HMAC call.
 * (Round 2 briefly routed it through `signWebhookBody`; round 3 restored the
 * original so that no unverified code sits on the live signing path.) A contract
 * test pins that both produce the same bytes; the sender may adopt the shared
 * function once that test and the outgoing-webhook suites have passed.
 * This module implements the RECEIVER side of the existing wire format so that
 * integrations, the bot SDK and contract tests share one reference implementation:
 *
 *   X-Bridge-Signature: sha256=<hex HMAC-SHA256(secret, raw request body)>
 *   X-Bridge-Delivery:  <delivery id>
 *   body:               JSON object that includes a numeric `timestamp` (ms)
 *
 * Verification order matters:
 *   1. Compare the HMAC over the RAW bytes, in constant time. Parsing JSON first
 *      and re-serialising would verify different bytes than were signed.
 *   2. Only after the signature holds, read `timestamp` from the body and reject
 *      deliveries outside the tolerance (a captured request replayed later).
 *   3. Reject a SIGNATURE already seen inside the tolerance window (a captured
 *      request replayed immediately). The replay key is the signature, not the
 *      delivery id, because of the finding below.
 *
 * FINDING (existing wire format, unchanged here): `X-Bridge-Delivery` is not
 * covered by the signature; only the body is. Whoever can replay a captured
 * request can also change that header, so a replay check keyed on the delivery id
 * can be bypassed. The sender builds a new body (new `timestamp`) for every retry,
 * so a legitimate retry has a different signature while a replay has the same one.
 * Therefore:
 *   - replay protection uses the signature (the signed bytes);
 *   - the delivery id is returned for idempotent processing of legitimate retries
 *     and is marked `deliveryIdSigned: false`; a receiver must not use it for any
 *     security decision.
 * Signing the delivery id and timestamp in a versioned scheme is a wire-format
 * change and an owner decision (docs/p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md).
 * The verifier itself has no caller inside the server (the server only sends).
 *
 * A receiver without a configured secret cannot verify anything: that is reported
 * as `no_secret`, never as success.
 */
import crypto from 'crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'x-bridge-signature';
export const WEBHOOK_DELIVERY_HEADER = 'x-bridge-delivery';
export const DEFAULT_WEBHOOK_TOLERANCE_MS = 5 * 60_000;

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
const DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type WebhookRejection =
  | 'no_secret'
  | 'missing_signature'
  | 'malformed_signature'
  | 'signature_mismatch'
  | 'invalid_body'
  | 'missing_timestamp'
  | 'stale_timestamp'
  | 'future_timestamp'
  | 'invalid_delivery_id'
  | 'replayed_delivery';

export type WebhookVerification =
  | { ok: true; deliveryId: string; deliveryIdSigned: false; timestamp: number; payload: Record<string, unknown> }
  | { ok: false; reason: WebhookRejection };

/** The signature value the sender attaches for `rawBody`. */
export function signWebhookBody(secret: string, rawBody: string | Buffer): string {
  if (typeof secret !== 'string' || secret.length === 0) throw new TypeError('Invalid webhook secret');
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** Remembers verified signatures for the tolerance window (per process, bounded). */
export class DeliveryReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError('Invalid replay cache capacity');
  }

  /** Records the key; returns false when it was already recorded and has not expired. */
  remember(key: string, now: number, ttlMs: number): boolean {
    const expiresAt = this.seen.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.seen.delete(key);
    if (this.seen.size >= this.maxEntries) {
      for (const [id, expiry] of this.seen) if (expiry <= now) this.seen.delete(id);
      for (const id of this.seen.keys()) {
        if (this.seen.size < this.maxEntries) break;
        this.seen.delete(id);
      }
    }
    this.seen.set(key, now + ttlMs);
    return true;
  }
}

export interface VerifyWebhookInput {
  secret: string | null | undefined;
  /** The request body exactly as received, before any parsing. */
  rawBody: string | Buffer;
  signatureHeader: unknown;
  deliveryIdHeader: unknown;
  now: number;
  toleranceMs?: number;
  /** When given, a signature already verified inside the window is rejected as a replay. */
  replayCache?: DeliveryReplayCache;
}

export function verifyWebhookDelivery(input: VerifyWebhookInput): WebhookVerification {
  if (typeof input.secret !== 'string' || input.secret.length === 0) return { ok: false, reason: 'no_secret' };
  if (input.signatureHeader === undefined || input.signatureHeader === null || input.signatureHeader === '') {
    return { ok: false, reason: 'missing_signature' };
  }
  if (typeof input.signatureHeader !== 'string' || !SIGNATURE.test(input.signatureHeader)) {
    return { ok: false, reason: 'malformed_signature' };
  }
  const expected = Buffer.from(signWebhookBody(input.secret, input.rawBody), 'utf8');
  const received = Buffer.from(input.signatureHeader, 'utf8');
  // Same length is guaranteed by the grammar check above; timingSafeEqual would throw otherwise.
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_body' };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { ok: false, reason: 'invalid_body' };

  const timestamp = (payload as { timestamp?: unknown }).timestamp;
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0) return { ok: false, reason: 'missing_timestamp' };
  const tolerance = input.toleranceMs ?? DEFAULT_WEBHOOK_TOLERANCE_MS;
  if (!Number.isFinite(tolerance) || tolerance <= 0) throw new TypeError('Invalid webhook tolerance');
  if (input.now - timestamp > tolerance) return { ok: false, reason: 'stale_timestamp' };
  if (timestamp - input.now > tolerance) return { ok: false, reason: 'future_timestamp' };

  if (typeof input.deliveryIdHeader !== 'string' || !DELIVERY_ID.test(input.deliveryIdHeader)) {
    return { ok: false, reason: 'invalid_delivery_id' };
  }
  // The window covers both directions of clock skew, so a signature stays remembered for as long as it could verify.
  if (input.replayCache && !input.replayCache.remember(input.signatureHeader, input.now, tolerance * 2)) {
    return { ok: false, reason: 'replayed_delivery' };
  }
  return {
    ok: true,
    deliveryId: input.deliveryIdHeader,
    deliveryIdSigned: false,
    timestamp,
    payload: payload as Record<string, unknown>,
  };
}
