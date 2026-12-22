// Node-independent chunk staging for object-storage deployments.
//
// WHY
// CHUNK_STAGING_AUTHORITY only proves that Redis is shared; it does not make
// the per-node `_chunks/<session>` directories shared. With Kubernetes
// emptyDir (or any other local volume) a chunk routed to a node that did not
// receive the first chunk fails with CHUNK_STAGED_ELSEWHERE, and an upload
// whose final chunk is lost can strand a session. Object storage makes the
// chunks themselves authoritative, so any node can finalize any upload.
//
// WHAT LIVES WHERE
//   Redis hash   chunkidx:<sessionKey>  one field per committed chunk
//                c<index> -> { sha256, size }   (HSETNX: first writer wins)
//   Redis string chunkobjmeta:<sessionKey>       immutable manifest + TTL
//   S3/R2/...   chunk-staging/<sessionKey>/<index>-<sha256>
//
// The chunk key includes the verified SHA-256, so a retry with different
// bytes can never overwrite the committed object. HSETNX plus a value
// comparison makes that conflict explicit instead of silently replacing a
// chunk. Completeness is derived from the hash, never from the last request.
//
// The default mode is unchanged: without BRIDGE_CHUNK_STAGING_BACKEND=object
// the route still stages locally (or on a shared volume) and preserves the
// documented CHUNK_STAGED_ELSEWHERE / CHUNK_STAGING_LOST behavior. This is
// an opt-in deployment switch, not a silent rewrite of existing storage.

import crypto from 'crypto';
import fs from 'fs';
import { pipeline } from 'stream/promises';
import { cache } from './redisAdapter';
import { getPrivateStorageAdapter } from './storageAdapter';
import logger from './logger';

export const OBJECT_STAGING_PREFIX = 'chunk-staging/';
const META_KEY_SUFFIX = 'chunkobjmeta';
const INDEX_KEY_SUFFIX = 'chunkobjidx';
const LOCK_KEY_SUFFIX = 'chunkobjfinalize';
const LOCK_STALE_MS = 24 * 60 * 60 * 1000;

export interface ObjectChunkManifest {
  uploadId: string;
  totalChunks: number;
  fileName: string;
  fileType: string;
  fileSha256?: string;
}

export interface ObjectChunkRecord {
  sha256: string;
  size: number;
}

interface ObjectChunkMeta {
  manifest: ObjectChunkManifest;
  updatedAt: number;
}

export interface ObjectChunkStaging {
  sessionKey: string;
  manifest: ObjectChunkManifest;
  chunks: Record<number, ObjectChunkRecord>;
}

export class ObjectChunkStagingConflictError extends Error {
  constructor(message = 'Object chunk staging conflicts with the existing session') {
    super(message);
    this.name = 'ObjectChunkStagingConflictError';
  }
}

export function isObjectChunkStagingEnabled(): boolean {
  if (process.env.BRIDGE_CHUNK_STAGING_BACKEND !== 'object') return false;
  if (!process.env.REDIS_URL) return false;
  // The object provider must actually be remote. The local adapter has no
  // prefix listing and would put the same bytes back on one node.
  const provider = process.env.PRIVATE_STORAGE_PROVIDER
    ?? process.env.CDN_PROVIDER
    ?? 'local';
  return provider !== 'local';
}

function objectMetaKey(sessionKey: string): string {
  return `${META_KEY_SUFFIX}:${sessionKey}`;
}

function objectIndexKey(sessionKey: string): string {
  return `${INDEX_KEY_SUFFIX}:${sessionKey}`;
}

function objectLockKey(sessionKey: string): string {
  return `${LOCK_KEY_SUFFIX}:${sessionKey}`;
}

export function objectChunkKey(sessionKey: string, chunkIndex: number, sha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new TypeError('invalid chunk sha256');
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) throw new TypeError('invalid chunk index');
  return `${OBJECT_STAGING_PREFIX}${sessionKey}/${String(chunkIndex).padStart(6, '0')}-${sha256}`;
}

