/**
 * P8-07 — serves the on-device transcription model and runtime (owner approved 2026-11-24: Whisper tiny, opt-in).
 *
 * The browser downloads these ONLY after the user turns transcription on (client/js/core/voice/transcription).
 * They come from this server, never from a third-party CDN, so enabling transcription does not reveal the user
 * to Hugging Face or jsDelivr. No audio and no user data ever reach this route; it serves static public files.
 *
 * Only the exact paths in server/transcription-assets.manifest.json are served (no directory listing, no
 * traversal, no other files). When the assets have not been fetched on this server the manifest says so and
 * the client offers no transcription.
 */
/**
 * @openapi
 * /transcription-assets/manifest:
 *   get:
 *     tags: [Voice]
 *     summary: Pinned on-device transcription model/runtime list (availability, sizes, SHA-256)
 *     responses:
 *       200: { description: Asset manifest (never cached) }
 * /transcription-assets/{path}:
 *   get:
 *     tags: [Voice]
 *     summary: One pinned model or runtime file; any path outside the manifest is 404
 *     parameters:
 *       - { in: path, name: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: File bytes (immutable cache) }
 *       404: { description: Not a listed asset, or not fetched on this server }
 */
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import logger from '../lib/logger';
import { SERVER_ROOT } from '../lib/runtimePaths';

interface AssetFile { path: string; size: number; sha256: string }
interface Manifest { model: string; revision: string; files: AssetFile[] }

const TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

/** `server/transcription-assets.manifest.json` — from SERVER_ROOT, so the compiled server (dist/routes) finds it too. */
export function defaultManifestPath(root: string = SERVER_ROOT): string {
  return path.join(root, 'transcription-assets.manifest.json');
}

export function loadManifest(file = defaultManifestPath()): Manifest {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
  for (const f of raw.files) {
    if (!/^[a-z0-9_.-]+(\/[a-zA-Z0-9_.-]+)*$/.test(f.path) || f.path.includes('..')) throw new Error(`unsafe asset path ${f.path}`);
  }
  return raw;
}

export function assetsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.TRANSCRIPTION_ASSETS_DIR || path.join(SERVER_ROOT, 'transcription-assets'));
}

/** True only when every listed file is present with its listed size (hashes are checked by the fetch script). */
export function assetsAvailable(manifest: Manifest, dir: string): boolean {
  return manifest.files.every((f) => {
    try { return fs.statSync(path.join(dir, f.path)).size === f.size; } catch { return false; }
  });
}

export function createTranscriptionAssetsRouter(opts: { manifest?: Manifest; dir?: string } = {}) {
  let manifest: Manifest;
  try {
    manifest = opts.manifest ?? loadManifest();
  } catch (err) {
    // An optional feature must never stop the server from starting: without a readable manifest, transcription is
    // simply unavailable (the client shows "not available") and no file is served.
    logger.warn({ err: err instanceof Error ? err.message : String(err), event: 'transcription.manifest_unreadable' },
      'On-device transcription disabled: asset manifest unreadable.');
    manifest = { model: 'unavailable', revision: 'none', files: [] };
  }
  const dir = opts.dir ?? assetsDir();
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  const router = express.Router();

  router.get('/manifest', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const available = manifest.files.length > 0 && assetsAvailable(manifest, dir);
    res.json({
      available,
      model: manifest.model,
      revision: manifest.revision,
      totalBytes: manifest.files.reduce((n, f) => n + f.size, 0),
      files: manifest.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    });
  });

  router.get('/*rest', (req: Request, res: Response) => {
    const rel = String(req.path).replace(/^\/+/, '');
    const entry = byPath.get(rel);
    if (!entry) return res.status(404).end();
    const full = path.join(dir, entry.path);
    let size: number;
    try { size = fs.statSync(full).size; } catch { return res.status(404).end(); }
    if (size !== entry.size) return res.status(404).end();
    res.setHeader('Content-Type', TYPES[path.extname(full)] ?? 'application/octet-stream');
    // Content-addressed by the pinned revision: safe to cache for a long time.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(size));
    fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
  });

  return router;
}

export default createTranscriptionAssetsRouter;
