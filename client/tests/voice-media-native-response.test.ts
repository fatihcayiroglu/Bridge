// P8-07 Android: with CapacitorHttp enabled the packaged app's fetch is answered by native code, and the
// returned Response may expose the bytes only through arrayBuffer()/blob(), with `body === null`.
// The protected-voice loader must still read such a response — with the same type, status and size limits.
import { describe, it, expect } from 'vitest';
import { fetchProtectedVoice } from '../js/core/voice/voice-media.ts';

const URL_ = 'https://api.example/uploads/vm_1_abcdef12.webm';

/** A Response whose stream is hidden, as native HTTP bridges produce. */
function nativeResponse(bytes: number, status = 200, type = 'audio/webm', declared?: number): Response {
  const buf = new Uint8Array(bytes).fill(7);
  const headers = new Headers({ 'content-type': type, ...(declared !== undefined ? { 'content-length': String(declared) } : {}) });
  return {
    status, ok: status >= 200 && status < 300, headers, body: null,
    arrayBuffer: async () => buf.buffer,
  } as unknown as Response;
}
const load = (r: Response) => fetchProtectedVoice(URL_, async () => r, new AbortController().signal);

describe('protected voice from a native (stream-less) response', () => {
  it('reads the bytes through arrayBuffer() and keeps the audio type', async () => {
    const blob = await load(nativeResponse(4096));
    expect(blob.size).toBe(4096);
    expect(blob.type).toBe('audio/webm');
  });

  it('still refuses a wrong status, a non-audio type, an empty body and an oversized body', async () => {
    await expect(load(nativeResponse(10, 403))).rejects.toThrow('unavailable');
    await expect(load(nativeResponse(10, 200, 'text/html'))).rejects.toThrow('unavailable');
    await expect(load(nativeResponse(0))).rejects.toThrow('empty');
    await expect(load(nativeResponse(10, 200, 'audio/webm', 11 * 1024 * 1024))).rejects.toThrow('unavailable');
    await expect(load(nativeResponse(10 * 1024 * 1024 + 1))).rejects.toThrow('exceeds');
  });

  it('accepts mp4 (Safari / AAC) the same way', async () => {
    expect((await load(nativeResponse(100, 200, 'audio/mp4'))).type).toBe('audio/mp4');
  });
});