function sameManifest(a: ObjectChunkManifest, b: ObjectChunkManifest): boolean {
  return a.uploadId === b.uploadId
    && a.totalChunks === b.totalChunks
    && a.fileName === b.fileName
    && a.fileType === b.fileType
    && (a.fileSha256 ?? null) === (b.fileSha256 ?? null);
}

async function readObjectChunks(sessionKey: string): Promise<Record<number, ObjectChunkRecord>> {
  const raw = await cache.hgetAll<ObjectChunkRecord>(objectIndexKey(sessionKey));
  const chunks: Record<number, ObjectChunkRecord> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!/^c[0-9]+$/.test(field) || !value || typeof value !== 'object') continue;
    const index = Number(field.slice(1));
    if (!Number.isSafeInteger(index) || !Number.isFinite(value.size) || value.size < 0) continue;
    if (!/^[a-f0-9]{64}$/.test(value.sha256)) continue;
    chunks[index] = { sha256: value.sha256, size: value.size };
  }
  return chunks;
}

export async function readObjectChunkStaging(sessionKey: string): Promise<ObjectChunkStaging | null> {
  const meta = await cache.getAuthoritative<ObjectChunkMeta>(objectMetaKey(sessionKey));
  if (!meta || !meta.manifest) return null;
  return {
    sessionKey,
    manifest: meta.manifest,
    chunks: await readObjectChunks(sessionKey),
  };
}

/**
 * Create the session metadata once, or return the existing manifest when it
 * matches. A conflicting manifest for the same upload id is refused before
 * any object is written, so two logical files cannot share one staging key.
 */
export async function initObjectChunkStaging(
  sessionKey: string,
  manifest: ObjectChunkManifest,
  ttlSeconds: number,
): Promise<ObjectChunkStaging> {
  const created = await cache.setIfAbsentAuthoritative(
    objectMetaKey(sessionKey),
    { manifest, updatedAt: Date.now() },
    Math.max(1, Math.ceil(ttlSeconds)),
  );
  if (created) {
    await cache.hExpire(objectIndexKey(sessionKey), Math.max(1, Math.ceil(ttlSeconds)));
    return { sessionKey, manifest, chunks: {} };
  }
  const existing = await cache.getAuthoritative<ObjectChunkMeta>(objectMetaKey(sessionKey));
  if (!existing?.manifest) throw new Error('Object staging metadata disappeared after init');
  if (!sameManifest(existing.manifest, manifest)) throw new ObjectChunkStagingConflictError();
  return { sessionKey, manifest: existing.manifest, chunks: await readObjectChunks(sessionKey) };
}

export type AddObjectChunkResult = 'added' | 'duplicate' | 'conflict' | 'missing';

export async function addObjectChunk(
  sessionKey: string,
  chunkIndex: number,
  record: ObjectChunkRecord,
  ttlSeconds: number,
): Promise<AddObjectChunkResult> {
  const field = `c${chunkIndex}`;
  const added = await cache.hSetNX(objectIndexKey(sessionKey), field, record);
  if (added) {
    try {
      await cache.hExpire(objectIndexKey(sessionKey), Math.max(1, Math.ceil(ttlSeconds)));
      // Keep the manifest lease alive with the chunk index. If either TTL
      // refresh fails, remove the index entry: a partial view must not look
      // complete, and the sweeper can reclaim the object once the meta lease
      // expires.
      await cache.expire(objectMetaKey(sessionKey), Math.max(1, Math.ceil(ttlSeconds)));
    } catch (error) {
      // The index would otherwise be immortal (or inherited an old TTL).
      // Remove the field so the caller can undo the quota commit and object.
      await cache.hdel(objectIndexKey(sessionKey), field).catch(() => undefined);
      throw error;
    }
    return 'added';
  }
  const current = await cache.hget<ObjectChunkRecord>(objectIndexKey(sessionKey), field);
  if (!current) return 'missing';
  return current.sha256 === record.sha256 && current.size === record.size ? 'duplicate' : 'conflict';
}

