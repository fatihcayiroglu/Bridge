// server/routes/upload.ts — Chunked upload (up to 2GB) + legacy 500MB + GIF 100MB
// Sprint 73: cdnStorage.ts kaldırıldı — artık storageAdapter.ts üzerinden çalışır.
//            CDN_PROVIDER=local|s3|r2|minio|b2 (provider-agnostic)
// Sprint 74: sharp require→dynamic import, storage isim çakışması giderildi,
//            DELETE /upload/cdn endpoint'ine dosya sahipliği kontrolü eklendi,
 
//            S3 credential boş string startup validasyonu eklendi.
import express from 'express';
import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import type { ErrorRequestHandler } from 'express';
import { authMiddleware} from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { scanFile } from '../lib/contentScanner';
import { db } from '../db/postgres';
import { Boosts } from '../db/repositories'; // live boost entitlement source
import { sanitizeSvgFile } from '../lib/svgSanitizer';
import { getPrivateStorageAdapter, getPrivateStorageProvider, getStorageAdapter, getProvider } from '../lib/storageAdapter';
import logger from '../lib/logger';
import { hasLiveUploadReference, normalizeUploadKey, storageDeleteKey } from '../lib/uploadReferenceSafety';
import { canonicalExtensionForMime, checkMagicBytes } from '../lib/uploadFileSafety';
import { ImageMetadataError, stripImageMetadataFile, stripUploadedImageOrRefuse } from '../lib/imageMetadata';
import {
  allChunksPresent,
  chunkFileName,
  mergeChunkFiles,
  chunkSessionKey,
  commitChunkTempFile,
  parseChunkContentLength,
  purgeChunkSessionIfIdle,
  tryAcquireChunkFinalization,
  validateChunkMetadata,
  validateFinalUploadSize,
  parseChunkDigest,
  CHUNK_UPLOAD_ID,
  committedChunkIndices,
  committedChunkDigests,
  recordChunkDigest,
} from '../lib/chunkUploadSafety';
import {
  acquireObjectFinalizationLock,
  addObjectChunk,
  hasAllObjectChunks,
  initObjectChunkStaging,
  isObjectChunkStagingEnabled,
  mergeObjectChunks,
  objectChunkKey,
  purgeObjectChunkStaging,
  readObjectChunkStaging,
  ObjectChunkStagingConflictError,
  type ObjectChunkStaging,
} from '../lib/chunkStagingObjects';
import {
  chunkQuotaConfig,
  releaseChunkQuotaSession,
  reserveChunkQuota,
  type ChunkReservation,
} from '../lib/chunkUploadQuota';

import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { isNodeAlive } from '../lib/nodeLiveness';
import {
  CHUNK_NODE_ID,
  clearChunkStagingNode,
  markChunkStagingNode,
  readChunkStagingNode,
  readFinalizedChunkUpload,
  recordFinalizedChunkUpload,
} from '../lib/chunkUploadSession';
import { uploadRoot, uploadDir } from '../lib/runtimePaths';
import { diskState, STORAGE_FULL } from '../lib/diskSpace';
import { respondDiscardingBody } from '../lib/httpRequestDrain';
import { afterDiscardingBody } from '../lib/httpRequestDrain';
import { envSafeInt } from '../lib/envNumbers';
import { hasCapability } from '../lib/adminAuthority';
const router = express.Router();

// ── WebP otomatik dönüşüm (sharp, opsiyonel) ─────────────────────────────────
// WEBP_CONVERT=true env ile aktif edilir.
// Kalite: WEBP_QUALITY (0-100, varsayılan 82)
// Yalnızca raster görüntüler dönüştürülür: jpeg/png/tiff/bmp
// GIF ve SVG atlanır (animasyon/vektör korunur)
// Sprint 74: require() → dynamic import() (no eslint-disable workaround needed)
type SharpWebp = { webp(opts: Record<string, unknown>): { toFile(out: string): Promise<{ size: number }> } };
type SharpFn = (input: string) => SharpWebp & { rotate(): SharpWebp };
let _sharp: SharpFn | null = null;
let _sharpLoaded = false;

const WEBP_CONVERT = process.env.WEBP_CONVERT === 'true';
const WEBP_QUALITY = envSafeInt('WEBP_QUALITY', 82, { min: 1, max: 100 });
const WEBP_RASTER  = new Set(['image/jpeg', 'image/png', 'image/tiff', 'image/bmp']);

async function getSharp(): Promise<SharpFn | null> {
  if (_sharpLoaded) return _sharp;
  _sharpLoaded = true;
  try {
    const mod = await import('sharp');
    _sharp = (mod.default ?? mod) as unknown as SharpFn;
  } catch {
    const { default: logger } = await import('../lib/logger');
    logger.warn(
      { event: 'upload.webp.sharp_missing' },
      'WEBP_CONVERT=true ama sharp yüklü değil — npm install sharp',
    );
  }
  return _sharp;
}

async function maybeConvertToWebP(
  filePath: string,
  mimetype: string,
): Promise<{ filePath: string; mimetype: string; converted: boolean }> {
  if (!WEBP_CONVERT || !WEBP_RASTER.has(mimetype)) {
    return { filePath, mimetype, converted: false };
  }
  const sharp = await getSharp();
  if (!sharp) return { filePath, mimetype, converted: false };
  const webpPath = filePath.replace(/\.[^.]+$/, '.webp');
  try {
    // `.rotate()` applies the EXIF orientation to the pixels: the re-encode drops
    // every EXIF field, and without it a portrait phone photo is stored sideways.
    await sharp(filePath).rotate().webp({ quality: WEBP_QUALITY, effort: 4 }).toFile(webpPath);
  } catch (error) {
    try { if (fs.existsSync(webpPath)) fs.unlinkSync(webpPath); } catch {}
    throw error;
  }
  fs.unlink(filePath, () => {});
  return { filePath: webpPath, mimetype: 'image/webp', converted: true };
}

// ── Upload sahipliği kaydı ─────────────────────────────────────────────────────
// Sprint 75: DELETE /cdn artık bu tabloya bakıyor — messages ILIKE araması yok.
async function recordUpload(userId: string, key: string, originalName: string, mimeType: string): Promise<void> {
  const { default: loaderDb } = await import('../db/loader');
  await (loaderDb as unknown as { uploads: { insert(doc: Record<string, unknown>): Promise<unknown> } })
    .uploads.insert({
      _id:          uuidv4(),
      userId,
      key,
      originalName: originalName.slice(0, 500),
      mimeType:     mimeType.slice(0, 100),
      createdAt:    Date.now(),
    });
}

/** `true` = the ownership row is durable, `false` = it is not, `null` = unknown. */
async function uploadRowCommitted(userId: string, key: string): Promise<boolean | null> {
  try {
    const { default: loaderDb } = await import('../db/loader');
    const row = await (loaderDb as unknown as { uploads: { findOne(q: Record<string, unknown>): Promise<unknown> } })
      .uploads.findOne({ key, userId });
    return Boolean(row);
  } catch {
    return null;
  }
}

async function recordUploadOrRollback(
  userId: string,
  key: string,
  originalName: string,
  mimeType: string,
  adapter: { deleteFile(key: string): Promise<void> },
  provider: string,
): Promise<void> {
  try {
    await recordUpload(userId, key, originalName, mimeType);
  } catch (err) {
    // A failed INSERT is not proof that nothing was written: the COMMIT can
    // reach PostgreSQL while its reply is lost. Deleting the bytes then leaves
    // an ownership row for an object that no longer exists (measured in the
    // multi-node harness, UPF-02). Resolve the outcome before any rollback.
    const committed = await uploadRowCommitted(userId, key);
    if (committed === true) {
      logger.warn({ key, event: 'upload.ownership_commit_ambiguous_resolved' },
        'Upload ownership INSERT reported an error but the row is durable; upload kept');
      return;
    }
    if (committed === null) {
      // Outcome unknown: keep the bytes. An unreferenced object is reclaimed by
      // the unreferenced-upload sweep; a row without bytes would be permanent.
      logger.error({ err, key, provider, event: 'upload.ownership_outcome_unknown' },
        'Upload ownership outcome unknown; stored object kept for the unreferenced-upload sweep');
      throw err;
    }
    try {
      await adapter.deleteFile(storageDeleteKey(key, provider));
    } catch (rollbackErr) {
      logger.error(
        { err: rollbackErr, key, provider, event: 'upload.ownership_rollback_failed' },
        'Upload ownership kaydı başarısız oldu ve storage rollback de başarısız oldu',
      );
    }
    throw err;
  }
}

