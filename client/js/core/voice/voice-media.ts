import { getAPI } from '../globals.ts';

const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const VOICE_UPLOAD = /^\/uploads\/vm_\d+_[a-f0-9]{8}\.(?:webm|ogg|m4a)$/i;
const VOICE_MIME = /^audio\/(?:webm|ogg|mp4)$/i;

/** The native media element does not use the shell's authenticated API request path. */
export function crossOriginVoiceUpload(src: string): string | null {
  try {
    const api = new URL(getAPI(), location.origin);
    const url = new URL(src, location.origin);
    const root = api.pathname.replace(/\/+$/, '');
    if (url.origin !== api.origin || url.origin === location.origin || !url.pathname.startsWith(`${root}/`)) return null;
    if (!VOICE_UPLOAD.test(url.pathname.slice(root.length))) return null;
    return url.href;
  } catch {
    return null;
  }
}

export async function fetchProtectedVoice(
  src: string,
  apiFetch: (url: string, options: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<Blob> {
  const response = await apiFetch(src, { signal, redirect: 'error', cache: 'no-store' });
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim() ?? '';
  const length = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !VOICE_MIME.test(type) || length > MAX_VOICE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Voice response unavailable');
  }
  if (!response.body) {
    // CapacitorHttp (packaged Android/iOS shell) answers fetch from native code; its Response exposes the
    // bytes only as a whole buffer. Same limits apply; nothing is streamed or cached elsewhere.
    const whole = new Uint8Array(await response.arrayBuffer());
    if (whole.byteLength > MAX_VOICE_BYTES) throw new Error('Voice response exceeds the upload limit');
    if (whole.byteLength === 0) throw new Error('Voice response is empty');
    return new Blob([whole], { type });
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_VOICE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Voice response exceeds the upload limit');
      }
      chunks.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (bytes === 0) throw new Error('Voice response is empty');
  return new Blob(chunks, { type });
}
