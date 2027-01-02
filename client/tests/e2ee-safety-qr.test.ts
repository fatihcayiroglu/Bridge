import { describe, it, expect } from 'vitest';
import {
  normalizeSafetyCode,
  encodeSafetyQrPayload,
  parseSafetyQrPayload,
  matchesSafetyQr,
  renderQrMatrix,
  safetyCodeQr,
} from '../js/core/e2ee/safety-qr.ts';

describe('E2EE safety code QR verification (D10-30-10)', () => {
  const sample60 = '12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 12345 67890';
  const bare60 = '123456789012345678901234567890123456789012345678901234567890';

  it('normalizes formatted safety codes and builds canonical payloads', () => {
    expect(normalizeSafetyCode(' 12345-67890 12345 ')).toBe('123456789012345');
    expect(encodeSafetyQrPayload(sample60)).toBe(`bridge-safety:v1:${bare60}`);
    expect(encodeSafetyQrPayload('12345')).toBeNull();
    expect(encodeSafetyQrPayload('123456789012abc')).toBeNull();
  });

  it('parses valid payloads and rejects foreign or malformed QR strings', () => {
    expect(parseSafetyQrPayload(`  bridge-safety:v1:${bare60}\n`)).toBe(bare60);
    expect(parseSafetyQrPayload('https://evil.example/123456789012')).toBeNull();
    expect(parseSafetyQrPayload('bridge-safety:v1:short')).toBeNull();
    expect(parseSafetyQrPayload('bridge-safety:v2:123456789012')).toBeNull();
  });

  it('compares local safety codes against scanned QR payloads accurately', () => {
    const payload = encodeSafetyQrPayload(sample60)!;
    expect(matchesSafetyQr(sample60, payload)).toBe(true);
    expect(matchesSafetyQr(bare60, payload)).toBe(true);
    // Single-digit flip fails
    expect(matchesSafetyQr(bare60, payload.slice(0, -1) + '1')).toBe(false);
    // Length mismatch or invalid payload fails
    expect(matchesSafetyQr('123456789012', payload)).toBe(false);
    expect(matchesSafetyQr('', payload)).toBe(false);
    expect(matchesSafetyQr(sample60, 'not-a-bridge-qr')).toBe(false);
  });

  it('generates valid QR matrices across Versions 1..6 with finder patterns, timing patterns, and SVG path', () => {
    // Version 1 (short payload)
    const v1 = renderQrMatrix('bridge-v1');
    expect(v1).not.toBeNull();
    expect(v1!.version).toBe(1);
    expect(v1!.size).toBe(21);
    // Top-left finder center (3,3) must be dark, separator (7,3) light, dark module (8, size-8) dark
    expect(v1!.modules[3 * 21 + 3]).toBe(1);
    expect(v1!.modules[3 * 21 + 7]).toBe(0);
    expect(v1!.modules[(21 - 8) * 21 + 8]).toBe(1);
    expect(v1!.svgPath).toContain('M4,4h1v1h-1z');

    // Version 4 (standard 60-digit Bridge safety code -> 77-byte payload)
    const qr60 = safetyCodeQr(sample60);
    expect(qr60).not.toBeNull();
    expect(qr60!.version).toBe(4);
    expect(qr60!.size).toBe(33);
    expect(qr60!.svgPath.length).toBeGreaterThan(500);

    // Version 6 (multi-block 110-digit safety code -> 127-byte payload)
    const qr110 = safetyCodeQr('9'.repeat(110));
    expect(qr110).not.toBeNull();
    expect(qr110!.version).toBe(6);
    expect(qr110!.size).toBe(41);

    // Empty or oversized payloads return null
    expect(renderQrMatrix('')).toBeNull();
    expect(renderQrMatrix('x'.repeat(200))).toBeNull();
    expect(safetyCodeQr('invalid')).toBeNull();
  });
});
