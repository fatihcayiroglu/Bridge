// server/lib/passkeyKinds.ts — what a passkey lives in, in words its owner recognises.
//
// Names from the public list passkeydeveloper/passkey-authenticator-aaguids (read 2026-12-26). Bridge asks for no
// attestation, so an authenticator says itself what it is: good enough to tell passkeys apart, never a reason to
// trust one more than another.
export type PasskeyKind = 'device' | 'phone' | 'security_key' | 'password_manager' | 'unknown';

const PRODUCTS: Record<string, readonly [name: string, kind: PasskeyKind]> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': ['Apple Passwords', 'password_manager'],
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': ['iCloud Keychain', 'password_manager'],
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': ['Google Password Manager', 'password_manager'],
  'd3452668-01fd-4c12-926c-83a4204853aa': ['Microsoft Password Manager', 'password_manager'],
  'bada5566-a7aa-401f-bd96-45619a55120d': ['1Password', 'password_manager'],
  'd548826e-79b4-db40-a3d8-11116f7e8349': ['Bitwarden', 'password_manager'],
  '531126d6-e717-415c-9320-3d9aa6981239': ['Dashlane', 'password_manager'],
  'fdb141b2-5d84-443e-8a35-4698c205a502': ['KeePassXC', 'password_manager'],
  '50726f74-6f6e-5061-7373-50726f746f6e': ['Proton Pass', 'password_manager'],
  'b84e4048-15dc-4dd0-8640-f4f60813c8af': ['NordPass', 'password_manager'],
  'b78a0a55-6ef8-d246-a042-ba0f6d55050c': ['LastPass', 'password_manager'],
  '0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6': ['Keeper', 'password_manager'],
  'f3809540-7f14-49c1-a8b3-8f813b225541': ['Enpass', 'password_manager'],
  '08987058-cadc-4b81-b6e1-30de50dcbe96': ['Windows Hello', 'device'],
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': ['Windows Hello', 'device'],
  'adce0002-35bc-c60a-648b-0b25f1f05503': ['Chrome (Mac)', 'device'],
  '771b48fd-d3d4-4f74-9232-fc157ab0507a': ['Edge (Mac)', 'device'],
  'cb69481e-8ff7-4039-93ec-0a2729a154a8': ['YubiKey 5', 'security_key'],
  'ee882879-721c-4913-9775-3dfcce97072a': ['YubiKey 5', 'security_key'],
  'fa2b99dc-9e39-4257-8f92-4a30d23c4118': ['YubiKey 5 NFC', 'security_key'],
  '2fc0579f-8113-47ea-b116-bb5a8db9202a': ['YubiKey 5 NFC', 'security_key'],
  'd8522d9f-575b-4866-88a9-ba99fa02f35b': ['YubiKey Bio', 'security_key'],
  'f8a011f3-8c0a-4d15-8006-17111f9edc7d': ['Security Key by Yubico', 'security_key'],
};
const KIND_OF = new Map(Object.values(PRODUCTS));
const KINDS: readonly PasskeyKind[] = ['device', 'phone', 'security_key', 'password_manager', 'unknown'];

/** What is kept as `deviceType`: the product when it is known, else the kind of place. */
export function passkeyPlace(aaguid: Buffer | null | undefined, attachment: unknown, transports: readonly string[]): string {
  const hex = aaguid?.toString('hex') ?? '';
  const product = PRODUCTS[hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')];
  if (product) return product[0];
  if (attachment === 'platform') return 'device';
  const has = (...ways: string[]) => ways.some((way) => transports.includes(way));
  // A phone is reached over the air from another device, and tells it so.
  if (has('hybrid', 'cable', 'internal')) return 'phone';
  return attachment === 'cross-platform' || has('usb', 'nfc', 'ble', 'smart-card') ? 'security_key' : 'unknown';
}

/** Of what is kept, also by earlier versions, whose words for the same were 'Platform Authenticator' and 'Security Key'. */
export function describePasskey(kept: unknown): { kind: PasskeyKind; product: string | null } {
  const word = typeof kept === 'string' ? kept : '';
  if (KINDS.includes(word as PasskeyKind)) return { kind: word as PasskeyKind, product: null };
  const known = KIND_OF.get(word);
  if (known) return { kind: known, product: word };
  if (word === 'Platform Authenticator') return { kind: 'device', product: null };
  if (word === 'Security Key') return { kind: 'security_key', product: null };
  return { kind: 'unknown', product: null };
}

/**
 * What the passkeys of an account are worth when no password opens it. `usable`: those that sign in without a name being typed;
 * the ones earlier versions made are not surely so. `places`: in how many separate places they live, as far as that is known.
 * Two in the same device, or in the same password manager, are lost together, and nothing tells two devices of one kind apart,
 * so they count once. A security key holds one passkey of an account, so two of them are two things.
 */
export function waysIn(kept: readonly unknown[]): { usable: number; places: number } {
  const usable = kept.filter((word) => word !== 'Platform Authenticator' && word !== 'Security Key');
  const places = new Set<unknown>();
  usable.forEach((word, i) => {
    const { kind } = describePasskey(word);
    if (kind === 'security_key') places.add(i);
    else if (kind === 'password_manager') places.add(word);
    else if (kind !== 'unknown') places.add(kind);
  });
  return { usable: usable.length, places: places.size || Math.min(usable.length, 1) };
}
