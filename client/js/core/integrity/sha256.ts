// client/js/core/integrity/sha256.ts
//
// The one place in the client that hashes bytes. Integrity checks only (P8-07 model download, X-P8-G chunk
// uploads): digests only, no keys, no ciphers (enforced by the client crypto-truthfulness test).

/** True when the platform can hash (Web Crypto needs a secure context: https or localhost). */
export function canHash(): boolean {
  return typeof globalThis.crypto?.subtle?.digest === 'function';
}

/** Lowercase hex SHA-256 of the bytes. */
export async function sha256Hex(bytes: ArrayBuffer | ArrayBufferView): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}
