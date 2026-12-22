// X-P8-G: resumable chunk upload client (js/core/uploads/chunk-uploader.ts).
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
/** SHA-256 of the test file's chunk bytes: `file()` slices are zero-filled, so only the length matters. */
const zeroSha = (len: number) => createHash('sha256').update(new Uint8Array(len)).digest('hex');
import {
  DEFAULT_CHUNK_BYTES, MAX_CHUNK_BYTES, MAX_TOTAL_CHUNKS, headerSafeName, newUploadId, planChunks, readResumeState, uploadInChunks,
  type ChunkApiFetch, type UploadSource,
} from '../js/core/uploads/chunk-uploader.ts';

const file = (size: number, over: Partial<UploadSource> = {}): UploadSource => ({
  name: 'movie.mp4', type: 'video/mp4', size,
  slice: (a, b) => new Blob([new Uint8Array(Math.max(0, b - a))]), ...over,
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const done = { done: true, url: '/uploads/x.mp4', fileName: 'movie.mp4', fileType: 'video/mp4', size: 25 };
const noSleep = async () => {};

/** An API that answers each call from a script; the last entry repeats. */
function scripted(steps: Array<() => Response | Promise<Response>>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f: ChunkApiFetch = async (url, init) => {
    calls.push({ url, init: init ?? {} });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    return step();
  };
  return { f, calls };
}
const hdr = (c: { init: RequestInit }, k: string) => (c.init.headers as Record<string, string>)[k];
const fixedHash = async () => '0'.repeat(64);

describe('helpers', () => {
  it('plans chunk counts and clamps the chunk size to the server limit', () => {
    expect(planChunks(0, 10)).toBe(0);
    expect(planChunks(-5, 10)).toBe(0);
    expect(planChunks(NaN, 10)).toBe(0);
    expect(planChunks(25, 10)).toBe(3);
    expect(planChunks(20, 10)).toBe(2);
    expect(planChunks(MAX_CHUNK_BYTES * 3, MAX_CHUNK_BYTES * 5)).toBe(3);
    expect(DEFAULT_CHUNK_BYTES).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
  });

  it('makes upload ids the server accepts, and header-safe file names', () => {
    for (let i = 0; i < 20; i += 1) expect(newUploadId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
    expect(newUploadId()).not.toBe(newUploadId());
    expect(headerSafeName('résumé ☃.pdf')).toBe('r_sum_ _.pdf');
    expect(headerSafeName('a/b\\c.txt')).toBe('a_b_c.txt');
    expect(headerSafeName('')).toBe('file');
    expect(headerSafeName('x'.repeat(500))).toHaveLength(200);
    expect(headerSafeName('line\nbreak')).toBe('line_break');
  });

  it('falls back to a time-based id when crypto.randomUUID is unavailable', () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    try { expect(newUploadId()).toMatch(/^u-[A-Za-z0-9_-]+$/); }
    finally { vi.stubGlobal('crypto', real); }
  });
});

describe('uploadInChunks — success path', () => {
  it('sends every chunk with the protocol headers, reports progress, returns the file from the final answer', async () => {
    const api = scripted([() => json({ done: false }), () => json({ done: false }), () => json(done)]);
    const progress: number[] = [];
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, uploadId: 'up-1', apiBase: 'https://x', onProgress: (p) => progress.push(p.sentBytes), sleep: noSleep });
    expect(r).toEqual({ ok: true, file: { url: '/uploads/x.mp4', fileName: 'movie.mp4', fileType: 'video/mp4', size: 25 }, uploadId: 'up-1', chunks: 3, integrity: 'sha256' });
    expect(api.calls.map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0', '1', '2']);
    expect(api.calls.every((c) => hdr(c, 'x-total-chunks') === '3' && hdr(c, 'x-upload-id') === 'up-1')).toBe(true);
    expect(api.calls[0].url).toBe('https://x/api/upload/chunk');
    expect(hdr(api.calls[0], 'x-file-type')).toBe('video/mp4');
    expect(hdr(api.calls[0], 'Content-Type')).toBe('application/octet-stream');
    expect(api.calls.map((c) => (c.init.body as ArrayBuffer).byteLength)).toEqual([10, 10, 5]);
    expect(progress).toEqual([10, 20, 25]);
  });

  it('a single small file is one chunk, and a final answer without a size is still a result', async () => {
    const api = scripted([() => json({ done: true, url: '/u/a', fileName: 'a', fileType: 'video/mp4' })]);
    const r = await uploadInChunks({ file: file(7), apiFetch: api.f });
    expect(r).toMatchObject({ ok: true, chunks: 1, file: { url: '/u/a' } });
    expect(api.calls).toHaveLength(1);
    expect((r as { file: object }).file).not.toHaveProperty('size');
  });

  it('when the last answer says "still finalising", it re-sends the last chunk until the result is replayed', async () => {
    const api = scripted([() => json({ done: false }), () => json({ done: false, finalizing: true }), () => json({ done: false, finalizing: true }), () => json(done)]);
    const r = await uploadInChunks({ file: file(20), apiFetch: api.f, chunkBytes: 10, sleep: noSleep });
    expect(r).toMatchObject({ ok: true });
    expect(api.calls.map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0', '1', '1', '1']);
  });

  it('gives up with bad_response when a finished set never yields a result, pointing at the last chunk', async () => {
    const api = scripted([() => json({ done: false })]);
    const r = await uploadInChunks({ file: file(10), apiFetch: api.f, chunkBytes: 10, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'bad_response', nextIndex: 0, totalChunks: 1 });
  });

  it('a refusal while waiting for finalisation is reported with its reason', async () => {
    const api = scripted([() => json({ done: false }), () => json({}, 413)]);
    expect(await uploadInChunks({ file: file(10), apiFetch: api.f, chunkBytes: 10, sleep: noSleep })).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('resumes from a given chunk and clamps a stale resume index to the last chunk', async () => {
    const api = scripted([() => json(done)]);
    await uploadInChunks({ file: file(30), apiFetch: api.f, chunkBytes: 10, startIndex: 2, uploadId: 'r' });
    expect(api.calls.map((c) => hdr(c, 'x-chunk-index'))).toEqual(['2']);
    const again = scripted([() => json(done)]);
    await uploadInChunks({ file: file(30), apiFetch: again.f, chunkBytes: 10, startIndex: 99 });
    expect(again.calls.map((c) => hdr(c, 'x-chunk-index'))).toEqual(['2']);
    const neg = scripted([() => json({ done: false }), () => json({ done: false }), () => json(done)]);
    await uploadInChunks({ file: file(30), apiFetch: neg.f, chunkBytes: 10, startIndex: -4 });
    expect(neg.calls).toHaveLength(3);
  });
});

describe('uploadInChunks — retries', () => {
  it('retries a network error with exponential backoff, then continues', async () => {
    const sleeps: number[] = [];
    const api = scripted([() => { throw new TypeError('Failed to fetch'); }, () => { throw new TypeError('Failed to fetch'); }, () => json(done)]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, baseDelayMs: 100, sleep: async (ms) => { sleeps.push(ms); } });
    expect(r).toMatchObject({ ok: true });
    expect(api.calls).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it('caps the backoff delay', async () => {
    const sleeps: number[] = [];
    const api = scripted([() => json({}, 503), () => json({}, 503), () => json({}, 503), () => json(done)]);
    await uploadInChunks({ file: file(5), apiFetch: api.f, baseDelayMs: 1000, maxDelayMs: 1500, sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps).toEqual([1000, 1500, 1500]);
  });

  it('honours Retry-After (capped at 60 s) on 429 and 503', async () => {
    const sleeps: number[] = [];
    const api = scripted([() => json({ code: 'CHUNK_QUOTA_EXCEEDED' }, 429, { 'Retry-After': '30' }), () => json({}, 503, { 'Retry-After': '9999' }), () => json(done)]);
    await uploadInChunks({ file: file(5), apiFetch: api.f, sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps).toEqual([30_000, 60_000]);
  });

  it('after maxRetries it fails with the reason and the chunk to resume from', async () => {
    const api = scripted([() => json({ done: false }), () => json({}, 500)]);
    const r = await uploadInChunks({ file: file(20), apiFetch: api.f, chunkBytes: 10, maxRetries: 2, sleep: noSleep, uploadId: 'keep' });
    expect(r).toEqual({ ok: false, reason: 'server', status: 500, uploadId: 'keep', totalChunks: 2, nextIndex: 1 });
    expect(api.calls).toHaveLength(1 + 3);
    const quota = scripted([() => json({ code: 'CHUNK_SESSION_LIMIT' }, 429)]);
    expect(await uploadInChunks({ file: file(5), apiFetch: quota.f, maxRetries: 0, sleep: noSleep })).toMatchObject({ ok: false, reason: 'quota', status: 429 });
    const net = scripted([() => { throw new TypeError('x'); }]);
    expect(await uploadInChunks({ file: file(5), apiFetch: net.f, maxRetries: 1, sleep: noSleep })).toMatchObject({ ok: false, reason: 'network' });
  });

  it('a plain 429 without a known code is a retryable server answer', async () => {
    const api = scripted([() => json({}, 429), () => json(done)]);
    expect(await uploadInChunks({ file: file(5), apiFetch: api.f, sleep: noSleep })).toMatchObject({ ok: true });
  });
});

describe('uploadInChunks — refusals are not retried', () => {
  const refusal = async (status: number, body: unknown = {}) => {
    const api = scripted([() => json(body, status)]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, sleep: noSleep });
    expect(api.calls).toHaveLength(1);
    return r;
  };

  it.each([
    [413, {}, 'too_large'], [415, {}, 'unsupported_type'], [403, {}, 'forbidden'], [401, {}, 'forbidden'],
    [409, { code: 'CHUNK_STAGING_LOST' }, 'staging_lost'], [409, {}, 'conflict'], [409, { code: 'CHUNK_STAGED_ELSEWHERE' }, 'conflict'],
    [400, {}, 'bad_response'], [404, {}, 'bad_response'],
  ] as const)('HTTP %s %j -> %s', async (status, body, reason) => {
    expect(await refusal(status, body)).toMatchObject({ ok: false, reason, status });
  });

  it('a success body that is not JSON, or a final answer without a file, is a bad response', async () => {
    const notJson = scripted([() => new Response('<html>', { status: 200 })]);
    expect(await uploadInChunks({ file: file(5), apiFetch: notJson.f })).toMatchObject({ ok: false, reason: 'bad_response' });
    const incomplete = scripted([() => json({ done: true, url: '/x' })]);
    expect(await uploadInChunks({ file: file(5), apiFetch: incomplete.f })).toMatchObject({ ok: false, reason: 'bad_response' });
    const noBody = scripted([() => new Response('', { status: 409 })]);
    expect(await uploadInChunks({ file: file(5), apiFetch: noBody.f })).toMatchObject({ ok: false, reason: 'conflict' });
  });

  it('rejects files it cannot describe or that would need too many chunks', async () => {
    const f = scripted([() => json(done)]);
    for (const bad of [file(0), file(5, { type: '' }), file(5, { name: '' })]) {
      expect(await uploadInChunks({ file: bad, apiFetch: f.f })).toMatchObject({ ok: false, reason: 'bad_file', nextIndex: 0 });
    }
    expect(await uploadInChunks({ file: file(MAX_TOTAL_CHUNKS + 1), apiFetch: f.f, chunkBytes: 1 })).toMatchObject({ ok: false, reason: 'too_many_chunks' });
    expect(f.calls).toHaveLength(0);
  });
});

describe('uploadInChunks — abort', () => {
  it('stops immediately when already aborted, and reports where to resume', async () => {
    const ctl = new AbortController(); ctl.abort();
    const api = scripted([() => json(done)]);
    const r = await uploadInChunks({ file: file(20), apiFetch: api.f, chunkBytes: 10, signal: ctl.signal });
    expect(r).toMatchObject({ ok: false, reason: 'aborted', nextIndex: 0 });
    expect(api.calls).toHaveLength(0);
  });

  it('an abort during a request is reported as aborted, not as a network failure', async () => {
    const ctl = new AbortController();
    const f: ChunkApiFetch = async () => { ctl.abort(); throw Object.assign(new Error('x'), { name: 'AbortError' }); };
    const r = await uploadInChunks({ file: file(20), apiFetch: f, chunkBytes: 10, signal: ctl.signal });
    expect(r).toMatchObject({ ok: false, reason: 'aborted', nextIndex: 0 });
  });

  it('an abort while waiting to retry ends the wait', async () => {
    const ctl = new AbortController();
    const api = scripted([() => json({}, 503)]);
    const p = uploadInChunks({ file: file(5), apiFetch: api.f, signal: ctl.signal, baseDelayMs: 60_000 });
    await vi.waitFor(() => expect(api.calls).toHaveLength(1));
    ctl.abort();
    expect(await p).toMatchObject({ ok: false, reason: 'aborted' });
  });

  it('an abort while waiting for finalisation ends the upload', async () => {
    const ctl = new AbortController();
    const api = scripted([() => json({ done: false })]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, signal: ctl.signal, sleep: async () => { ctl.abort(); throw new Error('aborted'); } });
    expect(r).toMatchObject({ ok: false, reason: 'aborted', nextIndex: 0 });
  });

  it('the default sleeper waits out its delay, and rejects when aborted before or during the wait', async () => {
    vi.useFakeTimers();
    try {
      const api = scripted([() => json({}, 503), () => json(done)]);
      // Web Crypto resolves outside fake timers; this test is about the sleeper, so the hash is a fixed stub.
      const p = uploadInChunks({ file: file(5), apiFetch: api.f, baseDelayMs: 500, hash: fixedHash });
      await vi.advanceTimersByTimeAsync(600);
      expect(await p).toMatchObject({ ok: true });

      const ctl = new AbortController();
      const waiting = scripted([() => json({}, 503)]);
      const q = uploadInChunks({ file: file(5), apiFetch: waiting.f, signal: ctl.signal, baseDelayMs: 10_000, hash: fixedHash });
      await vi.advanceTimersByTimeAsync(10);
      ctl.abort();
      expect(await q).toMatchObject({ ok: false, reason: 'aborted' });
    } finally { vi.useRealTimers(); }
  });

  it('the default sleeper rejects at once when the signal is already aborted at the wait', async () => {
    const ctl = new AbortController();
    const api = scripted([() => { ctl.abort(); return json({}, 503); }]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, signal: ctl.signal, baseDelayMs: 10_000 });
    expect(r).toMatchObject({ ok: false, reason: 'aborted' });
  });
});

// ── X-P8-G end-to-end chunk integrity ──────────────────────────────────────
describe('uploadInChunks — chunk integrity (x-chunk-sha256)', () => {
  const nodeSha = async (b: ArrayBuffer) => (await import('node:crypto')).createHash('sha256').update(new Uint8Array(b)).digest('hex');

  it('binds every request to one digest and accepts only a matching confirmation', async () => {
    const source = file(25);
    const fileSha256 = await nodeSha(await source.slice(0, source.size).arrayBuffer());
    const api = scripted([() => json({ done: false }), () => json({ done: false }), () => json({ ...done, fileSha256 })]);
    const result = await uploadInChunks({ file: source, apiFetch: api.f, chunkBytes: 10, bindFile: true, sleep: noSleep });
    expect(result).toMatchObject({ ok: true, file: { fileSha256 } });
    expect(api.calls.map(c => hdr(c, 'x-file-sha256'))).toEqual([fileSha256, fileSha256, fileSha256]);
    const changed = scripted([() => json({ ...done, fileSha256: 'f'.repeat(64) })]);
    await expect(uploadInChunks({ file: file(5), apiFetch: changed.f, bindFile: true, sleep: noSleep }))
      .resolves.toMatchObject({ ok: false, reason: 'conflict' });
  });

  it('stops before writing when partial or completed resume belongs to different file bytes', async () => {
    const fileSha256 = 'e'.repeat(64);
    for (const state of [
      { state: 'partial', totalChunks: 2, received: [0], digests: { 0: zeroSha(10) }, fileSha256 },
      { state: 'done', result: { ...done, fileSha256 } },
    ]) {
      const api = scripted([() => json(state)]);
      const result = await uploadInChunks({ file: file(15), apiFetch: api.f, chunkBytes: 10, bindFile: true, resume: true, uploadId: 'bound', sleep: noSleep });
      expect(result).toMatchObject({ ok: false, reason: 'conflict' });
      expect(api.calls).toHaveLength(1);
    }
  });

  it('sends the SHA-256 of exactly the bytes it sends, for every chunk', async () => {
    const api = scripted([() => json({ done: false }), () => json({ done: false }), () => json(done)]);
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, sleep: noSleep });
    expect(r).toMatchObject({ ok: true, integrity: 'sha256' });
    for (const c of api.calls) {
      expect(hdr(c, 'x-chunk-sha256')).toMatch(/^[a-f0-9]{64}$/);
      expect(hdr(c, 'x-chunk-sha256')).toBe(await nodeSha(c.init.body as ArrayBuffer));
    }
  });

  it('a digest mismatch (422 CHUNK_DIGEST_MISMATCH) re-reads and re-sends that chunk', async () => {
    const api = scripted([() => json({ code: 'CHUNK_DIGEST_MISMATCH' }, 422), () => json(done)]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, sleep: noSleep });
    expect(r).toMatchObject({ ok: true, integrity: 'sha256' });
    expect(api.calls.map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0', '0']);
  });

  it('persistent mismatches end as an integrity failure that can be resumed from that chunk', async () => {
    const api = scripted(Array.from({ length: 3 }, () => () => json({ code: 'CHUNK_DIGEST_MISMATCH' }, 422)));
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, maxRetries: 2, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'integrity', status: 422, nextIndex: 0 });
  });

  it('any other 422 is not retried', async () => {
    const api = scripted([() => json({ code: 'SOMETHING_ELSE' }, 422)]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'bad_response', status: 422 });
    expect(api.calls).toHaveLength(1);
  });

  it('without hashing (insecure context or hash: null) no digest header is sent and the result says so', async () => {
    const api = scripted([() => json(done)]);
    const r = await uploadInChunks({ file: file(5), apiFetch: api.f, hash: null, sleep: noSleep });
    expect(r).toMatchObject({ ok: true, integrity: 'none' });
    expect(hdr(api.calls[0], 'x-chunk-sha256')).toBeUndefined();
    vi.stubGlobal('crypto', {});
    try {
      const api2 = scripted([() => json(done)]);
      const r2 = await uploadInChunks({ file: file(5), apiFetch: api2.f, sleep: noSleep });
      expect(r2).toMatchObject({ ok: true, integrity: 'none' });
      expect(hdr(api2.calls[0], 'x-chunk-sha256')).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });
});

