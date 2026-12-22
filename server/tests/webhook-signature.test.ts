// P10 outgoing-webhook verification (receiver side of the existing wire format).
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
import crypto from 'crypto';
import {
  DEFAULT_WEBHOOK_TOLERANCE_MS,
  DeliveryReplayCache,
  signWebhookBody,
  verifyWebhookDelivery,
  type VerifyWebhookInput,
} from '../lib/webhookSignature';

const SECRET = 'whsec_test_value';
const NOW = 1_800_000_000_000;

function delivery(overrides: Partial<VerifyWebhookInput> & { body?: string } = {}): VerifyWebhookInput {
  const { body = JSON.stringify({ event: 'message:new', id: 'm1', timestamp: NOW }), ...rest } = overrides;
  return {
    secret: SECRET, rawBody: body, signatureHeader: signWebhookBody(SECRET, body), deliveryIdHeader: 'delivery-1', now: NOW, ...rest,
  };
}

describe('signWebhookBody', () => {
  it('matches the sender format: sha256=<hex HMAC-SHA256(secret, body)>', () => {
    const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update('{"a":1}').digest('hex');
    expect(signWebhookBody(SECRET, '{"a":1}')).toBe(expected);
    expect(signWebhookBody(SECRET, Buffer.from('{"a":1}'))).toBe(expected);
  });

  it('refuses an empty secret', () => {
    expect(() => signWebhookBody('', '{}')).toThrow('Invalid webhook secret');
  });
});

