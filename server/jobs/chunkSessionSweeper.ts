// server/jobs/chunkSessionSweeper.ts — Terk edilmiş parçalı yükleme oturumlarını
// (`_chunks/<sha256>`) diskten siler.
//
// `jobs/cleanupUploads.ts` BİLEREK yalnızca yükleme kökünü temizler; `_chunks/`
// onun kapsamı dışındadır (`isReapable`). Bu iş olmadan son parçası hiç
// gönderilmeyen her oturum disk dolana kadar kalıyordu.
//
// Eşik, kota modülünün oturum TTL'idir (CHUNK_UPLOAD_SESSION_TTL_MIN): kota bir
// oturumu unuttuğu anda disk tarafı da aynı eşikle geri alınır. Etkin bir
// finalizasyon kilidi taşıyan ya da yakın zamanda dokunulmuş oturumlara
// dokunulmaz; paylaşılan birimde birden çok düğümün eşzamanlı çalışması
// güvenlidir (silme idempotenttir).

import logger from '../lib/logger';
import { uploadDir } from '../lib/runtimePaths';
import { sweepStaleChunkSessions } from '../lib/chunkUploadSafety';
import { chunkQuotaConfig } from '../lib/chunkUploadQuota';
import {
  isObjectChunkStagingEnabled,
  sweepObjectChunkStaging,
} from '../lib/chunkStagingObjects';

const SWEEP_INTERVAL_MS = 10 * 60_000;
const FIRST_SWEEP_DELAY_MS = 60_000;

export function runChunkSessionSweep(nowMs = Date.now()): { removed: number; kept: number } {
  const result = sweepStaleChunkSessions(uploadDir('_chunks'), nowMs, chunkQuotaConfig().sessionTtlMs);
  if (result.removed > 0) {
    logger.info({ event: 'upload.chunk_sessions_swept', ...result }, '[chunk-sweep] Abandoned chunk sessions removed.');
  }
  return result;
}

/**
 * One sweep pass covering both storage authorities. The local result keeps
 * the original synchronous contract/tests; object staging is additive and
 * disabled unless the opt-in object backend is fully configured.
 */
export async function runChunkSessionSweeperWithObjectStaging(
  nowMs = Date.now(),
): Promise<{ removed: number; kept: number; objectRemovedSessions: number; objectRemovedObjects: number }> {
  const result = runChunkSessionSweep(nowMs);
  const objectResult = await sweepObjectChunkStagingSafely();
  return {
    ...result,
    objectRemovedSessions: objectResult.objectRemovedSessions,
    objectRemovedObjects: objectResult.objectRemovedObjects,
  };
}

async function sweepObjectChunkStagingSafely(): Promise<{ objectRemovedSessions: number; objectRemovedObjects: number }> {
  if (!isObjectChunkStagingEnabled()) return { objectRemovedSessions: 0, objectRemovedObjects: 0 };
  try {
    const objectResult = await sweepObjectChunkStaging();
    if (objectResult.removedSessions > 0) {
      logger.info({ event: 'upload.object_chunk_staging_swept', ...objectResult },
        '[chunk-sweep] Expired object chunk staging removed.');
    }
    return {
      objectRemovedSessions: objectResult.removedSessions,
      objectRemovedObjects: objectResult.removedObjects,
    };
  } catch (error) {
    // A transient object-store or Redis failure must not prevent the local
    // sweep or the next interval from retrying.
    logger.warn({ err: error, event: 'upload.object_chunk_staging_sweep_failed' },
      '[chunk-sweep] Object chunk staging sweep failed; will retry.');
    return { objectRemovedSessions: 0, objectRemovedObjects: 0 };
  }
}

let _sweepTimer: ReturnType<typeof setInterval> | null = null;
let _firstSweepTimer: ReturnType<typeof setTimeout> | null = null;

function sweepSafely(): void {
  try {
    runChunkSessionSweep();
    if (isObjectChunkStagingEnabled()) {
      void sweepObjectChunkStagingSafely();
    }
  } catch (err) {
    logger.error({ err, event: 'upload.chunk_sweep_failed' }, '[chunk-sweep] Sweep failed.');
  }
}

export function startChunkSessionSweeper(): void {
  if (_sweepTimer !== null || _firstSweepTimer !== null) return;
  _firstSweepTimer = setTimeout(() => {
    _firstSweepTimer = null;
    sweepSafely();
  }, FIRST_SWEEP_DELAY_MS);
  _firstSweepTimer.unref?.();
  _sweepTimer = setInterval(sweepSafely, SWEEP_INTERVAL_MS);
  _sweepTimer.unref?.();
}

export function stopChunkSessionSweeper(): void {
  if (_firstSweepTimer !== null) {
    clearTimeout(_firstSweepTimer);
    _firstSweepTimer = null;
  }
  if (_sweepTimer !== null) {
    clearInterval(_sweepTimer);
    _sweepTimer = null;
  }
}
