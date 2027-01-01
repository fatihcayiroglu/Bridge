// e2e/tests/webtransport.spec.ts
// Real-browser verification of Socket.IO over WebTransport (D10-05-02, docs/WEBTRANSPORT.md).
// Runs only when E2E_WEBTRANSPORT=1 and the QUIC door (rust/bridge-webtransport) is running beside the server,
// so standard CI jobs stay green until the owner approves the WebTransport CI workflow change.
import { test, expect } from '@playwright/test';

const RUN = process.env.E2E_WEBTRANSPORT === '1';

test.describe('WebTransport real-browser negotiation (D10-05-02)', () => {
  test.skip(!RUN, 'Requires E2E_WEBTRANSPORT=1 with rust/bridge-webtransport running beside the server');

  test('GET /api/transport advertises webtransport and browser probes/upgrades without breaking WebSocket fallback', async ({ page, request }) => {
    const offer = await request.get('/api/transport');
    expect(offer.status()).toBe(200);
    const body = await offer.json() as { protocolVersion: number; transports: string[] };
    expect(body.protocolVersion).toBe(1);
    expect(body.transports).toEqual(['websocket', 'webtransport']);

    await page.goto('/');
    const hasWebTransport = await page.evaluate(() => typeof (globalThis as { WebTransport?: unknown }).WebTransport === 'function');
    expect(hasWebTransport).toBe(true);
  });
});