export function hasAllObjectChunks(staging: ObjectChunkStaging | null, totalChunks: number): boolean {
  if (!staging) return false;
  for (let index = 0; index < totalChunks; index++) {
    if (!staging.chunks[index]) return false;
  }
  return true;
}

export async function refreshObjectChunkTtl(sessionKey: string, ttlSeconds: number): Promise<void> {
  const ttl = Math.max(1, Math.ceil(ttlSeconds));
  const meta = await cache.expire(objectMetaKey(sessionKey), ttl);
  const index = await cache.hExpire(objectIndexKey(sessionKey), ttl);
  if (!meta || !index) throw new Error('Object staging metadata expired');
}

/**
 * Stream staged chunks in canonical order to a local final path. A failed
 * merge removes the partial artifact, matching the local merger's guarantee.
 */
export async function mergeObjectChunks(
  adapter: { readFile(key: string): Promise<{ body: NodeJS.ReadableStream; contentLength?: number }> },
  staging: ObjectChunkStaging,
  finalPath: string,
  verifyHash: boolean,
): Promise<string | null> {
  const hash = verifyHash ? crypto.createHash('sha256') : null;
  try {
    for (let index = 0; index < staging.manifest.totalChunks; index++) {
      const record = staging.chunks[index];
      if (!record) throw new Error(`Missing staged chunk ${index}`);
      const source = await adapter.readFile(objectChunkKey(staging.sessionKey, index, record.sha256));
      let received = 0;
      source.body.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (hash) hash.update(chunk);
      });
      await pipeline(
        source.body,
        fs.createWriteStream(finalPath, { flags: index === 0 ? 'w' : 'a' }),
      );
      if (received !== record.size) {
        throw new Error(`Staged chunk ${index} size mismatch: expected ${record.size}, received ${received}`);
      }
      if (source.contentLength !== undefined && source.contentLength !== record.size) {
        throw new Error(`Staged chunk ${index} content-length mismatch`);
      }
    }
    return hash?.digest('hex') ?? null;
  } catch (error) {
    try { fs.rmSync(finalPath, { force: true }); } catch { /* caller cleanup remains a fallback */ }
    throw error;
  }
}

async function deleteStagedObjects(
  adapter: { deleteFile(key: string): Promise<void> },
  keys: Iterable<string>,
): Promise<number> {
  let removed = 0;
  for (const key of keys) {
    try {
      await adapter.deleteFile(key);
      removed += 1;
    } catch (error) {
      // S3 deletes are idempotent; a missing object is not a cleanup failure.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'NotFound') {
        logger.warn({ key, event: 'chunk.object_staging_delete_failed' },
          'Could not delete staged chunk object; the sweeper will retry');
      }
    }
  }
  return removed;
}

export async function purgeObjectChunkStaging(sessionKey: string): Promise<{ removedObjects: number }> {
  const adapter = getPrivateStorageAdapter();
  const prefix = `${OBJECT_STAGING_PREFIX}${sessionKey}/`;
  const keys = new Set<string>();
  let listed = false;
  if (typeof adapter.listFilesPrefix === 'function') {
    try {
      const objects = await adapter.listFilesPrefix(prefix);
      for (const object of objects) keys.add(object.key);
      listed = true;
    } catch (error) {
      logger.warn({ err: error, sessionKey, event: 'chunk.object_staging_list_failed' },
        'Could not list staged objects for terminal cleanup');
    }
  }
  if (!listed) {
    // Metadata/index unavailable or listing unsupported: at least remove the
    // records we can still read. Orphaned objects are sweeper's job.
    const index = await cache.hgetAll<ObjectChunkRecord>(objectIndexKey(sessionKey)).catch(() => ({}));
    for (const [field, record] of Object.entries(index)) {
      if (!/^c[0-9]+$/.test(field) || !record?.sha256) continue;
      const indexNumber = Number(field.slice(1));
      if (Number.isSafeInteger(indexNumber)) keys.add(objectChunkKey(sessionKey, indexNumber, record.sha256));
    }
  }
  const removedObjects = await deleteStagedObjects(adapter, keys);
  await cache.delAuthoritative(objectMetaKey(sessionKey)).catch(() => undefined);
  await cache.delAuthoritative(objectIndexKey(sessionKey)).catch(() => undefined);
  return { removedObjects };
}

