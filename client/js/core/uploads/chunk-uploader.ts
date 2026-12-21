// client/js/core/uploads/chunk-uploader.ts
//
// X-P8-G / P8-09 (non-E2EE part) — resumable chunked upload client for POST /api/upload/chunk.
//
// The server side is already complete and idempotent (server/routes/upload.ts): per-session
// manifests, atomic chunk commit, duplicate/conflict detection, quota leases, staging-node
// awareness, and a finalised result replayed to every retry. This is the missing client half.
//
// What it provides: real progress (completed chunks), per-chunk retry with backoff,
// Retry-After awareness, abort, resume from a given chunk index, and a stable result
// vocabulary. What it does NOT provide, stated plainly:
//   · No end-to-end encryption (D6). Integrity IS end to end: every chunk carries the SHA-256 of the
//     exact bytes read from the file (x-chunk-sha256) and the server refuses (422) bytes that differ
//     before committing them; this client then re-reads and re-sends the chunk. Where Web Crypto is
//     unavailable (insecure context) no digest is sent and the result says `integrity: 'none'`.
//   · Resume: with `resume: true` (and the same uploadId) the server is asked which chunks it already
//     holds (GET /api/upload/chunk/:uploadId). A chunk is skipped ONLY when the server's recorded SHA-256
//     equals the hash of this file's own chunk; a different digest means a different file and the upload
//     stops as a conflict, so chunks of two files can never be combined. Chunks without a recorded digest
//     (or without Web Crypto here) are re-sent; the server's byte-exact duplicate check guards those.
//     A bound composer upload requires the original file's SHA-256 on every request and confirmation.
//     A finished upload returns its result if the stored identity matches. Chunk bytes are never stored here.
//   · One chunk is in flight at a time (ordering is not required by the server, but the
//     per-user chunk rate limit makes parallelism a net loss).

import { canHash, sha256Hex } from '../integrity/sha256.ts';

export const MAX_CHUNK_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
/** Server cap: ceil(maxFileSize / 10 MB). 2 GiB default -> 205 chunks; the server is authoritative. */
export const MAX_TOTAL_CHUNKS = 2048;
// Web Crypto reads the entire input for one digest. The composer's attachment limit is 25 MiB.
const MAX_FILE_HASH_BYTES = 25 * 1024 * 1024;

export type ChunkApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface UploadSource { name: string; type: string; size: number; slice(start: number, end: number): Blob }

export interface UploadedFile { url: string; fileName: string; fileType: string; size?: number; fileSha256?: string }

export type ChunkFailure =
  | 'aborted' | 'bad_file' | 'too_many_chunks' | 'forbidden' | 'unsupported_type' | 'too_large'
  | 'quota' | 'conflict' | 'staging_lost' | 'server' | 'network' | 'bad_response' | 'integrity';

export type ChunkUploadResult =
  | { ok: true; file: UploadedFile; uploadId: string; chunks: number; /** 'sha256': every chunk was verified by the server. */ integrity: 'sha256' | 'none' }
  | { ok: false; reason: ChunkFailure; status?: number; uploadId: string; totalChunks: number; /** First chunk not yet confirmed; pass as startIndex to resume. */ nextIndex: number };

