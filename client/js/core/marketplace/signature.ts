// client/js/core/marketplace/signature.ts — whether somebody signed a text with an Ed25519 key. It only checks: no secret key is here,
// and nothing is made unreadable (a test holds it to that).

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** null: this browser cannot tell. Then what was signed is not to be used either. */
export async function signedBy(publicKey: string, message: string, signature: string): Promise<boolean | null> {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const key = await crypto.subtle.importKey('raw', bytesOf(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, bytesOf(signature), new TextEncoder().encode(message));
  } catch (cause) {
    return (cause as Error)?.name === 'NotSupportedError' ? null : false;
  }
}
