// client/js/core/consent-registry.ts — D10-37-12 Consent Management registry.
// Keeps an explicit, account-scoped record of every optional capability the user has agreed to
// (model downloads, AI assistance, external embeds, diagnostic exports), with timestamps and
// one-click revocation that also clears the underlying feature opt-in flag.

export type ConsentId =
  | 'local_transcription'
  | 'ai_assistance'
  | 'external_embeds'
  | 'diagnostics_export';

export interface ConsentRecord {
  id: ConsentId;
  granted: boolean;
  updatedAt: number;
  scope: 'device' | 'account';
}

export const CONSENT_IDS: readonly ConsentId[] = [
  'local_transcription',
  'ai_assistance',
  'external_embeds',
  'diagnostics_export',
];

const CONSENT_SCOPES: Record<ConsentId, 'device' | 'account'> = {
  local_transcription: 'device',
  ai_assistance: 'account',
  external_embeds: 'account',
  diagnostics_export: 'device',
};

const STORAGE_PREFIX = 'bridge.consents.v1.';
const TRANSCRIPTION_OPTIN_PREFIX = 'bridge.transcription.optin.';

export interface ConsentStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function keyFor(accountId: string): string {
  return `${STORAGE_PREFIX}${accountId}`;
}

function isConsentId(value: unknown): value is ConsentId {
  return typeof value === 'string' && (CONSENT_IDS as readonly string[]).includes(value);
}

function readMap(accountId: string, storage: ConsentStorageLike): Map<ConsentId, ConsentRecord> {
  const map = new Map<ConsentId, ConsentRecord>();
  const raw = storage.getItem(keyFor(accountId));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === 'object' &&
            isConsentId((item as Record<string, unknown>).id) &&
            typeof (item as Record<string, unknown>).granted === 'boolean' &&
            typeof (item as Record<string, unknown>).updatedAt === 'number'
          ) {
            const id = (item as { id: ConsentId }).id;
            map.set(id, {
              id,
              granted: (item as { granted: boolean }).granted,
              updatedAt: (item as { updatedAt: number }).updatedAt,
              scope: CONSENT_SCOPES[id],
            });
          }
        }
      }
    } catch {
      // Malformed JSON is treated as empty rather than granting any consent implicitly.
    }
  }
  // Reflect legacy on-device transcription opt-in if recorded before the unified registry.
  if (!map.has('local_transcription') && storage.getItem(`${TRANSCRIPTION_OPTIN_PREFIX}${accountId}`) === '1') {
    map.set('local_transcription', {
      id: 'local_transcription',
      granted: true,
      updatedAt: 0,
      scope: 'device',
    });
  }
  return map;
}

function writeMap(accountId: string, map: Map<ConsentId, ConsentRecord>, storage: ConsentStorageLike): void {
  storage.setItem(keyFor(accountId), JSON.stringify([...map.values()]));
}

/** List all known consents for an account, defaulting unrecorded items to granted=false. */
export function listConsents(accountId: string, storage: ConsentStorageLike = localStorage): ConsentRecord[] {
  const map = readMap(accountId, storage);
  return CONSENT_IDS.map((id) => map.get(id) ?? {
    id,
    granted: false,
    updatedAt: 0,
    scope: CONSENT_SCOPES[id],
  });
}

/** List only consents currently granted by this account. */
export function listGrantedConsents(accountId: string, storage: ConsentStorageLike = localStorage): ConsentRecord[] {
  return listConsents(accountId, storage).filter((r) => r.granted);
}

/** Explicitly grant a consent with a timestamp. */
export function grantConsent(
  accountId: string,
  id: ConsentId,
  storage: ConsentStorageLike = localStorage,
  now: number = Date.now(),
): ConsentRecord {
  const map = readMap(accountId, storage);
  const record: ConsentRecord = { id, granted: true, updatedAt: now, scope: CONSENT_SCOPES[id] };
  map.set(id, record);
  writeMap(accountId, map, storage);
  if (id === 'local_transcription') {
    storage.setItem(`${TRANSCRIPTION_OPTIN_PREFIX}${accountId}`, '1');
  }
  return record;
}

/** Explicitly revoke a previously granted consent and clear any linked opt-in flag. */
export function revokeConsent(
  accountId: string,
  id: ConsentId,
  storage: ConsentStorageLike = localStorage,
  now: number = Date.now(),
): ConsentRecord {
  const map = readMap(accountId, storage);
  const record: ConsentRecord = { id, granted: false, updatedAt: now, scope: CONSENT_SCOPES[id] };
  map.set(id, record);
  writeMap(accountId, map, storage);
  if (id === 'local_transcription') {
    storage.removeItem(`${TRANSCRIPTION_OPTIN_PREFIX}${accountId}`);
  }
  return record;
}

/** Remove all consent records for an account (account erasure / sign-out cleanup). */
export function clearAccountConsents(accountId: string, storage: ConsentStorageLike = localStorage): void {
  storage.removeItem(keyFor(accountId));
  storage.removeItem(`${TRANSCRIPTION_OPTIN_PREFIX}${accountId}`);
}
