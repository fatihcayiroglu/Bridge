// e2e/tests/webtransport.spec.ts
// Real-browser verification of Socket.IO over WebTransport (D10-05-02, docs/WEBTRANSPORT.md).
// Runs in the dedicated `webtransport` Playwright project when E2E_WEBTRANSPORT=1 with
// rust/bridge-webtransport running beside the Bridge server using a short-lived ECDSA test cert
// pinned exclusively via W3C `serverCertificateHashes` (never disabling global TLS verification).
import { test, expect } from '@playwright/test';
import { getTokens } from '../helpers/bridge';

const RUN = process.env.E2E_WEBTRANSPORT === '1';
const WT_URL = process.env.E2E_WEBTRANSPORT_URL || 'https://127.0.0.1:4443/socket.io/?EIO=4&transport=webtransport';
const CERT_HASH_B64 = process.env.E2E_WEBTRANSPORT_CERT_HASH || '';

test.describe('WebTransport real-browser negotiation and data transfer (D10-05-02)', () => {
  test.skip(!RUN, 'Requires E2E_WEBTRANSPORT=1 with rust/bridge-webtransport running beside the server');

  test('advertises webtransport, completes QUIC/HTTP3 handshake, exchanges Engine.IO/Socket.IO frames, and closes cleanly', async ({ page, request }) => {
    expect(CERT_HASH_B64, 'E2E_WEBTRANSPORT_CERT_HASH must be set for the short-lived test certificate').toBeTruthy();

    const offer = await request.get('/api/transport');
    expect(offer.status()).toBe(200);
    const body = await offer.json() as { protocolVersion: number; transports: string[] };
    expect(body.protocolVersion).toBe(1);
    expect(body.transports).toEqual(['websocket', 'webtransport']);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const token = getTokens().alice;

    const result = await page.evaluate(async ({ wtUrl, certHashB64, authToken }) => {
      const decodeB64 = (b64: string): Uint8Array<ArrayBuffer> => {
        const bin = atob(b64);
        const bytes = new Uint8Array(new ArrayBuffer(bin.length));
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      };
      const frameText = (text: string): Uint8Array => {
        const payload = new TextEncoder().encode(text);
        if (payload.length >= 126) throw new Error('Test frame too large for 1-byte length header');
        const out = new Uint8Array(1 + payload.length);
        out[0] = payload.length;
        out.set(payload, 1);
        return out;
      };
      const readPacket = async (reader: ReadableStreamDefaultReader<Uint8Array>, buf: number[]): Promise<string> => {
        const ensure = async (n: number) => {
          while (buf.length < n) {
            const { done, value } = await reader.read();
            if (done || !value) throw new Error('WebTransport stream closed before packet completed');
            for (const b of value) buf.push(b);
          }
        };
        await ensure(1);
        const first = buf.shift()!;
        let len = first & 0x7f;
        if (len === 126) {
          await ensure(2);
          len = (buf.shift()! << 8) | buf.shift()!;
        } else if (len === 127) {
          throw new Error('Unexpected 64-bit length frame in test');
        }
        await ensure(len);
        const bytes = new Uint8Array(buf.splice(0, len));
        return new TextDecoder().decode(bytes);
      };

      const WT = (globalThis as unknown as {
        WebTransport: new (url: string, opts?: { serverCertificateHashes?: Array<{ algorithm: string; value: BufferSource }> }) => {
          ready: Promise<void>;
          closed: Promise<{ closeCode?: number; reason?: string }>;
          close(info?: { closeCode?: number; reason?: string }): void;
          createBidirectionalStream(): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
        };
      }).WebTransport;

      const certHash = decodeB64(certHashB64);
      const wt = new WT(wtUrl, {
        serverCertificateHashes: [{ algorithm: 'sha-256', value: certHash }],
      });
      await wt.ready;

      const stream = await wt.createBidirectionalStream();
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      const buf: number[] = [];

      // 1. Engine.IO v4 open packet ("0") -> server replies with 0{"sid":...,"pingInterval":...}
      await writer.write(frameText('0'));
      const openPacket = await readPacket(reader, buf);

      // 2. Socket.IO namespace connect ("40" with auth token) -> server replies with 40{"sid":...}
      const connectPayload = `40${JSON.stringify({ token: authToken })}`;
      const connectBytes = new TextEncoder().encode(connectPayload);
      const header = connectBytes.length < 126
        ? new Uint8Array([connectBytes.length])
        : new Uint8Array([126, (connectBytes.length >> 8) & 0xff, connectBytes.length & 0xff]);
      const fullFrame = new Uint8Array(header.length + connectBytes.length);
      fullFrame.set(header, 0);
      fullFrame.set(connectBytes, header.length);
      await writer.write(fullFrame);

      const namespaceReply = await readPacket(reader, buf);

      // 3. Clean session close
      wt.close({ closeCode: 0, reason: 'e2e-complete' });
      const closedInfo = await wt.closed;
      return { openPacket, namespaceReply, closedCleanly: closedInfo !== undefined };
    }, { wtUrl: WT_URL, certHashB64: CERT_HASH_B64, authToken: token });

    expect(result.openPacket.startsWith('0{'), `Expected Engine.IO open packet, got: ${result.openPacket}`).toBe(true);
    const openJson = JSON.parse(result.openPacket.slice(1)) as { sid?: string; pingInterval?: number };
    expect(typeof openJson.sid).toBe('string');
    expect(openJson.sid!.length).toBeGreaterThan(4);
    expect(typeof openJson.pingInterval).toBe('number');

    expect(result.namespaceReply.startsWith('40{'), `Expected Socket.IO namespace ack, got: ${result.namespaceReply}`).toBe(true);
    expect(result.closedCleanly).toBe(true);
  });

  test('rejects invalid path and rejects tampered certificate hash (strict TLS verification intact)', async ({ page }) => {
    expect(CERT_HASH_B64).toBeTruthy();
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const baseOrigin = new URL(WT_URL).origin;
    const errors = await page.evaluate(async ({ origin, wtUrl, certHashB64 }) => {
      const decodeB64 = (b64: string): Uint8Array<ArrayBuffer> => {
        const bin = atob(b64);
        const bytes = new Uint8Array(new ArrayBuffer(bin.length));
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      };
      const WT = (globalThis as unknown as {
        WebTransport: new (url: string, opts?: { serverCertificateHashes?: Array<{ algorithm: string; value: BufferSource }> }) => {
          ready: Promise<void>;
          close(): void;
        };
      }).WebTransport;

      const goodHash = decodeB64(certHashB64);
      const badHash = new Uint8Array(new ArrayBuffer(goodHash.length));
      badHash.set(goodHash);
      badHash[0] = (badHash[0]! ^ 0xff) & 0xff;

      let badPathError = '';
      try {
        const wt = new WT(`${origin}/not-socket-io`, {
          serverCertificateHashes: [{ algorithm: 'sha-256', value: goodHash }],
        });
        await wt.ready;
        wt.close();
      } catch (err) {
        badPathError = String(err);
      }

      let badHashError = '';
      try {
        const wt = new WT(wtUrl, {
          serverCertificateHashes: [{ algorithm: 'sha-256', value: badHash }],
        });
        await wt.ready;
        wt.close();
      } catch (err) {
        badHashError = String(err);
      }

      return { badPathError, badHashError };
    }, { origin: baseOrigin, wtUrl: WT_URL, certHashB64: CERT_HASH_B64 });

    expect(errors.badPathError, 'Non-Socket.IO WebTransport path must be rejected by bridge-webtransport').toBeTruthy();
    expect(errors.badPathError).not.toContain('Content Security Policy');
    expect(errors.badHashError, 'Tampered certificate hash must be rejected by Chromium TLS verification').toBeTruthy();
    expect(errors.badHashError).not.toContain('Content Security Policy');
  });
});