// With a configured Redis the deployment may run several nodes; chunk staging
// locality is then recorded in the shared authority.
const CHUNK_STAGING_AUTHORITY = Boolean(process.env.REDIS_URL);
// Opt-in object-storage staging. The default and shared-volume paths are
// intentionally untouched; this branch is only active when every deployment
// signal agrees that remote object storage is authoritative.
const OBJECT_CHUNK_STAGING = isObjectChunkStagingEnabled();

const UPLOAD_DIR = uploadRoot();
const CHUNK_DIR  = uploadDir('_chunks');
// `uploadDir()` creates `_chunks` recursively, which also guarantees that the
// upload root exists.  A second existence/mkdir pass here was unreachable and
// could only diverge from the canonical runtime-path helper.

/** Refuses an upload before it is written when the disk is below its floor. */
/** The body is read away first, so that the client sees the answer and not a reset connection. */
export async function roomOnDisk(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const disk = await diskState(UPLOAD_DIR);
  if (disk?.low) {
    res.setHeader('Retry-After', '300');
    respondDiscardingBody(req, res, 507, STORAGE_FULL);
    return;
  }
  next();
}

const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename:    (req, file, cb) => {
    const ext = canonicalExtensionForMime(file.mimetype) ?? '';
    cb(null, `${uuidv4()}${ext}`);
  },
});

const ALLOWED_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml', 'image/tiff', 'image/bmp',
  'application/pdf', 'text/plain', 'text/markdown', 'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/zip', 'application/x-rar-compressed', 'application/x-7z-compressed',
  'application/x-tar', 'application/gzip',
  'application/json', 'text/xml', 'application/xml',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/flac', 'audio/aac', 'audio/webm', 'audio/mp4',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-msvideo',
  // SECURITY: text/html, text/css, text/javascript, application/javascript kaldırıldı.
  // Bu MIME türleri tarayıcıda doğrudan çalıştırılabilir — XSS vektörü.
  // Kullanıcı kodu paylaşmak istiyorsa text/plain kullanmalı.
];
const ALLOWED_TYPE_SET = new Set(ALLOWED_TYPES);

export { checkMagicBytes };

const MAX_FILE_SIZE = envSafeInt('MAX_FILE_SIZE_MB', 2_048, { min: 1, max: 100_000 }) * 1024 * 1024;
const CHUNK_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB per chunk

/**
 * How much of a refused chunk body is discarded before the refusal is answered.
 * A chunk at the limit plus one overflow chunk still gets a clean 4xx; beyond
 * this the body is already far too large to deliver a refusal cheaply, so the
 * socket is dropped rather than read without bound.
 */
const CHUNK_REFUSAL_DRAIN_MAX_BYTES = CHUNK_SIZE_LIMIT + 1024 * 1024;

/**
 * A chunk refusal decided from headers, metadata or quota can happen while the
 * request body is still arriving. Answering right away leaves unread data in
 * the socket; when the client asked for `Connection: close` (Node's HTTP
 * client, supertest and several SDKs do) the server resets the connection and
 * the client sees ECONNRESET instead of the 4xx — and retries a request whose
 * body can never be accepted.
 *
 * `afterDiscardingBody` (the same contract the pre-Multer 403 paths use) drains
 * the body first, so the refusal is actually delivered. Nothing is written:
 * `resume()` discards the bytes, and the chain never reaches the chunk writer.
 * This wrapper only adds response headers (`Retry-After`) and the byte bound
 * that keeps such a refusal from reading an arbitrary amount of data.
 */
function refuseChunkRequest(
  req: express.Request,
  res: express.Response,
  status: number,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
): void {
  afterDiscardingBody(req, () => {
    if (res.headersSent) return;
    for (const [name, value] of Object.entries(headers)) res.set(name, value);
    res.status(status).json(payload);
  }, { maxBytes: CHUNK_REFUSAL_DRAIN_MAX_BYTES });
}

/** CDN nesne key'i oluştur; local modda null döner */
function _privateStorageKey(filename: string): string | null {
  return getPrivateStorageProvider() !== 'local' ? `uploads/${filename}` : null;
}

/** Canonical application URL for protected root-level attachments. */
function protectedUploadUrl(filename: string): string {
  return `/uploads/${path.basename(filename)}`;
}


// ── Sprint 93: Boost tier upload limit ───────────────────────────────────────
const BOOST_LIMITS: Record<number, number> = { 0: 25, 1: 25, 2: 50, 3: 100 };

async function getBoostUploadLimitBytes(userId: string): Promise<number> {
  try {
    // SECURITY/CORRECTNESS: cached servers.boostTier is not an entitlement source.
    // A 30-day boost can expire without any write touching the denormalized cache,
    // and banned memberships must not keep granting perks. The repository derives
    // the tier from current, non-expired boosts on non-banned memberships.
    const tier = await Boosts.getHighestActiveTierForUser(userId);
    const limitMB = BOOST_LIMITS[tier] ?? 25;
    return limitMB * 1024 * 1024;
  } catch {
    return 25 * 1024 * 1024; // fallback
  }
}

// ── LEGACY SINGLE UPLOAD (≤ 500 MB, multer) ──────────────────────────────────
const smallUpload = multer({
  storage: diskStorage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('File type not allowed'), { status: 415 }));
  },
});

/**
 * @openapi
 * /upload:
 *   post:
 *     tags: [Upload]
 *     summary: Dosya yükle (max 500MB, legacy — büyük dosyalar için /upload/chunk kullanın)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary }
 *     responses:
 *       200:
 *         description: Yükleme başarılı
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url:      { type: string, format: uri }
 *                 fileName: { type: string }
 *                 fileType: { type: string }
 *                 size:     { type: integer }
 *                 webp:     { type: boolean }
 *                 cdn:      { type: string }
 *                 key:      { type: string }
 *       415: { description: Desteklenmeyen dosya türü }
 *       429: { description: Rate limit aşıldı }
 */

/**
 * ════════════════════════════════════════════════════════════════════════════
 * COK PARCALI (multipart) AYRISTIRMA HATALARI 400 DONER, 500 DEGIL
 * ════════════════════════════════════════════════════════════════════════════
 * `multer`/`busboy` bozuk bir istegi REDDETTIGINDE hata rota koduna hic
 * ulasmadan global hata isleyicisine dusuyordu ve istemciye 500 donuyordu.
 *
 * DOGRUDAN OLCULDU — dosya adinda NULL bayti:
 *     POST /api/upload  (filename: "a\0.png")
 *       → 500 Internal server error
 *       → sunucu gunlugu: "Malformed part header"
 *
 * Bu bir GUVENLIK ACIGI DEGILDIR (veri sizmaz, dogrulama atlanmaz) ama
 * bozuk ISTEMCI girdisi SUNUCU hatasi olarak raporlanmamalidir: gercek
 * arizalari maskeler ve izleme gurultusu uretir.
 *
 * Boyut asimi da burada dogru kodla (413) yanitlanir.
 */
