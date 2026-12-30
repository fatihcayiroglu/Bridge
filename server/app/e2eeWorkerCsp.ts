/**
 * Content-Security-Policy for the encrypted-conversations worker ONLY (ADR-0016, web client; approved by the owner
 * on 2026-12-30 for this one worker).
 *
 * The document policy (createApp.ts) has no 'wasm-unsafe-eval' and keeps it that way
 * (scripts/release-integrity.test.js). A dedicated worker loaded from its own URL is governed by the policy of ITS
 * response, so WebAssembly compilation is allowed for this one same-origin script and nowhere else:
 *   · script-src 'self' 'wasm-unsafe-eval' — compile the module of bridge-e2ee; JavaScript eval stays blocked;
 *   · connect-src 'self' — the worker fetches that module from this server and nothing else (it does not talk to
 *     the API: the page carries what is sealed);
 *   · everything else 'none'.
 */
import path from 'path';
import type { Response } from 'express';

export const E2EE_WORKER_FILE = 'e2ee-worker.js';
export const E2EE_MODULE_FILE = 'bridge-e2ee.wasm';

export const E2EE_WORKER_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; form-action 'none'";

/** Called from express.static's setHeaders: replaces the document policy for the worker script only. */
export function applyE2eeWorkerHeaders(res: Response, filePath: string): boolean {
  if (path.basename(path.dirname(filePath)) !== 'js') return false;
  const name = path.basename(filePath);
  if (name === E2EE_WORKER_FILE) {
    res.setHeader('Content-Security-Policy', E2EE_WORKER_CSP);
    res.setHeader('Cache-Control', 'no-cache');
    return true;
  }
  if (name === E2EE_MODULE_FILE) {
    // The worker and its module change together; an old module beside a new worker would not link.
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Type', 'application/wasm');
    return true;
  }
  return false;
}
