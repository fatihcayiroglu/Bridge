/**
 * P8-07 — Content-Security-Policy for the on-device transcription worker ONLY.
 *
 * The document policy (createApp.ts) deliberately has no 'wasm-unsafe-eval' and keeps it that way
 * (scripts/release-integrity.test.js). A dedicated worker loaded from its own URL is governed by the policy of
 * ITS response, so WebAssembly compilation is allowed for this one same-origin script and nowhere else:
 *   · script-src 'self' 'wasm-unsafe-eval' — compile WebAssembly; JavaScript eval/new Function stay blocked;
 *   · connect-src 'self' — the worker reads its files from this server's cache entries only; no third party;
 *   · everything else 'none'.
 */
import path from 'path';
import type { Response } from 'express';

export const TRANSCRIPTION_WORKER_FILE = 'transcription-worker.js';

export const TRANSCRIPTION_WORKER_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; form-action 'none'";

/** Called from express.static's setHeaders: replaces the document policy for the worker script only. */
export function applyTranscriptionWorkerHeaders(res: Response, filePath: string): boolean {
  if (path.basename(filePath) !== TRANSCRIPTION_WORKER_FILE || path.basename(path.dirname(filePath)) !== 'js') return false;
  res.setHeader('Content-Security-Policy', TRANSCRIPTION_WORKER_CSP);
  res.setHeader('Cache-Control', 'no-cache');
  return true;
}