function handleUploadErrors(
  mw: (req: express.Request, res: express.Response, next: (err?: unknown) => void) => void,
) {
  return (req: express.Request, res: express.Response, next: (err?: unknown) => void): void => {
    mw(req, res, (err?: unknown) => {
      if (!err) return next();
      const e = err as { code?: string; status?: number; message?: string };
      if (e?.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'File too large' });
        return;
      }
      // ── NEDEN HER ZAMAN 400 ────────────────────────────────────────────
      // `fileFilter` reddettigi turlere `status: 415` isaretler, ancak
      // SEVK EDILMIS davranis 400'dur: global hata isleyicisi `err.status`
      // degerini kullanmiyordu ve `tests/upload.test.ts` bunu 400 olarak
      // BELGELIYOR. Bu duzeltmenin amaci 500 → 400 idi; mevcut 400 → 415
      // sozlesmesini DEGISTIRMEK degil. Istemciler kirilmasin diye
      // durum kodu OLDUGU GIBI birakilir.
      res.status(400).json({ error: e?.message || 'Invalid upload request' });
    });
  };
}

router.post('/', authMiddleware, limits.upload(), roomOnDisk, handleUploadErrors(smallUpload.single('file')), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const filePath = req.file.path;

  // Sprint 93: Boost tier upload limit kontrolü
  const userId = castAuthed(req).user?.id;
  if (userId) {
    const limitBytes = await getBoostUploadLimitBytes(userId);
    if (req.file.size > limitBytes) {
      fs.unlink(filePath, () => {});
      const limitMB = Math.round(limitBytes / 1024 / 1024);
      return res.status(413).json({ error: `File too large. Your server's boost tier allows max ${limitMB} MB.`, code: 'BOOST_LIMIT' });
    }
  }

  if (!checkMagicBytes(filePath, req.file.mimetype)) {
    fs.unlink(filePath, () => {});
    return res.status(400).json({ error: 'File content does not match its declared type' });
  }

  try {
    await scanFile(filePath, {
      userId:   req.user?.id,
      username: req.user?.username,
      filename: req.file.originalname,
      mimetype: req.file.mimetype,
      fileSize: req.file.size,
    });
  } catch (scanErr: unknown) {
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
    const e = scanErr as { statusCode?: number; message?: string; code?: string };
    return res.status(e.statusCode || 422).json({ error: e.message, code: e.code });
  }

  // SVG sanitizasyonu
  if (req.file.mimetype === 'image/svg+xml') {
    const svgResult = await sanitizeSvgFile(filePath);
    if (!svgResult.safe) {
      fs.unlink(filePath, () => {});
      return res.status(422).json({ error: 'SVG contains dangerous content', code: 'SVG_UNSAFE' });
    }
  }

  // P7 B3: GPS, device, serial, capture time, thumbnails — gone before storage.
  const stripped = await stripUploadedImageOrRefuse(res, req.file);
  if (!stripped) return;

  const safeOriginalName = path.basename(req.file.originalname).replace(/[^\w.-]/g, '_').slice(0, 200);

  // WebP dönüşüm (opsiyonel)
  const webpResult    = await maybeConvertToWebP(filePath, req.file.mimetype);
  const finalPath     = webpResult.filePath;
  const finalMime     = webpResult.mimetype;
  const finalExt      = webpResult.converted ? '.webp' : path.extname(req.file.filename);
  const finalFilename = webpResult.converted
    ? req.file.filename.replace(/\.[^.]+$/, '.webp')
    : req.file.filename;

  // Depolama (provider-agnostic)
  const cdnAdapter = getPrivateStorageAdapter();
  const cdnKey     = _privateStorageKey(finalFilename);
  let result;
  try {
    result = await cdnAdapter.uploadFile(finalPath, cdnKey ?? finalFilename, { contentType: finalMime });
  } catch (error) {
    try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch {}
    throw error;
  }

  // Sahiplik kaydı — DELETE /cdn bu tabloya bakacak
  const uploadKey = cdnKey ?? `uploads/${finalFilename}`;
  const authUser  = castAuthed(req).user as { id: string };
  await recordUploadOrRollback(authUser.id, uploadKey, safeOriginalName, finalMime, cdnAdapter, result.provider);

  res.json({
    // Never expose a remote public-origin URL for a private message attachment.
    // `/uploads/<id>` is authorized on every byte request and remote providers
    // are proxied through that same application boundary.
    url:      protectedUploadUrl(finalFilename),
    fileName: safeOriginalName.replace(/\.[^.]+$/, finalExt),
    fileType: finalMime,
    size:     stripped.bytesAfter,
    ...(webpResult.converted && { webp: true }),
  });
});

// ── CHUNKED UPLOAD (resumable, ≤ 2 GB) ───────────────────────────────────────
/**
 * @openapi
 * /upload/chunk:
 *   post:
 *     tags: [Upload]
 *     summary: Parçalı yükleme (chunked upload, max 2GB)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: x-upload-id,    in: header, required: true,  schema: { type: string } }
 *       - { name: x-chunk-index,  in: header, required: true,  schema: { type: integer } }
 *       - { name: x-total-chunks, in: header, required: true,  schema: { type: integer } }
 *       - { name: x-file-name,    in: header, required: true,  schema: { type: string } }
 *       - { name: x-file-type,    in: header, schema: { type: string } }
 *       - { name: x-chunk-sha256, in: header, schema: { type: string, pattern: '^[a-f0-9]{64}$' }, description: 'Optional SHA-256 of the chunk body; verified before commit' }
 *       - { name: x-file-sha256, in: header, schema: { type: string, pattern: '^[a-f0-9]{64}$' }, description: 'Optional SHA-256 of the original complete file, repeated on every chunk' }
 *     requestBody:
 *       required: true
 *       content:
 *         application/octet-stream:
 *           schema: { type: string, format: binary }
 *     responses:
 *       200:
 *         description: Chunk alındı — done:true son chunk'ta gelir; tamamlanmış yüklemenin her yeniden denemesi aynı done:true yanıtını alır
 *       409:
 *         description: Metadata/bytes conflict, session no longer active, staged on another node (CHUNK_STAGED_ELSEWHERE) or staging lost (CHUNK_STAGING_LOST)
 *       411:
 *         description: Content-Length header missing or malformed
 *       413:
 *         description: Chunk over 10 MB or session over the file entitlement
 *       422:
 *         description: A chunk digest mismatch permits a chunk retry. A whole-file digest mismatch discards the session and requires a new upload.
 *       429:
 *         description: Rate, concurrent-session or temporary-storage quota exceeded
 *       503:
 *         description: Redis rate-limit or quota authority unavailable (fail closed)
 */
/**
 * @openapi
 * /upload/chunk/{uploadId}:
 *   get:
 *     tags: [Upload]
 *     summary: Resume state of the caller's own chunked upload (read-only; never changes quota or staging)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: uploadId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "state 'partial' with totalChunks and received indices, or state 'done' with the finished result" }
 *       400: { description: Invalid upload id }
 *       404: { description: No such session for this user (never started, expired or lost) }
 *       409: { description: Session staged on another live node (CHUNK_STAGED_ELSEWHERE) }
 *       503: { description: Session authority unavailable }
 */