describe('verifyWebhookDelivery', () => {
  it('accepts an authentic, fresh delivery and marks the delivery id as unsigned', () => {
    expect(verifyWebhookDelivery(delivery())).toEqual({
      ok: true, deliveryId: 'delivery-1', deliveryIdSigned: false, timestamp: NOW,
      payload: { event: 'message:new', id: 'm1', timestamp: NOW },
    });
    const raw = delivery();
    expect(verifyWebhookDelivery({ ...raw, rawBody: Buffer.from(raw.rawBody as string) }).ok).toBe(true);
  });

  it.each([null, undefined, ''])('reports no_secret for the secret %p instead of accepting', (secret) => {
    expect(verifyWebhookDelivery(delivery({ secret }))).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('distinguishes a missing signature from a malformed one', () => {
    for (const signatureHeader of [undefined, null, '']) {
      expect(verifyWebhookDelivery(delivery({ signatureHeader }))).toEqual({ ok: false, reason: 'missing_signature' });
    }
    const valid = signWebhookBody(SECRET, '{}');
    for (const signatureHeader of [42, ['sha256=' + 'a'.repeat(64)], 'sha1=' + 'a'.repeat(40), valid.toUpperCase(), valid.slice(0, -1), ` ${valid}`]) {
      expect(verifyWebhookDelivery(delivery({ signatureHeader }))).toEqual({ ok: false, reason: 'malformed_signature' });
    }
  });

  it('rejects a wrong secret, a modified body and a re-serialised body', () => {
    const body = '{"event":"message:new",  "timestamp":' + NOW + '}';
    expect(verifyWebhookDelivery(delivery({ body, signatureHeader: signWebhookBody('other-secret', body) })))
      .toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(verifyWebhookDelivery(delivery({ body: body.replace('new', 'old'), signatureHeader: signWebhookBody(SECRET, body) })))
      .toEqual({ ok: false, reason: 'signature_mismatch' });
    // Same JSON value, different bytes: the signature covers the raw bytes.
    const reserialised = JSON.stringify(JSON.parse(body));
    expect(verifyWebhookDelivery(delivery({ body: reserialised, signatureHeader: signWebhookBody(SECRET, body) })))
      .toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('checks the signature before trusting anything in the body', () => {
    const forged = JSON.stringify({ timestamp: NOW });
    expect(verifyWebhookDelivery(delivery({ body: forged, signatureHeader: 'sha256=' + '0'.repeat(64) })))
      .toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it.each(['not json', '[1,2]', '"text"', 'null'])('rejects the correctly signed non-object body %p', (body) => {
    expect(verifyWebhookDelivery(delivery({ body }))).toEqual({ ok: false, reason: 'invalid_body' });
  });

  it.each(['{}', '{"timestamp":"1800000000000"}', '{"timestamp":0}', '{"timestamp":1.5}', '{"timestamp":-1}'])(
    'rejects the signed body %p without a usable timestamp',
    (body) => {
      expect(verifyWebhookDelivery(delivery({ body }))).toEqual({ ok: false, reason: 'missing_timestamp' });
    },
  );

  it('enforces the freshness window in both directions, inclusive at the edge', () => {
    const at = (timestamp: number) => verifyWebhookDelivery(delivery({ body: JSON.stringify({ timestamp }) }));
    expect(at(NOW - DEFAULT_WEBHOOK_TOLERANCE_MS).ok).toBe(true);
    expect(at(NOW + DEFAULT_WEBHOOK_TOLERANCE_MS).ok).toBe(true);
    expect(at(NOW - DEFAULT_WEBHOOK_TOLERANCE_MS - 1)).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(at(NOW + DEFAULT_WEBHOOK_TOLERANCE_MS + 1)).toEqual({ ok: false, reason: 'future_timestamp' });
    expect(verifyWebhookDelivery(delivery({ body: JSON.stringify({ timestamp: NOW - 2_000 }), toleranceMs: 1_000 })))
      .toEqual({ ok: false, reason: 'stale_timestamp' });
  });

  it('rejects an invalid tolerance and a malformed delivery id', () => {
    expect(() => verifyWebhookDelivery(delivery({ toleranceMs: 0 }))).toThrow('Invalid webhook tolerance');
    for (const deliveryIdHeader of [undefined, '', 'has space', 'x'.repeat(129), 42]) {
      expect(verifyWebhookDelivery(delivery({ deliveryIdHeader }))).toEqual({ ok: false, reason: 'invalid_delivery_id' });
    }
  });
});

describe('replay protection', () => {
  it('rejects the same signed bytes twice, even when the unsigned delivery id is changed', () => {
    const replayCache = new DeliveryReplayCache();
    expect(verifyWebhookDelivery(delivery({ replayCache })).ok).toBe(true);
    expect(verifyWebhookDelivery(delivery({ replayCache }))).toEqual({ ok: false, reason: 'replayed_delivery' });
    expect(verifyWebhookDelivery(delivery({ replayCache, deliveryIdHeader: 'attacker-chosen-id' })))
      .toEqual({ ok: false, reason: 'replayed_delivery' });
  });

  it('accepts a legitimate retry: same delivery id, new timestamp, new signature', () => {
    const replayCache = new DeliveryReplayCache();
    expect(verifyWebhookDelivery(delivery({ replayCache })).ok).toBe(true);
    const retryBody = JSON.stringify({ event: 'message:new', id: 'm1', timestamp: NOW + 30_000 });
    expect(verifyWebhookDelivery(delivery({ replayCache, body: retryBody, now: NOW + 30_000 }))).toMatchObject({ ok: true, deliveryId: 'delivery-1' });
  });

  it('does not record a delivery that failed verification', () => {
    const replayCache = new DeliveryReplayCache();
    const stale = delivery({ replayCache, now: NOW + DEFAULT_WEBHOOK_TOLERANCE_MS + 1 });
    expect(verifyWebhookDelivery(stale)).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(verifyWebhookDelivery(delivery({ replayCache })).ok).toBe(true);
  });

  it('forgets a signature after the window and stays bounded', () => {
    const cache = new DeliveryReplayCache(2);
    expect(cache.remember('a', 0, 100)).toBe(true);
    expect(cache.remember('a', 99, 100)).toBe(false);
    expect(cache.remember('a', 100, 100)).toBe(true);
    expect(cache.remember('b', 100, 100)).toBe(true);
    expect(cache.remember('c', 100, 100)).toBe(true); // full of live entries: the oldest ('a') is dropped
    expect(cache.remember('b', 150, 100)).toBe(false);
    expect(cache.remember('a', 150, 100)).toBe(true);
    expect(() => new DeliveryReplayCache(0)).toThrow('Invalid replay cache capacity');
  });
});
