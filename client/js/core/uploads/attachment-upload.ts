// client/js/core/uploads/attachment-upload.ts
//
// One entry point for the file composer's upload step. Small files keep the canonical single POST to
// /api/upload (nothing about that path changes). Larger files go through the resumable chunk protocol
// (uploads/chunk-uploader.ts), which gives honest per-chunk progress, retry with backoff, abort, and a
// resume point if the user presses Retry after a failure.

import { uploadInChunks, type ChunkApiFetch, type ChunkFailure, type UploadSource, type UploadedFile } from './chunk-uploader.ts';

/** Files at or below this size use the single request; the rest are chunked. */
export const CHUNK_THRESHOLD_BYTES = 8 * 1024 * 1024;

export interface ResumePoint { uploadId: string; nextIndex: number }

export type AttachmentUploadResult =
  | { ok: true; file: UploadedFile }
  | { ok: false; status?: number; reason: ChunkFailure | 'single_failed' | 'bad_response'; resume?: ResumePoint };

export interface AttachmentUploadOptions {
  file: File | (UploadSource & Blob);
  apiFetch: ChunkApiFetch;
  apiBase: string;
  resume?: ResumePoint | null;
  signal?: AbortSignal;
  /** 0..100, only reported for chunked uploads (a single fetch cannot report upload progress). */
  onPercent?(percent: number): void;
}

export function usesChunks(size: number): boolean {
  return size > CHUNK_THRESHOLD_BYTES;
}

export async function uploadAttachment(o: AttachmentUploadOptions): Promise<AttachmentUploadResult> {
  if (!usesChunks(o.file.size)) {
    const fd = new FormData();
    fd.append('file', o.file);
    // Content-Type is deliberately not set: the browser writes the multipart boundary.
    let res: Response;
    try { res = await o.apiFetch(`${o.apiBase}/api/upload`, { method: 'POST', body: fd, signal: o.signal }); }
    catch { return { ok: false, reason: o.signal?.aborted ? 'aborted' : 'single_failed' }; }
    if (!res.ok) return { ok: false, status: res.status, reason: 'single_failed' };
    try {
      const data = await res.json() as { url?: unknown; fileName?: unknown; fileType?: unknown };
      if (typeof data?.url !== 'string' || !data.url) return { ok: false, reason: 'bad_response' };
      return {
        ok: true,
        file: {
          url: data.url,
          fileName: typeof data.fileName === 'string' ? data.fileName : o.file.name,
          fileType: typeof data.fileType === 'string' ? data.fileType : o.file.type,
        },
      };
    } catch { return { ok: false, reason: 'bad_response' }; }
  }

  const r = await uploadInChunks({
    file: o.file, apiFetch: o.apiFetch, apiBase: o.apiBase, signal: o.signal,
    uploadId: o.resume?.uploadId, startIndex: o.resume?.nextIndex,
    resume: Boolean(o.resume), bindFile: true,
    onProgress: (p) => o.onPercent?.(Math.max(0, Math.min(100, Math.round((p.sentBytes / p.totalBytes) * 100)))),
  });
  if (r.ok) return { ok: true, file: r.file };
  // A lost staging area or a conflicting session cannot be resumed: start a fresh session next time.
  const resumable = r.reason !== 'staging_lost' && r.reason !== 'conflict' && r.reason !== 'bad_file';
  return { ok: false, status: r.status, reason: r.reason, ...(resumable ? { resume: { uploadId: r.uploadId, nextIndex: r.nextIndex } } : {}) };
}