// ── X-P8-G resume from the server's own record ────────────────────────────
describe('uploadInChunks — resume (GET /api/upload/chunk/:uploadId)', () => {
  const statusThen = (state: unknown, status = 200, rest: Array<() => Response> = []) =>
    scripted([() => json(state, status), ...rest]);

  it('sends only the chunks the server does not have, and reports full progress', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 3, received: [0, 2], digests: { 0: zeroSha(10), 2: zeroSha(5) } }, 200, [() => json(done)]);
    const progress: number[] = [];
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, uploadId: 'resume-1', resume: true, sleep: noSleep, onProgress: (p) => progress.push(p.chunk) });
    expect(r).toMatchObject({ ok: true, uploadId: 'resume-1' });
    expect(api.calls[0].url).toBe('/api/upload/chunk/resume-1');
    expect(api.calls[0].init.method).toBe('GET');
    expect(api.calls.slice(1).map((c) => hdr(c, 'x-chunk-index'))).toEqual(['1']);
    expect(progress).toEqual([1, 2, 3]);
  });

  it('a finished upload returns its result without sending anything', async () => {
    const api = statusThen({ state: 'done', result: done });
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, uploadId: 'resume-2', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: true, file: { url: '/uploads/x.mp4' } });
    expect(api.calls).toHaveLength(1);
  });

  it('every chunk already present: the last one is re-sent to collect the result', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 2, received: [0, 1], digests: { 0: zeroSha(10), 1: zeroSha(5) } }, 200, [() => json(done)]);
    const r = await uploadInChunks({ file: file(15), apiFetch: api.f, chunkBytes: 10, uploadId: 'resume-3', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: true });
    expect(api.calls.slice(1).map((c) => hdr(c, 'x-chunk-index'))).toEqual(['1']);
  });

  it('a different chunk count means a different file: refused as a conflict, nothing sent', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 9, received: [0] });
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, uploadId: 'resume-4', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'conflict' });
    expect(api.calls).toHaveLength(1);
  });

  it('unknown or unreadable server state falls back to a normal upload from the start', async () => {
    for (const first of [() => json({ state: 'unknown' }, 404), () => json({}, 503), () => json({ state: 'partial', totalChunks: 1, received: [5] }), () => { throw new TypeError('offline'); }]) {
      const api = scripted([first, () => json(done)]);
      const r = await uploadInChunks({ file: file(5), apiFetch: api.f, uploadId: 'resume-5', resume: true, sleep: noSleep });
      expect(r).toMatchObject({ ok: true });
      expect(api.calls.slice(1).map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0']);
    }
  });

  it('resume is only asked for when an uploadId is given', async () => {
    const api = scripted([() => json(done)]);
    await uploadInChunks({ file: file(5), apiFetch: api.f, resume: true, sleep: noSleep });
    expect(api.calls[0].init.method).toBe('POST');
  });
});

