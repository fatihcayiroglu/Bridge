// client/js/core/e2ee/passkey-key.ts — the key of encrypted conversations in this browser, from a passkey.
//
// A browser has no key store of its own (ADR-0016), so the key is never kept: every time the device opens, the
// person's passkey gives it again through the WebAuthn PRF extension, for a salt that names the account. HKDF makes
// the 32 bytes that seal the device's rows out of it. Nothing of this reaches the server; the assertion is not sent.
//
// The same passkey always gives the same key; another passkey would be another device. So the passkey that was used
// is remembered here (its id only, which is no secret) and asked for again. Without PRF there is no key, and
// encryption stays off in this browser.

const INFO = 'bridge-e2ee device key v1';
const REMEMBERED = 'bridge-e2ee-passkey:';
const TIMEOUT = 60_000;

export type DeviceKey =
  | { ok: true; key: string; credential: string }
  | { ok: false; reason: 'unsupported' | 'no-prf' | 'cancelled' | 'failed' };

export interface PasskeyHost {
  credentials?: Pick<CredentialsContainer, 'get'> | null;
  subtle?: SubtleCrypto;
  random?: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  rpId?: string;
}

const encoder = new TextEncoder();

function toB64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function toB64url(bytes: Uint8Array): string {
  return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const plain = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i += 1) out[i] = plain.charCodeAt(i);
  return out;
}

function hostOf(host: PasskeyHost): Required<Omit<PasskeyHost, 'rpId' | 'credentials' | 'storage'>> & Pick<PasskeyHost, 'rpId' | 'credentials' | 'storage'> {
  let storage: PasskeyHost['storage'] = host.storage;
  if (storage === undefined) {
    try { storage = globalThis.localStorage ?? null; } catch { storage = null; }
  }
  return {
    credentials: host.credentials === undefined ? globalThis.navigator?.credentials ?? null : host.credentials,
    subtle: host.subtle ?? globalThis.crypto.subtle,
    random: host.random ?? ((bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes)),
    storage,
    rpId: host.rpId,
  };
}

/** The salt the passkey is asked with: the same for one account in every browser, never another account's. */
export async function saltFor(user: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle.digest('SHA-256', encoder.encode(`bridge-e2ee/v1/device-key/${user}`)));
}

/** The key from the PRF output: 32 bytes, as base64 for the module. */
export async function keyFrom(prf: BufferSource, user: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const base = await subtle.importKey('raw', prf, 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(`${INFO}\u0000${user}`) },
    base,
    256,
  );
  const bytes = new Uint8Array(bits);
  const key = toB64(bytes);
  bytes.fill(0);
  return key;
}

/** The passkey this browser opened its device with, if any. */
export function rememberedPasskey(user: string, host: PasskeyHost = {}): string | null {
  try { return hostOf(host).storage?.getItem(REMEMBERED + user) ?? null; } catch { return null; }
}

export function forgetPasskey(user: string, host: PasskeyHost = {}): void {
  try { hostOf(host).storage?.removeItem(REMEMBERED + user); } catch { /* nothing kept */ }
}

/** Asks the passkey for the key. Call it from what the person pressed: browsers ask for a gesture. */
export async function deviceKey(user: string, host: PasskeyHost = {}): Promise<DeviceKey> {
  const h = hostOf(host);
  if (!h.credentials?.get || typeof globalThis.PublicKeyCredential === 'undefined') return { ok: false, reason: 'unsupported' };
  const remembered = rememberedPasskey(user, host);
  const id = remembered ? fromB64url(remembered) : null;
  const salt = await saltFor(user, h.subtle);
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: h.random(new Uint8Array(32)),
    timeout: TIMEOUT,
    userVerification: 'required',
    allowCredentials: id ? [{ type: 'public-key', id }] : [],
    extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    ...(h.rpId ? { rpId: h.rpId } : {}),
  };
  let credential: PublicKeyCredential | null;
  try {
    credential = (await h.credentials.get({ publicKey })) as PublicKeyCredential | null;
  } catch (error) {
    const name = (error as { name?: string })?.name;
    return { ok: false, reason: name === 'NotAllowedError' || name === 'AbortError' ? 'cancelled' : 'failed' };
  }
  if (!credential) return { ok: false, reason: 'cancelled' };
  const results = credential.getClientExtensionResults() as { prf?: { results?: { first?: BufferSource } } };
  const first = results.prf?.results?.first;
  if (!first) return { ok: false, reason: 'no-prf' };
  const key = await keyFrom(first, user, h.subtle);
  const used = toB64url(new Uint8Array(credential.rawId));
  try { h.storage?.setItem(REMEMBERED + user, used); } catch { /* asked for next time */ }
  return { ok: true, key, credential: used };
}