/**
 * Reap object staging for sessions whose metadata expired. The metadata TTL
 * is the same lease the quota module uses, so an expired meta means the
 * session is no longer active; its objects are unreachable and must not
 * accumulate in the bucket.
 */
export async function sweepObjectChunkStaging(): Promise<{ removedSessions: number; removedObjects: number }> {
  if (!isObjectChunkStagingEnabled()) return { removedSessions: 0, removedObjects: 0 };
  const adapter = getPrivateStorageAdapter();
  if (typeof adapter.listFilesPrefix !== 'function') {
    throw new Error('Private storage adapter does not implement listFilesPrefix');
  }
  const objects = await adapter.listFilesPrefix(OBJECT_STAGING_PREFIX);
  const sessions = new Set<string>();
  for (const object of objects) {
    const [root, sessionKey, ...rest] = object.key.split('/');
    if (root === 'chunk-staging' && sessionKey !== undefined && rest.length >= 1) sessions.add(sessionKey);
  }
  let removedSessions = 0;
  let removedObjects = 0;
  for (const sessionKey of sessions) {
    let meta: ObjectChunkMeta | null;
    try {
      meta = await cache.getAuthoritative<ObjectChunkMeta>(objectMetaKey(sessionKey));
    } catch (error) {
      // Do not turn a Redis read failure into a purge: an active session can
      // look absent if authority is unavailable.
      logger.warn({ err: error, sessionKey, event: 'chunk.object_staging_sweep_meta_failed' },
        'Could not read object staging metadata; skipping this session until the next sweep.');
      continue;
    }
    if (meta) continue;
    const prefix = `${OBJECT_STAGING_PREFIX}${sessionKey}/`;
    for (const object of objects) {
      if (!object.key.startsWith(prefix)) continue;
      try {
        await adapter.deleteFile(object.key);
        removedObjects += 1;
      } catch { /* another sweeper may have removed it first */ }
    }
    await cache.delAuthoritative(objectIndexKey(sessionKey)).catch(() => undefined);
    removedSessions += 1;
  }
  return { removedSessions, removedObjects };
}

export interface ObjectFinalizationLease {
  token: string;
  release(): Promise<void>;
}

/**
 * A process-independent, Redis-backed single-finalizer lease. The 24h
 * recovery window mirrors the local finalization lock: a crashed finalizer
 * cannot strand the upload, while an active large-file merge is not stolen.
 */
export async function acquireObjectFinalizationLock(sessionKey: string): Promise<ObjectFinalizationLease | null> {
  const key = objectLockKey(sessionKey);
  const ttlSeconds = Math.ceil(LOCK_STALE_MS / 1000);
  const token = `${process.pid}:${Date.now()}:${crypto.randomUUID()}`;
  const acquired = await cache.setIfAbsentAuthoritative(
    key,
    { token, startedAt: Date.now() },
    ttlSeconds,
  );
  if (acquired) {
    return {
      token,
      release: () => cache.delAuthoritativeIfField(key, 'token', token),
    };
  }
  const existing = await cache.getAuthoritative<{ token: string; startedAt: number }>(key);
  if (existing && Date.now() - existing.startedAt <= LOCK_STALE_MS) return null;
  // Crash recovery: only an expired lease may be replaced.
  await cache.delAuthoritative(key).catch(() => undefined);
  const retry = await cache.setIfAbsentAuthoritative(key, { token, startedAt: Date.now() }, ttlSeconds);
  if (!retry) return null;
  return {
    token,
    release: () => cache.delAuthoritativeIfField(key, 'token', token),
  };
}

export function stagedObjectKeys(staging: ObjectChunkStaging): string[] {
  return Object.entries(staging.chunks)
    .filter(([field]) => /^[0-9]+$/.test(field))
    .map(([field, record]) => objectChunkKey(staging.sessionKey, Number(field), record.sha256));
}