describe('readResumeState', () => {
  it('maps the server answers and rejects malformed ones', async () => {
    const one = (r: () => Response) => readResumeState(async () => r(), 'https://b', 'id 1');
    expect(await one(() => json({ state: 'done', result: done }))).toMatchObject({ state: 'done', file: { url: '/uploads/x.mp4' } });
    expect(await one(() => json({ state: 'done', result: { nope: 1 } }))).toEqual({ state: 'unavailable', status: 200 });
    expect(await one(() => json({ state: 'partial', totalChunks: 2, received: [1] }))).toEqual({ state: 'partial', totalChunks: 2, received: [1], digests: {} });
    // only well-formed digests are kept
    expect(await one(() => json({ state: 'partial', totalChunks: 2, received: [0, 1], digests: { 0: 'a'.repeat(64), 1: 'BAD', '01': 'b'.repeat(64), x: 'c'.repeat(64) } })))
      .toEqual({ state: 'partial', totalChunks: 2, received: [0, 1], digests: { 0: 'a'.repeat(64) } });
    expect(await one(() => json({ state: 'partial', totalChunks: 2, received: [0], digests: 'nope' }))).toEqual({ state: 'partial', totalChunks: 2, received: [0], digests: {} });
    expect(await one(() => json({ state: 'partial', totalChunks: 0, received: [] }))).toEqual({ state: 'unavailable', status: 200 });
    expect(await one(() => json({ state: 'other' }))).toEqual({ state: 'unavailable', status: 200 });
    expect(await one(() => new Response('not json', { status: 200 }))).toEqual({ state: 'unavailable', status: 200 });
    expect(await one(() => json({}, 404))).toEqual({ state: 'unknown' });
    expect(await one(() => json({}, 409))).toEqual({ state: 'unavailable', status: 409 });
    let url = '';
    await readResumeState(async (u) => { url = u; return json({}, 404); }, 'https://b', 'id 1');
    expect(url).toBe('https://b/api/upload/chunk/id%201');
  });
});