router.get('/chunk/:uploadId', authMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const uploadId = String(req.params.uploadId ?? '');
  if (!CHUNK_UPLOAD_ID.test(uploadId)) return res.status(400).json({ error: 'Invalid upload id' });
  // The key includes the caller's id: another user's session is simply not found.
  const sessionKey = chunkSessionKey((castAuthed(req).user as { id: string }).id, uploadId);
  const unavailable = () => res.status(503).set('Retry-After', '1').json({ error: 'Upload session service temporarily unavailable' });
  let finalized: Awaited<ReturnType<typeof readFinalizedChunkUpload>>;
  try { finalized = await readFinalizedChunkUpload(sessionKey); } catch { return unavailable(); }
  if (finalized) return res.json({ state: 'done', result: finalized.result });
  if (OBJECT_CHUNK_STAGING) {
    // Object staging is authoritative and node-independent. Do not fall back
    // to this node's local manifest: the session may live on another node or
    // in a different local volume entirely.
    let staged;
    try { staged = await readObjectChunkStaging(sessionKey); }
    catch { return unavailable(); }
    if (!staged) return res.status(404).json({ state: 'unknown' });
    const candidates = Object.keys(staged.chunks)
      .map((field) => Number(field))
      .filter((index) => Number.isSafeInteger(index) && index >= 0)
      .sort((a, b) => a - b);
    // Advertise only indexes that resolve to a stored record, so `received` and `digests` always agree.
    const received: number[] = [];
    const digests: Record<string, string> = {};
    for (const index of candidates) {
      const record = staged.chunks[index];
      if (!record) continue;
      received.push(index);
      digests[String(index)] = record.sha256;
    }
    return res.json({
      state: 'partial',
      totalChunks: staged.manifest.totalChunks,
      fileName: staged.manifest.fileName,
      fileType: staged.manifest.fileType,
      ...(staged.manifest.fileSha256 ? { fileSha256: staged.manifest.fileSha256 } : {}),
      received,
      digests,
      staging: 'object',
    });
  }
  const sessionDir = path.join(CHUNK_DIR, sessionKey);
  let manifest: { totalChunks?: unknown; fileName?: unknown; fileType?: unknown; fileSha256?: string } | null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(sessionDir, 'manifest.json'), 'utf8')); } catch { manifest = null; }
  const totalChunks = Number(manifest?.totalChunks);
  if (!manifest || !Number.isSafeInteger(totalChunks) || totalChunks < 1) {
    if (CHUNK_STAGING_AUTHORITY) {
      let stagedOn: string | null;
      try { stagedOn = await readChunkStagingNode(sessionKey); } catch { return unavailable(); }
      if (stagedOn && stagedOn !== CHUNK_NODE_ID) {
        return res.status(409).json({ state: 'elsewhere', code: 'CHUNK_STAGED_ELSEWHERE', stagingNode: stagedOn });
      }
    }
    return res.status(404).json({ state: 'unknown' });
  }
  let received: number[];
  try { received = committedChunkIndices(sessionDir, totalChunks); } catch { return res.status(404).json({ state: 'unknown' }); }
  // Digests let a resuming client prove these chunks came from the same file before it skips them.
  return res.json({
    state: 'partial', totalChunks, fileName: manifest.fileName, fileType: manifest.fileType,
    ...(manifest.fileSha256 ? { fileSha256: manifest.fileSha256 } : {}),
    received, digests: committedChunkDigests(sessionDir, received),
  });
});