export interface ChunkUploadOptions {
  file: UploadSource;
  apiFetch: ChunkApiFetch;
  apiBase?: string;
  chunkBytes?: number;
  /** Reuse an id to resume the same server session. */
  uploadId?: string;
  startIndex?: number;
  signal?: AbortSignal;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onProgress?(p: { sentBytes: number; totalBytes: number; chunk: number; totalChunks: number }): void;
  /** Ask the server what it already has for `uploadId` and send only the missing chunks. */
  resume?: boolean;
  /** Bind a new composer upload to the SHA-256 of its original complete file. */
  bindFile?: boolean;
  /** Per-chunk SHA-256 (lowercase hex). Default: Web Crypto when available; `null` disables the check. */
  hash?: ((bytes: ArrayBuffer) => Promise<string>) | null;
  /** Test seam; defaults to a timer that rejects on abort. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export function newUploadId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  const raw = c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `u-${raw}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
}

/** Headers must be Latin-1 and free of control characters; the server shows the real name from its own metadata. */
export function headerSafeName(name: string): string {
  const cleaned = name.replace(/[^\x20-\x7e]/g, '_').replace(/[\\/]/g, '_').trim();
  return (cleaned || 'file').slice(0, 200);
}

export function planChunks(size: number, chunkBytes: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  return Math.ceil(size / Math.max(1, Math.min(chunkBytes, MAX_CHUNK_BYTES)));
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = (): void => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

type ChunkOutcome =
  | { kind: 'ok'; done: boolean; file?: UploadedFile }
  | { kind: 'retry'; delayMs?: number; reason: ChunkFailure; status?: number }
  | { kind: 'fail'; reason: ChunkFailure; status?: number };

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function classify(res: Response): Promise<ChunkOutcome> {
  if (res.ok) {
    let body: Record<string, unknown>;
    try { body = await res.json() as Record<string, unknown>; } catch { return { kind: 'fail', reason: 'bad_response', status: res.status }; }
    if (body.done === true) {
      const url = body.url; const fileName = body.fileName; const fileType = body.fileType;
      if (typeof url !== 'string' || typeof fileName !== 'string' || typeof fileType !== 'string') return { kind: 'fail', reason: 'bad_response', status: res.status };
      return { kind: 'ok', done: true, file: {
        url, fileName, fileType, ...(typeof body.size === 'number' ? { size: body.size } : {}),
        ...(isSha256(body.fileSha256) ? { fileSha256: body.fileSha256 } : {}),
      } };
    }
    return { kind: 'ok', done: false };
  }
  const s = res.status;
  let code = '';
  try { code = String(((await res.clone().json()) as { code?: unknown }).code ?? ''); } catch { /* no body */ }
  const retryAfter = Number(res.headers.get('Retry-After'));
  const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : undefined;
  // X-P8-G: the server received different bytes than were hashed: re-read and re-send (bounded by maxRetries).
  if (s === 422 && code === 'CHUNK_DIGEST_MISMATCH') return { kind: 'retry', reason: 'integrity', status: s };
  if (s === 422 && code === 'FILE_DIGEST_MISMATCH') return { kind: 'fail', reason: 'conflict', status: s };
  if (s === 409) return code === 'CHUNK_STAGING_LOST' ? { kind: 'fail', reason: 'staging_lost', status: s } : { kind: 'fail', reason: 'conflict', status: s };
  if (s === 413) return { kind: 'fail', reason: 'too_large', status: s };
  if (s === 415) return { kind: 'fail', reason: 'unsupported_type', status: s };
  if (s === 401 || s === 403) return { kind: 'fail', reason: 'forbidden', status: s };
  if (s === 429) return code === 'CHUNK_QUOTA_EXCEEDED' || code === 'CHUNK_SESSION_LIMIT'
    ? { kind: 'retry', delayMs, reason: 'quota', status: s } : { kind: 'retry', delayMs, reason: 'server', status: s };
  if (s === 408 || s === 425 || (s >= 500 && s <= 599)) return { kind: 'retry', delayMs, reason: 'server', status: s };
  return { kind: 'fail', reason: 'bad_response', status: s };
}

export type ResumeState =
  | { state: 'done'; file: UploadedFile }
  | { state: 'partial'; totalChunks: number; received: number[]; digests: Record<number, string>; fileSha256?: string }
  | { state: 'unknown' }
  | { state: 'unavailable'; status?: number };

/** What the server holds for the caller's own upload id. Never throws; failures are 'unavailable'. */
export async function readResumeState(apiFetch: ChunkApiFetch, apiBase: string, uploadId: string, signal?: AbortSignal): Promise<ResumeState> {
  let res: Response;
  try { res = await apiFetch(`${apiBase}/api/upload/chunk/${encodeURIComponent(uploadId)}`, { method: 'GET', signal, cache: 'no-store' }); }
  catch { return { state: 'unavailable' }; }
  if (res.status === 404) return { state: 'unknown' };
  if (!res.ok) return { state: 'unavailable', status: res.status };
  let body: Record<string, unknown>;
  try { body = await res.json() as Record<string, unknown>; } catch { return { state: 'unavailable', status: res.status }; }
  if (body.state === 'done') {
    const outcome = await classify(new Response(JSON.stringify(body.result ?? null), { status: 200 }));
    return outcome.kind === 'ok' && outcome.file ? { state: 'done', file: outcome.file } : { state: 'unavailable', status: res.status };
  }
  const total = Number(body.totalChunks);
  if (body.state === 'partial' && Number.isSafeInteger(total) && total > 0 && Array.isArray(body.received)
    && body.received.every((i) => Number.isSafeInteger(i) && (i as number) >= 0 && (i as number) < total)) {
    const digests: Record<number, string> = {};
    if (body.digests && typeof body.digests === 'object') {
      for (const [k, v] of Object.entries(body.digests as Record<string, unknown>)) {
        if (/^(0|[1-9]\d*)$/.test(k) && isSha256(v)) digests[Number(k)] = v;
      }
    }
    return {
      state: 'partial', totalChunks: total, received: body.received as number[], digests,
      ...(isSha256(body.fileSha256) ? { fileSha256: body.fileSha256 } : {}),
    };
  }
  return { state: 'unavailable', status: res.status };
}

export async function uploadInChunks(o: ChunkUploadOptions): Promise<ChunkUploadResult> {
  const uploadId = o.uploadId ?? newUploadId();
  const chunkBytes = Math.max(1, Math.min(Math.floor(o.chunkBytes ?? DEFAULT_CHUNK_BYTES), MAX_CHUNK_BYTES));
  const total = planChunks(o.file.size, chunkBytes);
  const sleep = o.sleep ?? defaultSleep;
  const maxRetries = o.maxRetries ?? 5;
  const baseDelay = o.baseDelayMs ?? 1_000;
  const maxDelay = o.maxDelayMs ?? 30_000;
  let next = Math.max(0, Math.floor(o.startIndex ?? 0));
  const fail = (reason: ChunkFailure, status?: number): ChunkUploadResult => ({ ok: false, reason, ...(status !== undefined ? { status } : {}), uploadId, totalChunks: total, nextIndex: next });

  if (total === 0 || !o.file.type || !o.file.name) return fail('bad_file');
  if (total > MAX_TOTAL_CHUNKS) return fail('too_many_chunks');
  if (o.signal?.aborted) return fail('aborted');
  if (next >= total) next = total - 1;       // a stale resume index re-sends the last chunk, which the server replays idempotently
  const base = o.apiBase ?? '';
  const hash = o.hash === undefined ? (canHash() ? sha256Hex : null) : o.hash;
  const integrity: 'sha256' | 'none' = hash ? 'sha256' : 'none';
  let fileSha256: string | undefined;
  if (o.bindFile && hash && o.file.size <= MAX_FILE_HASH_BYTES) {
    try {
      fileSha256 = await hash(await o.file.slice(0, o.file.size).arrayBuffer());
    } catch {
      return fail(o.signal?.aborted ? 'aborted' : 'integrity');
    }
    if (o.signal?.aborted) return fail('aborted');
  }

  // Resume from what the server actually holds. A different chunk count means a different file: refuse.
  const have = new Set<number>();
  if (o.resume && o.uploadId) {
    const state = await readResumeState(o.apiFetch, base, uploadId, o.signal);
    if (state.state === 'done') {
      if (state.file.fileSha256 !== fileSha256) return fail('conflict');
      return { ok: true, file: state.file, uploadId, chunks: total, integrity };
    }
    if (state.state === 'partial') {
      if (state.totalChunks !== total) return fail('conflict');
      if (state.fileSha256 && state.fileSha256 !== fileSha256) return fail('conflict');
      // Older sessions keep their legacy identity. The received chunks are still verified individually.
      fileSha256 = state.fileSha256;
      for (const i of state.received) {
        const recorded = state.digests[i];
        if (!recorded || !hash) continue;            // unknown: re-send; the server compares bytes
        const start = i * chunkBytes;
        const local = await hash(await o.file.slice(start, Math.min(o.file.size, start + chunkBytes)).arrayBuffer());
        if (local !== recorded) return fail('conflict'); // the server holds a different file under this id
        have.add(i);
      }
      next = 0;
    }
    if (state.state === 'unknown') next = 0;
  }
  const name = headerSafeName(o.file.name);

  const sendOne = async (index: number): Promise<ChunkOutcome> => {
    const start = index * chunkBytes;
    const end = Math.min(o.file.size, start + chunkBytes);
    let attempt = 0;
    for (;;) {
      if (o.signal?.aborted) return { kind: 'fail', reason: 'aborted' };
      let outcome: ChunkOutcome;
      try {
        // The bytes are read once per attempt and the digest covers exactly what is sent.
        const bytes = await o.file.slice(start, end).arrayBuffer();
        const digest = hash ? await hash(bytes) : null;
        const res = await o.apiFetch(`${base}/api/upload/chunk`, {
          method: 'POST',
          signal: o.signal,
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-upload-id': uploadId,
            'x-chunk-index': String(index),
            'x-total-chunks': String(total),
            'x-file-name': name,
            'x-file-type': o.file.type,
            ...(digest ? { 'x-chunk-sha256': digest } : {}),
            ...(fileSha256 ? { 'x-file-sha256': fileSha256 } : {}),
          },
          body: bytes,
        });
        outcome = await classify(res);
        if (outcome.kind === 'ok' && outcome.done && outcome.file?.fileSha256 !== fileSha256) {
          return { kind: 'fail', reason: 'conflict', status: res.status };
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' || o.signal?.aborted) return { kind: 'fail', reason: 'aborted' };
        outcome = { kind: 'retry', reason: 'network' };
      }
      if (outcome.kind !== 'retry') return outcome;
      attempt += 1;
      if (attempt > maxRetries) return { kind: 'fail', reason: outcome.reason, status: outcome.status };
      try { await sleep(outcome.delayMs ?? Math.min(maxDelay, baseDelay * 2 ** (attempt - 1)), o.signal); }
      catch { return { kind: 'fail', reason: 'aborted' }; }
    }
  };

  let finalFile: UploadedFile | undefined;
  for (; next < total; next += 1) {
    if (have.has(next)) {
      o.onProgress?.({ sentBytes: Math.min(o.file.size, (next + 1) * chunkBytes), totalBytes: o.file.size, chunk: next + 1, totalChunks: total });
      continue;
    }
    const out = await sendOne(next);
    if (out.kind === 'fail') return fail(out.reason, out.status);
    if (out.kind === 'ok') {
      if (out.done && out.file) finalFile = out.file;
      o.onProgress?.({ sentBytes: Math.min(o.file.size, (next + 1) * chunkBytes), totalBytes: o.file.size, chunk: next + 1, totalChunks: total });
    }
  }
  next = total - 1;     // from here on a failure means "re-send the last chunk"
  // The set is complete but the finalising request may have answered "still finalising" (another
  // request held the lock). Re-sending the last chunk replays the finished result idempotently.
  for (let extra = 0; !finalFile && extra < 3; extra += 1) {
    try { await sleep(Math.min(maxDelay, baseDelay * (extra + 1)), o.signal); } catch { return fail('aborted'); }
    const out = await sendOne(total - 1);
    if (out.kind === 'fail') return fail(out.reason, out.status);
    if (out.kind === 'ok' && out.done && out.file) finalFile = out.file;
  }
  if (!finalFile) return fail('bad_response');
  return { ok: true, file: finalFile, uploadId, chunks: total, integrity };
}