// ── X-P8-G resume can never combine chunks of two different files ─────────
describe('uploadInChunks — resume verifies the server chunks belong to this file', () => {
  const statusThen = (state: unknown, rest: Array<() => Response> = []) => scripted([() => json(state), ...rest]);

  it('a recorded digest that differs from this file\'s chunk stops the upload as a conflict before anything is sent', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 3, received: [0], digests: { 0: 'f'.repeat(64) } });
    const r = await uploadInChunks({ file: file(25), apiFetch: api.f, chunkBytes: 10, uploadId: 'mix-1', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'conflict' });
    expect(api.calls).toHaveLength(1);
  });

  it('a received chunk without a recorded digest is re-sent, not trusted', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 2, received: [0], digests: {} }, [() => json({ done: false }), () => json(done)]);
    const r = await uploadInChunks({ file: file(15), apiFetch: api.f, chunkBytes: 10, uploadId: 'mix-2', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: true });
    expect(api.calls.slice(1).map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0', '1']);
  });

  it('without hashing nothing is skipped: every chunk is re-sent and the server compares bytes', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 2, received: [0, 1], digests: { 0: zeroSha(10), 1: zeroSha(5) } }, [() => json({ done: false }), () => json(done)]);
    const r = await uploadInChunks({ file: file(15), apiFetch: api.f, chunkBytes: 10, uploadId: 'mix-3', resume: true, hash: null, sleep: noSleep });
    expect(r).toMatchObject({ ok: true, integrity: 'none' });
    expect(api.calls.slice(1).map((c) => hdr(c, 'x-chunk-index'))).toEqual(['0', '1']);
  });

  it('a server refusal of different bytes for a stored chunk ends as a conflict (no silent mix)', async () => {
    const api = statusThen({ state: 'partial', totalChunks: 2, received: [0], digests: {} }, [() => json({ error: 'Chunk retry bytes do not match the committed chunk' }, 409)]);
    const r = await uploadInChunks({ file: file(15), apiFetch: api.f, chunkBytes: 10, uploadId: 'mix-4', resume: true, sleep: noSleep });
    expect(r).toMatchObject({ ok: false, reason: 'conflict', status: 409 });
  });
});