router.post('/chunk', authMiddleware, limits.uploadChunk(), roomOnDisk, async (req, res) => {
  const chunkAuthUser = castAuthed(req).user as { id: string };
  const metadata = validateChunkMetadata(
    req.headers as Record<string, string | string[] | undefined>,
    ALLOWED_TYPE_SET,
    MAX_FILE_SIZE,
    CHUNK_SIZE_LIMIT,
  );
  if (!metadata.ok) {
    const error = metadata.status === 413
      ? `File too large (max ${process.env.MAX_FILE_SIZE_MB || 2048}MB)`
      : metadata.error;
    return refuseChunkRequest(req, res, metadata.status, { error });
  }

  // The declared length is the quota lease: it is reserved before a single
  // body byte reaches disk, so it must be known up front. Node's HTTP parser
  // guarantees the delivered body never exceeds a declared Content-Length.
  const declaredLength = parseChunkContentLength(req.headers['content-length']);
  if (declaredLength === null) {
    // A chunked request has the same in-flight-body problem as the size
    // refusals: the body must be discarded before the 411 is written, or a
    // `Connection: close` client sees ECONNRESET and retries a body the server
    // already refused. The drain is bounded, so an endless stream is cut off.
    return refuseChunkRequest(req, res, 411, { error: 'Content-Length is required for chunk uploads' });
  }
  if (declaredLength > CHUNK_SIZE_LIMIT) {
    return refuseChunkRequest(req, res, 413, { error: 'Single chunk too large (max 10MB per chunk)' });
  }

  // X-P8-G: optional per-chunk SHA-256, checked against the bytes actually received before anything is committed.
  const expectedDigest = parseChunkDigest(req.headers['x-chunk-sha256']);
  if (expectedDigest === 'invalid') {
    return refuseChunkRequest(req, res, 400, { error: 'Invalid x-chunk-sha256', code: 'CHUNK_DIGEST_INVALID' });
  }
  const fileSha256 = parseChunkDigest(req.headers['x-file-sha256']);
  if (fileSha256 === 'invalid') {
    return refuseChunkRequest(req, res, 400, { error: 'Invalid x-file-sha256', code: 'FILE_DIGEST_INVALID' });
  }

  const { uploadId, chunkIndex, totalChunks, fileName, fileType } = metadata.value;
  const sessionKey = chunkSessionKey(chunkAuthUser.id, uploadId);
  const sessionDir = path.join(CHUNK_DIR, sessionKey);
  const canonicalChunkPath = path.join(sessionDir, chunkFileName(chunkIndex));
  const manifestPath = path.join(sessionDir, 'manifest.json');
  const manifestValue = {
    uploadId,
    totalChunks,
    fileName,
    fileType,
    ...(fileSha256 ? { fileSha256 } : {}),
  };
  const manifest = JSON.stringify(manifestValue);
  const sessionTtlSeconds = chunkQuotaConfig().sessionTtlMs / 1000;
  const sessionAuthorityUnavailable = (error: unknown) => {
    logger.error({ err: error, event: 'upload.chunk_session_authority_unavailable' }, 'Chunk session authority unavailable; chunk rejected');
    return refuseChunkRequest(req, res, 503, { error: 'Upload quota service temporarily unavailable' }, { 'Retry-After': '1' });
  };

  // An upload that already completed answers every retry with the SAME
  // completion: the final response can be lost after finalization closed the
  // session, and a retry must not open a new (orphan) session instead.
  let finalized: Awaited<ReturnType<typeof readFinalizedChunkUpload>>;
  try {
    finalized = await readFinalizedChunkUpload(sessionKey);
  } catch (error) {
    return sessionAuthorityUnavailable(error);
  }
  if (finalized) {
    if (finalized.manifest !== manifest) {
      return refuseChunkRequest(req, res, 409, { error: 'Upload id is already bound to different metadata' });
    }
    return res.json(finalized.result);
  }

  // Multi-node: a session is staged on the node that received its first chunk
  // unless every node shares the upload root. A chunk that reaches a node
  // without the session's staging must fail loudly — accepting it would stage
  // a partial set that can never be finalized while every chunk returns 200.
  if (CHUNK_STAGING_AUTHORITY && !OBJECT_CHUNK_STAGING && !fs.existsSync(manifestPath)) {
    let stagedOn: string | null;
    try {
      stagedOn = await readChunkStagingNode(sessionKey);
    } catch (error) {
      return sessionAuthorityUnavailable(error);
    }
    // An unknown liveness answer is treated as "alive": the conservative
    // outcome keeps the other node's session intact.
    const stagingNodeAlive = stagedOn && stagedOn !== CHUNK_NODE_ID
      ? await isNodeAlive(stagedOn).catch(() => true)
      : true;
    if (stagedOn && stagedOn !== CHUNK_NODE_ID && stagingNodeAlive) {
      logger.warn({ uploadId, stagingNode: stagedOn, event: 'upload.chunk_staged_elsewhere' },
        'Chunk reached a node that does not hold the session staging');
      return refuseChunkRequest(req, res, 409, {
        error: 'This upload is staged on another server node; route the upload to that node or restart it',
        code: 'CHUNK_STAGED_ELSEWHERE',
        stagingNode: stagedOn,
      });
    }
    if (stagedOn) {
      // The staging is gone: this node lost it (restart without persistent
      // storage, or the idle sweep) or the staging node itself is dead. The
      // committed chunks are unreachable: return the quota the session still
      // holds (else it blocks the user's session slots until the TTL) and make
      // the client restart.
      await releaseChunkQuotaSession(chunkAuthUser.id, sessionKey).catch((error: unknown) => {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_quota_release_failed' }, 'Chunk quota release failed; entry will expire');
      });
      await clearChunkStagingNode(sessionKey).catch(() => undefined);
      logger.warn({ uploadId, stagingNode: stagedOn, event: 'upload.chunk_staging_lost' }, 'Chunk session staging lost; client must restart');
      return refuseChunkRequest(req, res, 409, { error: 'Upload staging was lost; restart the upload', code: 'CHUNK_STAGING_LOST' });
    }
  }
  const boostLimitBytes = await getBoostUploadLimitBytes(chunkAuthUser.id);
  const sessionMaxBytes = Math.min(MAX_FILE_SIZE, boostLimitBytes);

  // In object mode the local canonical filename is only a transfer buffer.
  // Retry identity comes from the shared chunk index, never from this node's
  // upload root (which may be empty or belong to a different node).
  let chunkAlreadyStaged = fs.existsSync(canonicalChunkPath);
  if (OBJECT_CHUNK_STAGING) {
    try {
      const staged = await readObjectChunkStaging(sessionKey);
      chunkAlreadyStaged = Boolean(staged?.chunks[chunkIndex]);
    } catch (error) {
      logger.error({ err: error, uploadId, chunkIndex, event: 'upload.object_staging_read_failed' },
        'Object chunk staging could not be read; chunk rejected');
      res.set('Retry-After', '1');
      return res.status(503).json({
        error: 'Upload staging is temporarily unavailable; retry the chunk',
        code: 'CHUNK_STAGING_UNAVAILABLE',
      });
    }
  }

  // A retry of an already committed chunk adds no committed bytes, so it is
  // not measured against the per-session entitlement (only the user total).
  const reserve = (retry: boolean) => reserveChunkQuota({
    userId: chunkAuthUser.id,
    sessionKey,
    bytes: declaredLength,
    retry,
    sessionMaxBytes,
  });
  let reservation: ChunkReservation;
  try {
    reservation = await reserve(chunkAlreadyStaged);
    if (!reservation.ok && reservation.reason === 'SESSION_BYTES' && fs.existsSync(canonicalChunkPath)) {
      // The same index was committed concurrently between the check and the
      // reservation: this request is a retry after all.
      reservation = await reserve(true);
    }
  } catch (error) {
    logger.error({ err: error, event: 'upload.chunk_quota_unavailable' }, 'Chunk quota authority unavailable; chunk rejected');
    res.set('Retry-After', '1');
    return res.status(503).json({ error: 'Upload quota service temporarily unavailable' });
  }

  if (!reservation.ok) {
    if (reservation.reason === 'SESSIONS') {
      return refuseChunkRequest(req, res, 429, {
        error: 'Too many concurrent chunked uploads',
        code: 'CHUNK_SESSION_LIMIT',
        maxSessions: chunkQuotaConfig().maxSessions,
      }, { 'Retry-After': '30' });
    }
    if (reservation.reason === 'USER_BYTES') {
      return refuseChunkRequest(req, res, 429, { error: 'Chunked upload storage quota exceeded', code: 'CHUNK_QUOTA_EXCEEDED' }, { 'Retry-After': '30' });
    }
    // SESSION_BYTES: the distinct committed chunks plus this new one already
    // exceed the entitlement, so finalization can only reject this file.
    // Purge now (as finalization would) unless another request of the same
    // session is still streaming into the directory.
    if (reservation.sessionInflight === 0) {
      try {
        await releaseChunkQuotaSession(chunkAuthUser.id, sessionKey);
        fs.rmSync(sessionDir, { recursive: true, force: true });
        if (CHUNK_STAGING_AUTHORITY) await clearChunkStagingNode(sessionKey).catch(() => undefined);
      } catch (error) {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_session_purge_failed' }, 'Over-limit chunk session could not be purged; the sweeper will reclaim it');
      }
    }
    const maxMB = Math.round(sessionMaxBytes / 1024 / 1024);
    if (boostLimitBytes <= MAX_FILE_SIZE) {
      return refuseChunkRequest(req, res, 413, { error: `File too large. Your server's boost tier allows max ${maxMB} MB.`, code: 'BOOST_LIMIT' });
    }
    return refuseChunkRequest(req, res, 413, { error: `File too large (max ${maxMB}MB)` });
  }

  const { lease } = reservation;
  const cdnAdapter = getPrivateStorageAdapter();
  // Every exit path that does not commit the lease returns its bytes. The
  // response `close` event is the backstop for aborts and early returns; a
  // refund that cannot reach the authority simply expires with the lease.
  const refundLease = (): void => {
    lease.refund().catch((error: unknown) => {
      logger.warn({ err: error, uploadId, event: 'upload.chunk_lease_refund_failed' }, 'Chunk quota lease refund failed; it will expire');
    });
  };
  res.once('close', refundLease);

  if (reservation.newSession) {
    // A session the quota does not know (never seen, expired or forgotten) may
    // still have an idle directory from an abandoned upload. Its bytes are
    // not accounted, so it is discarded instead of silently resumed.
    try { purgeChunkSessionIfIdle(sessionDir, Date.now(), chunkQuotaConfig().sessionTtlMs); } catch { /* sweeper fallback */ }
  }
  fs.mkdirSync(sessionDir, { recursive: true });

  // A reused uploadId must describe the exact same logical file. Without this
  // invariant one account could accidentally mix chunks from two uploads.
  try {
    fs.writeFileSync(manifestPath, manifest, { flag: 'wx', encoding: 'utf8' });
    if (CHUNK_STAGING_AUTHORITY) {
      await markChunkStagingNode(sessionKey, sessionTtlSeconds).catch((error: unknown) => {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_staging_mark_failed' }, 'Chunk staging node could not be recorded');
      });
    }
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code !== 'EEXIST') {
      fs.rm(sessionDir, { recursive: true, force: true }, () => {});
      throw error;
    }
    try {
      if (fs.readFileSync(manifestPath, 'utf8') !== manifest) {
        return refuseChunkRequest(req, res, 409, { error: 'Upload id is already bound to different metadata' });
      }
    } catch (readError) {
      fs.rm(sessionDir, { recursive: true, force: true }, () => {});
      throw readError;
    }
  }

  // The client may have left during one of the waits above. `aborted` and `close` have then already fired, so nothing
  // below would ever end the write stream: the file would stay, and stay open.
  if (req.destroyed) {
    refundLease();
    return;
  }

  // Write into a unique temporary path first. Only a complete request body is
  // atomically committed to the canonical chunk name, so aborts and concurrent
  // retries cannot leave a partially-overwritten committed chunk.
  const tempChunkPath = path.join(sessionDir, `${chunkFileName(chunkIndex)}.part_${uuidv4()}`);
  const writeStream = fs.createWriteStream(tempChunkPath, { flags: 'wx' });

  let chunkSize = 0;
  // Object staging keys include the chunk digest, so it is always computed
  // (also when the client did not send x-chunk-sha256).
  const chunkHash = crypto.createHash('sha256');
  let rejected = false;
  let requestAborted = false;
  const discardTemp = (): void => {
    try { if (fs.existsSync(tempChunkPath)) fs.unlinkSync(tempChunkPath); } catch {}
  };

  req.on('aborted', () => {
    requestAborted = true;
    writeStream.destroy();
    discardTemp();
  });
  req.on('data', (d: Buffer) => {
    if (rejected || requestAborted) return;
    chunkSize += d.length;
    chunkHash?.update(d);
    // Defence in depth: the parser already bounds the body by Content-Length,
    // and Content-Length is bounded by CHUNK_SIZE_LIMIT above.
    if (chunkSize > CHUNK_SIZE_LIMIT || chunkSize > declaredLength) {
      rejected = true;
      req.unpipe(writeStream);
      req.resume();
      // Answer only after `close` (below) has removed the temp file, so the
      // refusal never races a late open that would recreate it.
      writeStream.once('close', () => {
        if (!res.headersSent) res.status(413).json({ error: 'Single chunk too large (max 10MB per chunk)' });
      });
      writeStream.destroy();
    }
  });

  req.pipe(writeStream);
  // A rejection or abort can land before the stream's asynchronous open has
  // created the temp file; `discardTemp()` above then finds nothing and the
  // late open leaves an unaccounted `.part` behind. `close` fires after the
  // descriptor is released, so the file is removed for certain.
  writeStream.on('close', () => {
    if (rejected || requestAborted) discardTemp();
  });
  writeStream.on('error', () => {
    discardTemp();
    if (rejected || requestAborted || res.headersSent) return;
    res.status(500).json({ error: 'Chunk write failed' });
  });
  writeStream.on('finish', async () => {
    if (rejected || requestAborted || res.headersSent) return;

    // X-P8-G: bytes that differ from what the client hashed are never committed or counted. The lease is refunded
    // by the response `close` handler; the client re-sends the chunk.
    if (expectedDigest && chunkHash!.digest('hex') !== expectedDigest) {
      discardTemp();
      logger.warn({ uploadId, chunkIndex, event: 'upload.chunk_digest_mismatch' }, 'Chunk bytes do not match the declared SHA-256; chunk discarded');
      return res.status(422).json({ error: 'Chunk integrity check failed', code: 'CHUNK_DIGEST_MISMATCH' });
    }

    // Account the bytes BEFORE they become a committed chunk. If the
    // authority cannot confirm, nothing is committed (fail closed); an
    // unconfirmed lease only over-counts until it expires.
    let quotaCommit: 'committed' | 'gone';
    try {
      quotaCommit = await lease.commit();
    } catch (error) {
      discardTemp();
      logger.error({ err: error, uploadId, event: 'upload.chunk_quota_commit_failed' }, 'Chunk quota commit failed; chunk discarded');
      res.set('Retry-After', '1');
      return res.status(503).json({ error: 'Upload quota service temporarily unavailable' });
    }
    if (quotaCommit === 'gone') {
      discardTemp();
      return res.status(409).json({ error: 'Upload session is no longer active; retry the chunk', code: 'CHUNK_SESSION_EXPIRED' });
    }

    let commitResult: 'stored' | 'duplicate' | 'conflict' = 'stored';
    let objectStaging: ObjectChunkStaging | null = null;
    if (OBJECT_CHUNK_STAGING) {
      try {
        const staged = await initObjectChunkStaging(sessionKey, manifestValue, sessionTtlSeconds);
        const existing = staged.chunks[chunkIndex];
        const digest = chunkHash.digest('hex');
        if (existing) {
          // A duplicate adds no committed bytes. Undo this request's lease;
          // the original committed chunk remains in the shared index.
          await lease.uncommit().catch((error: unknown) => {
            logger.warn({ err: error, uploadId, chunkIndex, event: 'upload.chunk_quota_uncommit_failed' }, 'Chunk quota correction failed');
          });
          if (existing.sha256 === digest && existing.size === chunkSize) {
            const updated = await readObjectChunkStaging(sessionKey);
            if (updated && hasAllObjectChunks(updated, totalChunks)) {
              // The final chunk may be a retry after a lost finalization
              // response. Re-enter finalization without re-uploading it.
              objectStaging = updated;
            } else {
              return res.json({ done: false, received: chunkIndex, duplicate: true });
            }
          } else {
            return res.status(409).json({
              error: 'Chunk retry bytes do not match the committed chunk',
              code: 'CHUNK_CONFLICT',
            });
          }
        } else {
          const objectKey = objectChunkKey(sessionKey, chunkIndex, digest);
          try {
            await cdnAdapter.uploadFile(tempChunkPath, objectKey, {
              contentType: 'application/octet-stream',
              deleteLocal: true,
            });
          } catch (error) {
            discardTemp();
            await lease.uncommit().catch(() => undefined);
            logger.error({ err: error, uploadId, chunkIndex, event: 'upload.object_staging_upload_failed' },
              'Object chunk staging upload failed');
            res.set('Retry-After', '1');
            return res.status(503).json({
              error: 'Upload staging is temporarily unavailable; retry the chunk',
              code: 'CHUNK_STAGING_UNAVAILABLE',
            });
          }
          // S3/R2 deletion is asynchronous in the adapter; release the local
          // transfer buffer as soon as the object is acknowledged.
          try { if (fs.existsSync(tempChunkPath)) fs.unlinkSync(tempChunkPath); } catch {}

          let addResult: 'added' | 'duplicate' | 'conflict' | 'missing';
          try {
            addResult = await addObjectChunk(sessionKey, chunkIndex, { sha256: digest, size: chunkSize }, sessionTtlSeconds);
          } catch (error) {
            discardTemp();
            await lease.uncommit().catch(() => undefined);
            logger.error({ err: error, uploadId, chunkIndex, event: 'upload.object_staging_index_failed' },
              'Object chunk staging index write failed');
            res.set('Retry-After', '1');
            return res.status(503).json({
              error: 'Upload staging is temporarily unavailable; retry the chunk',
              code: 'CHUNK_STAGING_UNAVAILABLE',
            });
          }
          if (addResult === 'duplicate') {
            await lease.uncommit().catch((error: unknown) => {
              logger.warn({ err: error, uploadId, chunkIndex, event: 'upload.chunk_quota_uncommit_failed' }, 'Chunk quota correction failed');
            });
            const updated = await readObjectChunkStaging(sessionKey);
            if (updated && hasAllObjectChunks(updated, totalChunks)) objectStaging = updated;
            else return res.json({ done: false, received: chunkIndex, duplicate: true });
          } else if (addResult === 'conflict') {
            // The index holds a different digest, so this new key cannot be
            // the committed object. Remove it before returning the conflict.
            try { await cdnAdapter.deleteFile(objectKey); } catch {}
            await lease.uncommit().catch((error: unknown) => {
              logger.warn({ err: error, uploadId, chunkIndex, event: 'upload.chunk_quota_uncommit_failed' }, 'Chunk quota correction failed');
            });
            return res.status(409).json({
              error: 'Chunk retry bytes do not match the committed chunk',
              code: 'CHUNK_CONFLICT',
            });
          } else if (addResult === 'missing') {
            // The index vanished between the initial read and the add. Do not
            // delete the object here: another node may be writing the same key.
            await lease.uncommit().catch(() => undefined);
            return res.status(503).json({
              error: 'Upload staging changed concurrently; retry the chunk',
              code: 'CHUNK_STAGING_RETRY',
            });
          }
          const updated = await readObjectChunkStaging(sessionKey);
          if (!updated || !hasAllObjectChunks(updated, totalChunks)) {
            return res.json({ done: false, received: chunkIndex, duplicate: false });
          }
          objectStaging = updated;
        }
      } catch (error) {
        if (error instanceof ObjectChunkStagingConflictError) {
          discardTemp();
          await lease.uncommit().catch(() => undefined);
          return res.status(409).json({
            error: 'Upload id is already bound to different metadata',
            code: 'CHUNK_CONFLICT',
          });
        }
        discardTemp();
        await lease.uncommit().catch(() => undefined);
        logger.error({ err: error, uploadId, chunkIndex, event: 'upload.object_staging_commit_failed' },
          'Object chunk staging commit failed');
        res.set('Retry-After', '1');
        return res.status(503).json({
          error: 'Upload staging is temporarily unavailable; retry the chunk',
          code: 'CHUNK_STAGING_UNAVAILABLE',
        });
      }
    } else {
      try {
        commitResult = commitChunkTempFile(sessionDir, chunkIndex, tempChunkPath);
      } catch (error) {
        await lease.uncommit().catch(() => undefined);
        logger.error({ err: error, uploadId, chunkIndex, event: 'upload.chunk_commit_failed' }, 'Chunk commit failed');
        return res.status(500).json({ error: 'Chunk commit failed' });
      }
      if (commitResult !== 'stored') {
        // Duplicate/conflicting bytes were not added to the session. A failed
        // correction over-counts (safe) until the session is released.
        await lease.uncommit().catch((error: unknown) => {
          logger.warn({ err: error, uploadId, chunkIndex, event: 'upload.chunk_quota_uncommit_failed' }, 'Chunk quota correction failed');
        });
      }
      if (commitResult === 'conflict') {
        return res.status(409).json({ error: 'Chunk retry bytes do not match the committed chunk' });
      }
      // The bytes on disk are exactly the ones that matched expectedDigest (a duplicate is byte-identical), so the
      // digest can be recorded for resume. Best effort: a missing digest only means the client re-sends that chunk.
      if (expectedDigest) {
        try { recordChunkDigest(sessionDir, chunkIndex, expectedDigest); }
        catch (error) { logger.warn({ err: error, uploadId, chunkIndex, event: 'upload.chunk_digest_record_failed' }, 'Chunk digest could not be recorded'); }
      }
    }

    // Any arrival can be the one that completes the set. This makes the API
    // genuinely resumable/out-of-order instead of assuming the numerically-last
    // chunk also arrives last.
    if (OBJECT_CHUNK_STAGING) {
      if (!objectStaging || !hasAllObjectChunks(objectStaging, totalChunks)) {
        return res.json({ done: false, received: chunkIndex, duplicate: false });
      }
    } else if (!allChunksPresent(sessionDir, totalChunks)) {
      return res.json({ done: false, received: chunkIndex, duplicate: commitResult === 'duplicate' });
    }

    let finalization: { acquired: boolean; release(): void | Promise<void> } | null;
    try {
      if (OBJECT_CHUNK_STAGING) {
        const objectLease = await acquireObjectFinalizationLock(sessionKey);
        finalization = objectLease
          ? { acquired: true, release: objectLease.release }
          : { acquired: false, release: () => undefined };
      } else {
        finalization = tryAcquireChunkFinalization(sessionDir);
      }
    } catch (error) {
      logger.error({ err: error, uploadId, event: 'upload.chunk_finalize_lock_failed' }, 'Chunk finalization lock failed');
      return res.status(500).json({ error: 'Could not acquire upload finalization lock' });
    }
    if (!finalization || !finalization.acquired) {
      return res.json({ done: false, received: chunkIndex, finalizing: true });
    }

    const ext       = canonicalExtensionForMime(fileType) ?? '';
    const finalName = `${uuidv4()}${ext}`;
    const finalPath = path.join(UPLOAD_DIR, finalName);
    let cleanupPath = finalPath;
    let purgeSession = false;
    // Terminal outcomes remove the session directory AND return its quota
    // before the client hears back, so a client that immediately starts its
    // next upload is not refused a slot this upload still appears to hold.
    let sessionClosed = false;
    const closeSession = async (): Promise<void> => {
      if (sessionClosed) return;
      sessionClosed = true;
      try {
        await fs.promises.rm(sessionDir, { recursive: true, force: true });
      } catch (error) {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_session_purge_failed' }, 'Chunk session directory could not be removed; the sweeper will reclaim it');
      }
      if (OBJECT_CHUNK_STAGING) {
        try {
          await purgeObjectChunkStaging(sessionKey);
        } catch (error) {
          // The finalized completion is already recorded. A failed purge must
          // not turn a successful upload into an error; the sweeper reclaims
          // the expired lease and the unreferenced objects are bounded by TTL.
          logger.warn({ err: error, uploadId, event: 'upload.object_staging_purge_failed' },
            'Object chunk staging could not be purged after finalization');
        }
      }
      // If the authority is unreachable the entry over-counts until it goes
      // stale; it never under-counts.
      await releaseChunkQuotaSession(chunkAuthUser.id, sessionKey).catch((error: unknown) => {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_quota_release_failed' }, 'Chunk quota release failed; entry will expire');
      });
      if (CHUNK_STAGING_AUTHORITY) await clearChunkStagingNode(sessionKey).catch(() => undefined);
    };

    try {
      let assembledSha256: string | null;
      if (OBJECT_CHUNK_STAGING) {
        const staged = await readObjectChunkStaging(sessionKey);
        if (!staged || !hasAllObjectChunks(staged, totalChunks)) {
          throw new Error('Object chunk staging disappeared before finalization');
        }
        assembledSha256 = await mergeObjectChunks(cdnAdapter, staged, finalPath, fileSha256 !== null);
      } else {
        assembledSha256 = await mergeChunkFiles(sessionDir, totalChunks, finalPath, fileSha256 !== null);
      }
      if (fileSha256 && assembledSha256 !== fileSha256) {
        purgeSession = true;
        await fs.promises.unlink(finalPath);
        await closeSession();
        return res.status(422).json({ error: 'Assembled file integrity check failed', code: 'FILE_DIGEST_MISMATCH' });
      }
      const { size } = fs.statSync(finalPath);
      // Re-read the live entitlement: a boost can expire mid-upload.
      const finalBoostLimitBytes = await getBoostUploadLimitBytes(chunkAuthUser.id);
      const sizePolicy = validateFinalUploadSize(size, MAX_FILE_SIZE, finalBoostLimitBytes);
      if (!sizePolicy.ok) {
        purgeSession = true;
        fs.unlink(finalPath, () => {});
        await closeSession();
        const maxMB = Math.round(sizePolicy.maxBytes / 1024 / 1024);
        if (sizePolicy.code === 'BOOST_LIMIT') {
          return res.status(413).json({
            error: `File too large. Your server's boost tier allows max ${maxMB} MB.`,
            code: 'BOOST_LIMIT',
          });
        }
        return res.status(413).json({ error: `File too large (max ${maxMB}MB)` });
      }
      if (!checkMagicBytes(finalPath, fileType)) {
        purgeSession = true;
        fs.unlink(finalPath, () => {});
        await closeSession();
        return res.status(400).json({ error: 'File content does not match its declared type' });
      }

      try {
        await scanFile(finalPath, {
          userId:   req.user?.id,
          username: req.user?.username,
          filename: fileName,
          mimetype: fileType,
          fileSize: size,
        });
      } catch (scanErr: unknown) {
        purgeSession = true;
        try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch {}
        await closeSession();
        const e = scanErr as { statusCode?: number; message?: string; code?: string };
        return res.status(e.statusCode || 422).json({ error: e.message, code: e.code });
      }

      if (fileType === 'image/svg+xml') {
        const svgResult = await sanitizeSvgFile(finalPath);
        if (!svgResult.safe) {
          purgeSession = true;
          fs.unlink(finalPath, () => {});
          await closeSession();
          return res.status(422).json({ error: 'SVG contains dangerous content', code: 'SVG_UNSAFE' });
        }
      }

      let stripped;
      try {
        stripped = await stripImageMetadataFile(finalPath, fileType);
      } catch (error) {
        if (!(error instanceof ImageMetadataError)) throw error;
        purgeSession = true;
        fs.unlink(finalPath, () => {});
        await closeSession();
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
      }

      const chunkWebp      = await maybeConvertToWebP(finalPath, fileType);
      const chunkFinalPath = chunkWebp.filePath;
      cleanupPath = chunkFinalPath;
      const chunkFinalMime = chunkWebp.mimetype;
      const chunkFinalName = chunkWebp.converted ? finalName.replace(/\.[^.]+$/, '.webp') : finalName;
      const safeFileName   = path.basename(fileName).replace(/[^\w.-]/g, '_').slice(0, 200);

      const cdnKey = _privateStorageKey(chunkFinalName);
      let result;
      try {
        result = await cdnAdapter.uploadFile(chunkFinalPath, cdnKey ?? chunkFinalName, { contentType: chunkFinalMime });
      } catch (error) {
        try { if (fs.existsSync(chunkFinalPath)) fs.unlinkSync(chunkFinalPath); } catch {}
        throw error;
      }

      await recordUploadOrRollback(chunkAuthUser.id, cdnKey ?? `uploads/${chunkFinalName}`, safeFileName, chunkFinalMime, cdnAdapter, result.provider);
      const completion = {
        done:     true as const,
        url:      protectedUploadUrl(chunkFinalName),
        fileName: safeFileName.replace(/\.[^.]+$/, chunkWebp.converted ? '.webp' : ext),
        fileType: chunkFinalMime,
        size:     stripped.bytesAfter,
        ...(fileSha256 ? { fileSha256 } : {}),
      };
      // Recorded BEFORE the session closes, so no retry can fall into the gap
      // between "session gone" and "completion known".
      await recordFinalizedChunkUpload(sessionKey, { manifest, result: completion }, sessionTtlSeconds).catch((error: unknown) => {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_completion_record_failed' }, 'Chunk upload completion could not be recorded; a lost response cannot be replayed');
      });
      purgeSession = true;
      await closeSession();

      res.json(completion);
    } catch (e: unknown) {
      // Storage/network/DB transient failures keep the committed chunks so the
      // client can retry a chunk and re-enter finalization without re-uploading
      // the whole file. Terminal validation failures above explicitly purge.
      try { if (fs.existsSync(cleanupPath)) fs.unlinkSync(cleanupPath); } catch {}
      try { if (cleanupPath !== finalPath && fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch {}
      const err = e as Error;
      if (!res.headersSent) res.status(500).json({ error: 'Finalization failed: ' + err.message });
    } finally {
      try { finalization.release(); } catch (error) {
        logger.warn({ err: error, uploadId, event: 'upload.chunk_finalize_unlock_failed' }, 'Chunk finalization lock cleanup failed');
      }
      if (purgeSession) await closeSession();
    }
  });
});


// ── SERVER GIF UPLOAD ─────────────────────────────────────────────────────────
const SERVER_GIF_DIR = path.join(UPLOAD_DIR, 'server-gifs');
if (!fs.existsSync(SERVER_GIF_DIR)) fs.mkdirSync(SERVER_GIF_DIR, { recursive: true });
const serverGifStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, SERVER_GIF_DIR),
  filename: (_req, file, cb) => {
    const ext = canonicalExtensionForMime(file.mimetype) ?? '';
    cb(null, `gif_${uuidv4()}${ext}`);
  },
});
const gifUpload = multer({
  storage: serverGifStorage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/gif', 'image/webp', 'image/png', 'image/jpeg'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('Only image files allowed for GIFs'), { status: 415 }));
  },
});

