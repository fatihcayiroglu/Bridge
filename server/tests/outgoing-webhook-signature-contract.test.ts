// P10: the reference signer/verifier (lib/webhookSignature.ts) must stay
// byte-compatible with the outgoing-webhook sender, which keeps its own HMAC call.
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
//
// The sender is deliberately NOT routed through the shared module yet: the live
// signing path stays on the code that has test evidence. This file is the gate
// for adopting the shared function later.
import crypto from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { signWebhookBody, verifyWebhookDelivery } from '../lib/webhookSignature';

const route = readFileSync(join(__dirname, '..', 'routes', 'outgoingWebhooks.ts'), 'utf8');
const SECRET = 'whsec_test_value';

/** The sender's formula, copied from routes/outgoingWebhooks.ts (asserted present below). */
const senderFormula = (secret: string, body: string): string =>
  'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

describe('outgoing webhook signature contract', () => {
  it('the live sender still uses its original, in-file HMAC implementation', () => {
    expect(route).toContain("return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');");
    expect(route).toContain("headers['X-Bridge-Signature'] = signPayload(webhook.secret, body)");
    expect(route).not.toContain('webhookSignature');
  });

  it.each([
    '{}',
    JSON.stringify({ event: 'message:new', id: 'm1', timestamp: 1_800_000_000_000 }),
    JSON.stringify({ event: 'message:new', content: 'çğıöşü — ünïcödé ✓ 🎉', timestamp: 1 }),
    JSON.stringify({ event: 'x', value: 'a'.repeat(100_000), timestamp: 2 }),
    '',
  ])('the shared signer produces exactly the sender\'s bytes for %#', (body) => {
    expect(signWebhookBody(SECRET, body)).toBe(senderFormula(SECRET, body));
    expect(signWebhookBody(SECRET, Buffer.from(body, 'utf8'))).toBe(senderFormula(SECRET, body));
  });

  it('agrees for secrets with non-ASCII characters', () => {
    const body = JSON.stringify({ timestamp: 3 });
    expect(signWebhookBody('gizli-anahtar-ğüş-🔑', body)).toBe(senderFormula('gizli-anahtar-ğüş-🔑', body));
  });

  it('documented difference: the sender is never called with an empty secret; the shared signer refuses one', () => {
    expect(route).toContain('if (webhook.secret) headers[');
    expect(() => signWebhookBody('', '{}')).toThrow('Invalid webhook secret');
  });

  it('a body built the way the sender builds it verifies with the reference verifier', () => {
    const now = 1_800_000_000_000;
    // Same construction as fireOutgoingWebhook: event, payload fields, then timestamp.
    expect(route).toContain('JSON.stringify({ event: eventName, ...objectPayload(payload), timestamp: Date.now() })');
    const body = JSON.stringify({ event: 'message:new', ...{ id: 'm1', channelId: 'c1' }, timestamp: now });
    expect(verifyWebhookDelivery({
      secret: SECRET, rawBody: body, signatureHeader: senderFormula(SECRET, body),
      deliveryIdHeader: '0b9c7f6e-3d1a-4f58-9a55-1f2f6a0f7c11', now: now + 1_000,
    })).toMatchObject({ ok: true, timestamp: now, payload: { event: 'message:new', id: 'm1', channelId: 'c1' } });
  });

  it('a payload that carries its own "timestamp" field cannot override the sender\'s', () => {
    // objectPayload is spread BEFORE timestamp, so the sender's clock always wins.
    const body = JSON.stringify({ event: 'e', ...{ timestamp: 1 }, timestamp: 1_800_000_000_000 });
    expect(JSON.parse(body).timestamp).toBe(1_800_000_000_000);
  });
});
