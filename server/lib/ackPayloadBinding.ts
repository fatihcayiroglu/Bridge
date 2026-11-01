// server/lib/ackPayloadBinding.ts
// P7: durable payload binding for the per-user message ACK idempotency key.
//
// An ackId identifies ONE delivery payload, not just "some message by this
// user in this channel". Without a persisted binding, a replay of the same
// ackId with different content was still acknowledged as the original
// message: the server answered "delivered" for content it never persisted.
//
// The fingerprint is computed from the payload BOTH at first send and at
// replay, and stored next to the ackId in the durable row (migrations_pg/085).
// The stored row's CURRENT content is deliberately never compared: a valid
// retry after a later edit must still be acknowledged. Rows written before
// migration 085 carry no fingerprint and keep the pre-binding behaviour.

import { createHash } from 'crypto';

/**
 * The payload fields that define "the same message" for ACK idempotency.
 * Scope fields (userId/channelId/serverId) are bound separately by the
 * durable per-user lookup and `priorDeliveryIsBound`; the echo-only
 * `_tmpId` is a rendering hint, not content.
 */
export interface AckPayloadSource {
  type?: unknown;
  content?: unknown;
  fileUrl?: unknown;
  fileName?: unknown;
  fileType?: unknown;
  stickerPackId?: unknown;
  stickerId?: unknown;
  encryptedContent?: unknown;
  iv?: unknown;
  replyToId?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Deterministic SHA-256 over the canonical payload projection. The object
 * literal fixes the key order, so `JSON.stringify` is stable across sends,
 * processes and Node versions. Type-irrelevant fields are projected to ''
 * so an absent field and an explicitly empty one fingerprint identically —
 * the client's outbox replays exactly what it first sent
 * (client/js/core/message-composer-policy.ts `outboxPayload`).
 */
export function ackPayloadFingerprint(payload: AckPayloadSource): string {
  const type = text(payload.type) || 'normal';
  const projection = {
    type,
    content: type === 'e2ee' ? '' : text(payload.content),
    fileUrl: type === 'file' ? text(payload.fileUrl) : '',
    fileName: type === 'file' ? text(payload.fileName) : '',
    fileType: type === 'file' ? text(payload.fileType) : '',
    stickerPackId: type === 'sticker' ? text(payload.stickerPackId) : '',
    stickerId: type === 'sticker' ? text(payload.stickerId) : '',
    encryptedContent: type === 'e2ee' ? text(payload.encryptedContent) : '',
    iv: type === 'e2ee' ? text(payload.iv) : '',
    replyToId: text(payload.replyToId),
  };
  return createHash('sha256').update(JSON.stringify(projection)).digest('hex');
}
