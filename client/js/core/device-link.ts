// client/js/core/device-link.ts
// What both sides of signing in with a QR code share: how a code is read and written, what each refusal of
// the server says in words, and a code that arrived in the address (`/link-device#ABCDE-FGHJK`, the link
// inside the QR code, opened by a phone's own camera). The new device's side is `auth-device-link.ts`,
// the approving side `settings/tabs/DeviceLinkPart.svelte`; the rules are the server's (lib/deviceLink.ts).

import { t } from './i18n/index.ts';

/** Crockford's base 32, as the server makes them: no I, L, O or U. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const LINK_CODE_LENGTH = 10;

/** What was typed or read, as the ten letters of a code, or null. */
export function parseLinkCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 512) return null;
  let raw = input.trim();
  const hash = raw.lastIndexOf('#');
  if (hash >= 0) raw = raw.slice(hash + 1);
  const letters = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (letters.length !== LINK_CODE_LENGTH) return null;
  return [...letters].every((ch) => ALPHABET.includes(ch)) ? letters : null;
}

/** `ABCDE-FGHJK`. */
export function formatLinkCode(code: string): string {
  const bare = parseLinkCode(code) ?? code;
  return bare.length === LINK_CODE_LENGTH ? `${bare.slice(0, 5)}-${bare.slice(5)}` : bare;
}

/** Each refusal in words. Keys stay literal so that the usage check finds them. */
export function linkRefusalText(code: unknown, status = 0): string {
  switch (code) {
    case 'LINK_EXPIRED': return t('dl_err_expired');
    case 'LINK_DENIED': return t('dl_err_denied');
    case 'LINK_TAKEN': return t('dl_err_taken');
    case 'LINK_DECIDED': return t('dl_err_decided');
    case 'LINK_NOT_OPENED': return t('dl_err_not_opened');
    case 'LINK_REVOKED': return t('dl_err_revoked');
    case 'LINK_CODE_INVALID': return t('dl_err_code_invalid');
    case 'LINK_NOT_FOUND': return t('dl_err_not_found');
    case 'SIGN_IN_AGAIN': return t('dl_err_sign_in_again');
    default: return status === 429 ? t('dl_err_too_many') : t('dl_err_unavailable');
  }
}

// ── A code in the address ───────────────────────────────────────────────────

let pending: string | null = null;

/**
 * Takes a code out of the address once, at start: the code leaves the address bar (history, screen
 * sharing) and waits in memory until a signed-in screen asks for it.
 */
export function readLinkAddress(where: Pick<Location, 'pathname' | 'hash'> = window.location): boolean {
  if (where.pathname !== '/link-device') return false;
  pending = parseLinkCode(where.hash.slice(1));
  try { window.history.replaceState(null, '', '/'); } catch { /* an address that cannot be changed stays */ }
  return true;
}

/** The code from the address, once; null when there was none. */
export function takePendingLinkCode(): string | null {
  const code = pending;
  pending = null;
  return code;
}

export function hasPendingLinkCode(): boolean {
  return pending !== null;
}
