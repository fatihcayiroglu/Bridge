// The composer's upload step: single POST for small files, resumable chunks for large ones.
import { describe, it, expect, vi } from 'vitest';
import { CHUNK_THRESHOLD_BYTES, uploadAttachment, usesChunks } from '../js/core/uploads/attachment-upload.ts';
import type { ChunkApiFetch } from '../js/core/uploads/chunk-uploader.ts';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function big(size: number, name = 'clip.mp4', type = 'video/mp4') {
  return { name, type, size, slice: (a: number, b: number) => new Blob([new Uint8Array(Math.max(0, b - a))]) } as unknown as File;
}

describe('usesChunks', () => {
  it('chunks only above the threshold', () => {
    expect(usesChunks(0)).toBe(false);
    expect(usesChunks(CHUNK_THRESHOLD_BYTES)).toBe(false);
    expect(usesChunks(CHUNK_THRESHOLD_BYTES + 1)).toBe(true);
  });
});

describe('uploadAttachment — small files (unchanged canonical path)', () => {
  const small = new File([new Uint8Array(10)], 'a.png', { type: 'image/png' });

  it('posts multipart to /api/upload and returns the stored file', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const f: ChunkApiFetch = async (url, init) => { calls.push({ url, init }); return json({ url: '/uploads/x.png', fileName: 'x.png', fileType: 'image/png' }); };
    const r = await uploadAttachment({ file: small, apiFetch: f, apiBase: 'https://x' });
    expect(r).toEqual({ ok: true, file: { url: '/uploads/x.png', fileName: 'x.png', fileType: 'image/png' } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://x/api/upload');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.body).toBeInstanceOf(FormData);
    expect((calls[0].init?.headers as unknown)).toBeUndefined();            // boundary is the browser's to write
  });

  it('falls back to the local name/type when the server omits them', async () => {
    const f: ChunkApiFetch = async () => json({ url: '/uploads/y' });
    expect(await uploadAttachment({ file: small, apiFetch: f, apiBase: '' })).toEqual({ ok: true, file: { url: '/uploads/y', fileName: 'a.png', fileType: 'image/png' } });
  });

  it('reports the HTTP status of a refusal so the caller can word it', async () => {
    const f: ChunkApiFetch = async () => json({}, 415);
    expect(await uploadAttachment({ file: small, apiFetch: f, apiBase: '' })).toEqual({ ok: false, status: 415, reason: 'single_failed' });
  });

  it('a network failure, an abort, a missing url and a non-JSON answer are distinct, non-throwing results', async () => {
    expect(await uploadAttachment({ file: small, apiFetch: async () => { throw new TypeError('net'); }, apiBase: '' })).toEqual({ ok: false, reason: 'single_failed' });
    const ctl = new AbortController(); ctl.abort();
    expect(await uploadAttachment({ file: small, apiFetch: async () => { throw new DOMException('x', 'AbortError'); }, apiBase: '', signal: ctl.signal })).toEqual({ ok: false, reason: 'aborted' });
    expect(await uploadAttachment({ file: small, apiFetch: async () => json({ nope: 1 }), apiBase: '' })).toEqual({ ok: false, reason: 'bad_response' });
    expect(await uploadAttachment({ file: small, apiFetch: async () => new Response('<html>', { status: 200 }), apiBase: '' })).toEqual({ ok: false, reason: 'bad_response' });
  });

  it('does not report progress it cannot measure', async () => {
    const onPercent = vi.fn();
    await uploadAttachment({ file: small, apiFetch: async () => json({ url: '/u' }), apiBase: '', onPercent });
    expect(onPercent).not.toHaveBeenCalled();
  });
});

describe('uploadAttachment — large files (resumable chunks)', () => {
  const size = CHUNK_THRESHOLD_BYTES + 5 * 1024 * 1024;          // 13 MB -> 2 chunks of 8 MB

  it('sends chunks, reports percent, and returns the final file', async () => {
    const seen: string[] = [];
    const fileDigests: string[] = [];
    const f: ChunkApiFetch = async (_u, init) => {
      const headers = init!.headers as Record<string, string>;
      const idx = headers['x-chunk-index'];
      seen.push(idx);
      fileDigests.push(headers['x-file-sha256']);
      return idx === '1' ? json({ done: true, url: '/uploads/big.mp4', fileName: 'big.mp4', fileType: 'video/mp4', fileSha256: headers['x-file-sha256'] }) : json({ done: false });
    };
    const percents: number[] = [];
    const r = await uploadAttachment({ file: big(size), apiFetch: f, apiBase: '', onPercent: (p) => percents.push(p) });
    expect(fileDigests[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(fileDigests).toEqual([fileDigests[0], fileDigests[0]]);
    expect(r).toEqual({ ok: true, file: { url: '/uploads/big.mp4', fileName: 'big.mp4', fileType: 'video/mp4', fileSha256: fileDigests[0] } });
    expect(seen).toEqual(['0', '1']);
    expect(percents).toEqual([62, 100]);
  });

  it('a failure returns where to resume; passing it back continues from that chunk with the same id', async () => {
    let first = true;
    let fileSha256: string;
    let firstChunkDigest: string;
    const f: ChunkApiFetch = async (_u, init) => {
      const h = init!.headers as Record<string, string>;
      if (h['x-chunk-index'] === '0') {
        fileSha256 = h['x-file-sha256'];
        firstChunkDigest = h['x-chunk-sha256'];
      }
      if (first && h['x-chunk-index'] === '1') { first = false; return json({}, 413); }
      return h['x-chunk-index'] === '1' ? json({ done: true, url: '/u', fileName: 'b', fileType: 'video/mp4' }) : json({ done: false });
    };
    const a = await uploadAttachment({ file: big(size), apiFetch: f, apiBase: '' });
    expect(a).toMatchObject({ ok: false, status: 413, reason: 'too_large', resume: { nextIndex: 1 } });
    const resume = (a as { resume: { uploadId: string; nextIndex: number } }).resume;
    const calls: Array<Record<string, string>> = [];
    const f2: ChunkApiFetch = async (url, init) => {
      if (init?.method === 'GET') {
        expect(url).toBe(`/api/upload/chunk/${resume.uploadId}`);
        return json({ state: 'partial', totalChunks: 2, received: [0], digests: { 0: firstChunkDigest }, fileSha256 });
      }
      calls.push(init!.headers as Record<string, string>);
      return json({ done: true, url: '/u', fileName: 'b', fileType: 'video/mp4', fileSha256 });
    };
    const b = await uploadAttachment({ file: big(size), apiFetch: f2, apiBase: '', resume });
    expect(b).toMatchObject({ ok: true });
    expect(calls.map((h) => h['x-chunk-index'])).toEqual(['1']);
    expect(calls[0]['x-upload-id']).toBe(resume.uploadId);
  });

  it('a lost staging area, a conflict and an unusable file give NO resume point (start fresh)', async () => {
    const mk = (status: number, code?: string): ChunkApiFetch => async () => json(code ? { code } : {}, status);
    expect(await uploadAttachment({ file: big(size), apiFetch: mk(409, 'CHUNK_STAGING_LOST'), apiBase: '' })).toEqual({ ok: false, status: 409, reason: 'staging_lost' });
    expect(await uploadAttachment({ file: big(size), apiFetch: mk(409), apiBase: '' })).toEqual({ ok: false, status: 409, reason: 'conflict' });
    expect(await uploadAttachment({ file: big(size, ''), apiFetch: mk(200), apiBase: '' })).toMatchObject({ ok: false, reason: 'bad_file' });
    expect(await uploadAttachment({ file: big(size, ''), apiFetch: mk(200), apiBase: '' })).not.toHaveProperty('resume');
  });

  it('abort is reported as aborted with a resume point', async () => {
    const ctl = new AbortController(); ctl.abort();
    const r = await uploadAttachment({ file: big(size), apiFetch: async () => json({}), apiBase: '', signal: ctl.signal });
    expect(r).toMatchObject({ ok: false, reason: 'aborted', resume: { nextIndex: 0 } });
  });
});