/**
 * @openapi
 * /upload/server-gif:
 *   post:
 *     tags: [Upload]
 *     summary: Sunucu GIF emoji yükle
 */
router.post('/server-gif', authMiddleware, limits.upload(), handleUploadErrors(gifUpload.single('gif')), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const gifAuthUser = castAuthed(req).user as { id: string };
  const limitBytes = await getBoostUploadLimitBytes(gifAuthUser.id);
  if (req.file.size > limitBytes) {
    fs.unlink(req.file.path, () => {});
    const limitMB = Math.round(limitBytes / 1024 / 1024);
    return res.status(413).json({
      error: `File too large. Your server's boost tier allows max ${limitMB} MB.`,
      code: 'BOOST_LIMIT',
    });
  }
  if (!checkMagicBytes(req.file.path, req.file.mimetype)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'File content mismatch' });
  }
  try {
    await scanFile(req.file.path, {
      userId: req.user?.id,
      username: req.user?.username,
      filename: req.file.originalname,
      mimetype: req.file.mimetype,
      fileSize: req.file.size,
    });
  } catch (scanErr: unknown) {
    try { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch {}
    const e = scanErr as { statusCode?: number; message?: string; code?: string };
    return res.status(e.statusCode || 422).json({ error: e.message, code: e.code });
  }
  const stripped = await stripUploadedImageOrRefuse(res, req.file);
  if (!stripped) return;
  const store  = getStorageAdapter();
  const cdnKey = getProvider() !== 'local' ? `uploads/server-gifs/${req.file.filename}` : null;
  let result;
  try {
    result = await store.uploadFile(req.file.path, cdnKey ?? req.file.filename, { contentType: req.file.mimetype });
  } catch (error) {
    try { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch {}
    throw error;
  }
  await recordUploadOrRollback(gifAuthUser.id, cdnKey ?? `uploads/server-gifs/${req.file.filename}`, req.file.originalname, req.file.mimetype, store, result.provider);
  res.json({
    url:      result.url,
    fileType: req.file.mimetype,
    size:     stripped.bytesAfter,
    ...(result.provider !== 'local' && { cdn: result.provider, key: result.key }),
  });
});

