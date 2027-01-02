import { describe, it, expect } from 'vitest';
import {
  CONSENT_IDS,
  listConsents,
  listGrantedConsents,
  grantConsent,
  revokeConsent,
  clearAccountConsents,
  type ConsentStorageLike,
} from '../js/core/consent-registry.ts';

function memoryStorage(): ConsentStorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe('consent registry (D10-37-12)', () => {
  it('defaults all consents to granted=false when unrecorded', () => {
    const store = memoryStorage();
    const all = listConsents('u-1', store);
    expect(all.map((r) => r.id)).toEqual([...CONSENT_IDS]);
    expect(all.every((r) => r.granted === false)).toBe(true);
    expect(listGrantedConsents('u-1', store)).toEqual([]);
  });

  it('grants, lists, and revokes consents per account without cross-account bleed', () => {
    const store = memoryStorage();
    grantConsent('u-1', 'ai_assistance', store, 1_700_000_000_000);
    grantConsent('u-1', 'local_transcription', store, 1_700_000_001_000);

    expect(listGrantedConsents('u-1', store).map((r) => r.id)).toEqual(['local_transcription', 'ai_assistance']);
    expect(listGrantedConsents('u-2', store)).toEqual([]);
    expect(store.getItem('bridge.transcription.optin.u-1')).toBe('1');

    const revoked = revokeConsent('u-1', 'local_transcription', store, 1_700_000_002_000);
    expect(revoked).toEqual({
      id: 'local_transcription',
      granted: false,
      updatedAt: 1_700_000_002_000,
      scope: 'device',
    });
    expect(store.getItem('bridge.transcription.optin.u-1')).toBeNull();
    expect(listGrantedConsents('u-1', store).map((r) => r.id)).toEqual(['ai_assistance']);
  });

  it('reflects legacy local_transcription opt-in and handles malformed storage safely', () => {
    const store = memoryStorage();
    store.setItem('bridge.transcription.optin.u-legacy', '1');
    store.setItem('bridge.consents.v1.u-legacy', '{not-json');

    const granted = listGrantedConsents('u-legacy', store);
    expect(granted).toEqual([
      { id: 'local_transcription', granted: true, updatedAt: 0, scope: 'device' },
    ]);

    clearAccountConsents('u-legacy', store);
    expect(listGrantedConsents('u-legacy', store)).toEqual([]);
  });

  it('ignores non-array payloads and malformed entries, and supports default storage and timestamps', () => {
    const store = memoryStorage();
    store.setItem('bridge.consents.v1.u-edge', JSON.stringify({ not: 'an-array' }));
    expect(listGrantedConsents('u-edge', store)).toEqual([]);

    store.setItem('bridge.consents.v1.u-edge', JSON.stringify([
      null,
      'bad',
      { id: 'unknown_id', granted: true, updatedAt: 1 },
      { id: 'external_embeds', granted: 'yes', updatedAt: 1 },
      { id: 'external_embeds', granted: true, updatedAt: 'now' },
      { id: 'external_embeds', granted: true, updatedAt: 42 },
    ]));
    expect(listGrantedConsents('u-edge', store)).toEqual([
      { id: 'external_embeds', granted: true, updatedAt: 42, scope: 'account' },
    ]);

    const revoked = revokeConsent('u-edge', 'external_embeds', store);
    expect(revoked.granted).toBe(false);
    expect(revoked.updatedAt).toBeGreaterThan(0);

    // Exercise default localStorage / Date.now() parameters
    clearAccountConsents('u-default');
    const granted = grantConsent('u-default', 'diagnostics_export');
    expect(granted.granted).toBe(true);
    expect(listGrantedConsents('u-default').map((r) => r.id)).toEqual(['diagnostics_export']);
    clearAccountConsents('u-default');
    expect(listConsents('u-default').every((r) => !r.granted)).toBe(true);
  });
});
