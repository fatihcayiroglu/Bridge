// server/lib/totpSecret.ts — the secret of an authenticator app, sealed before it is kept.
//
// Whoever reads the database (a stolen backup, an injection) must not be able to make codes with it. AES-256-GCM under
// a key of its own, derived from AP_ENCRYPTION_KEY, and bound to the account: a sealed secret copied into the row of
// somebody else opens nothing. A server without that key keeps the secret as before; what was kept that way stays
// readable and is sealed the next time a code is accepted. Whoever loses the key signs in with a recovery code.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const MARK = 'v1:';

function sealingKey(): Buffer | null {
  const raw = process.env.AP_ENCRYPTION_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(raw)) return null;
  return Buffer.from(hkdfSync('sha256', Buffer.from(raw, 'hex'), '', 'bridge-totp-secret-v1', 32));
}

export function sealTotpSecret(secret: string, userId: string): string {
  const key = sealingKey();
  if (!key) return secret;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(userId));
  const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return MARK + Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

/** Null when it cannot be opened: then no code of an app is right. */
export function openTotpSecret(kept: unknown, userId: string): string | null {
  if (typeof kept !== 'string' || !kept) return null;
  if (!kept.startsWith(MARK)) return kept;
  const key = sealingKey();
  if (!key) return null;
  try {
    const bytes = Buffer.from(kept.slice(MARK.length), 'base64url');
    const open = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(userId)).setAuthTag(bytes.subarray(12, 28));
    return open.update(bytes.subarray(28), undefined, 'utf8') + open.final('utf8');
  } catch { return null; }
}

/** Kept in the open, though this server could seal it. */
export const wantsSealing = (kept: unknown): kept is string =>
  typeof kept === 'string' && !!kept && !kept.startsWith(MARK) && sealingKey() !== null;