/**
 * @openapi
 * /upload/cdn:
 *   delete:
 *     tags: [Upload]
 *     summary: CDN'den dosya sil
 *     description: >
 *       Yalnızca dosyayı yükleyen kullanıcı veya MANAGE_MESSAGES iznine sahip
 *       kullanıcılar silebilir. Admin kullanıcılar her zaman silebilir.
 */
router.delete('/cdn', authMiddleware, async (req, res) => {
  const key = normalizeUploadKey(req.query.key);
  if (!key) {
    return res.status(400).json({ error: 'Geçersiz CDN key' });
  }

  const authedUser = castAuthed(req).user as { id: string };
  const userId = authedUser.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });

  // ── Sahiplik Kontrolü ─────────────────────────────────────────────────────
  // Admin kullanıcılar doğrudan silebilir.
  const isAdmin = await hasCapability(userId, 'content.remove');

  if (!isAdmin) {
    // Sprint 75: uploads tablosundan doğrudan key+userId kontrolü.
    // Mesaj silinmiş olsa bile sahip bilgisi korunur — ILIKE araması yok.
    const { default: db } = await import('../db/loader');
    const uploadRecord = await (db as unknown as {
      uploads: { findOne(q: Record<string, unknown>): Promise<Record<string, unknown> | null> }
    }).uploads.findOne({ key, userId });

    if (!uploadRecord) {
      return res.status(404).json({ error: 'Dosya bulunamadı veya bu dosyanın sahibi değilsiniz' });
    }
  }

  // Ownership is necessary but not sufficient: a file can be referenced by
  // messages/GDM/DM/GIF/emoji/soundboard/voice rows after upload. Physical
  // deletion must fail closed while any canonical live reference remains.
  if (await hasLiveUploadReference(db._pool, key)) {
    return res.status(409).json({ error: 'Dosya hâlâ kullanımda', code: 'UPLOAD_IN_USE' });
  }

  // Root-level `uploads/<file>` objects are protected attachments and live in
  // the independent private storage boundary. Public subdirectory assets keep
  // using the public CDN adapter.
  const protectedObject = /^uploads\/[^/]+$/.test(key);
  const provider = protectedObject ? getPrivateStorageProvider() : getProvider();
  const cdnAdapter = protectedObject ? getPrivateStorageAdapter() : getStorageAdapter();
  await cdnAdapter.deleteFile(storageDeleteKey(key, provider));

  // The object is gone; retire its ownership metadata too. Do this after the
  // physical delete so a transient storage failure does not make a retry lose
  // authorization. Metadata cleanup failure is non-destructive and observable.
  try {
    const { default: loaderDb } = await import('../db/loader');
    const uploads = (loaderDb as unknown as { uploads?: { remove?: (q: Record<string, unknown>) => Promise<unknown>; delete?: (q: Record<string, unknown>) => Promise<unknown> } }).uploads;
    if (uploads?.remove) await uploads.remove({ key });
    else if (uploads?.delete) await uploads.delete({ key });
  } catch (error) {
    logger.warn({ err: error, key, event: 'upload.ownership_delete_failed' },
      'Physical upload deleted but ownership metadata cleanup failed');
  }
  res.json({ deleted: true, key });
});

// Error handler
const errHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (err instanceof multer.MulterError || (err as { status?: number }).status === 415) {
    if (err.code === 'LIMIT_FILE_SIZE')
      return res.status(413).json({ error: 'File too large' });
    return res.status(400).json({ error: (err as Error).message });
  }
  next(err);
};
router.use(errHandler);

export default router;
