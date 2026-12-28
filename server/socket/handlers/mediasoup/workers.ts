// server/socket/handlers/mediasoup/workers.ts
// Worker havuzu — başlatma, round-robin seçim, crash recovery, dinamik ölçekleme
//
// Sprint 89: _restartWorker race condition düzeltmesi
//   Problem: Worker crash sonrası yeni worker oluşturulana kadar geçen sürede
//            (ortalama ~100ms) getNextWorkerWithIndex() veya rooms.ts eski
//            dead worker referansına erişebiliyordu. sfuWorkers[index] = newWorker
//            ataması oluşturma tamamlanmadan görünürdü (Promise suspend nedeniyle
//            JS event loop'a yeniden girildiğinde slot hâlâ undefined/old).
//   Çözüm:  _restartingSlots Set — restart süresince o index "kilitli" sayılır.
//            getNextWorkerWithIndex() kilitli slot'u atlayarak sağlıklı worker seçer.
//            Yeni worker hazır olunca lock kaldırılır, sfuWorkers[index] atomik
//            olarak güncellenir.

import logger from '../../../lib/logger';
import { config } from './config';
import type { MediasoupModule, MediasoupWorker, WorkerOptions } from './types';
import { envSafeInt } from '../../../lib/envNumbers';

let mediasoup: MediasoupModule | null = null;

try {
  // mediasoup is a declared optional dependency: small/self-hosted installs may
  // continue with P2P if the native optional package cannot be installed.
  mediasoup = require('mediasoup') as MediasoupModule;
} catch {
  // Say what is missing AND how to fix it: an operator reading only
  // "P2P modda" cannot tell whether that is a decision or a defect.
  logger.warn('[SFU] mediasoup paketi yüklü değil — ses kanalları P2P modda çalışır. '
    + 'SFU (çok katılımcılı ses/video) için: npm install mediasoup');
  logger.warn('[SFU] Etkinleştirmek için server optional dependencies kurulmalı (npm ci --include=optional).');
}

export const sfuWorkers: MediasoupWorker[] = [];
let workerIndex = 0;

// ── Worker load tracking ───────────────────────────────────────────────────
const _workerRouterCount = new Map<number, number>();
// Do not publish a partially constructed pool or start a second native pool.
let _initializing = false;

// Sprint 89: Restart sırasında o index "kilitli" — yeni iş yönlendirilmez.
const _restartingSlots = new Set<number>();
// A slot is quarantined from the instant the worker dies (including the
// initial retry delay). Never route a new room to the dead worker.
const _restartTimers = new Map<number, ReturnType<typeof setTimeout>>();
const RESTART_DELAY_MS = 2000;
const MAX_RESTART_DELAY_MS = 30_000;


export function incrementWorkerLoad(idx: number): void {
  _workerRouterCount.set(idx, (_workerRouterCount.get(idx) ?? 0) + 1);
}

export function decrementWorkerLoad(idx: number): void {
  const cur = _workerRouterCount.get(idx) ?? 0;
  _workerRouterCount.set(idx, Math.max(0, cur - 1));
}

export function getWorkerLoad(idx: number): number {
  return _workerRouterCount.get(idx) ?? 0;
}

export function getMediasoup(): MediasoupModule | null {
  return mediasoup;
}

/** Check both worker identity and quarantine before an async router is published. */
export function isWorkerAvailableForRoom(worker: MediasoupWorker, index: number): boolean {
  return !_initializing && Number.isSafeInteger(index) && index >= 0
    && sfuWorkers[index] === worker && !_restartingSlots.has(index)
    && (worker as MediasoupWorker & { closed?: boolean }).closed !== true;
}

// ── Worker oluştur ────────────────────────────────────────────────────────
async function _createWorker(index: number, isDev = false): Promise<MediasoupWorker> {
  if (!mediasoup) throw new Error('[SFU] mediasoup yüklü değil');
  const workerOpts: WorkerOptions = {
    logLevel:   isDev ? 'warn' : 'error',
    logTags:    ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    rtcMinPort: config.rtcMinPort,
    rtcMaxPort: config.rtcMaxPort,
  };
  const worker: MediasoupWorker = await mediasoup.createWorker(workerOpts);
  _workerRouterCount.set(index, 0);
  worker.on('died', (error) => {
    // Scale-down can splice the pool and shift indexes after this listener was
    // registered. Resolve the *current* index by worker identity, and ignore
    // stale death notifications from a worker already replaced or removed.
    const slot = sfuWorkers.indexOf(worker);
    if (slot < 0 || _restartingSlots.has(slot)) return;
    _restartingSlots.add(slot); // quarantine immediately, not after 2 seconds
    logger.error({ err: error, index: slot, event: 'sfu.worker.died' },
      `[SFU] Worker ${slot} öldü; yeni odalar için devre dışı, yeniden başlatılacak`);
    _scheduleWorkerRestart(slot, worker, 0, RESTART_DELAY_MS);
  });
  return worker;
}

export async function initMediasoup(moduleOverride?: MediasoupModule, _configOverride?: { codecs?: unknown[] }, workerCountOverride?: number): Promise<boolean> {
  // Double initialization leaks native subprocesses, and overlapping initial
  // creates used to expose a half-built pool to room allocation.
  if (_initializing || sfuWorkers.length > 0) {
    logger.warn('[SFU] Worker pool already initialized or initialization in progress.');
    return false;
  }
  if (moduleOverride) mediasoup = moduleOverride;
  if (!mediasoup) return false;
  _initializing = true;
  const created: MediasoupWorker[] = [];
  try {
    // Validate scaling before allocating any native worker.
    const scaling = getScalingConfig();
    const isDev = process.env.NODE_ENV === 'development';
    const workerCount = workerCountOverride ?? config.numWorkers;
    if (!Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > scaling.maxWorkers) {
      throw new Error('SFU worker count must be a positive integer <= SFU_MAX_WORKERS');
    }
    for (let i = 0; i < workerCount; i++) {
      const worker = await _createWorker(i, isDev);
      created.push(worker);
      sfuWorkers.push(worker);
    }
    logger.info(`[SFU] Mediasoup başlatıldı — ${workerCount} worker, portlar: ${config.rtcMinPort}-${config.rtcMaxPort}`);
    _startScalingMonitor(scaling);
    return true;
  } catch (e: unknown) {
    // Roll back every successful native worker, not only array bookkeeping.
    // A failed initialization must never leave an invisible mediasoup process.
    for (const worker of created.reverse()) {
      try { worker.close(); } catch (closeErr) {
        logger.error('[SFU] Partial pool cleanup failed:', (closeErr as Error).message);
      }
    }
    sfuWorkers.length = 0;
    _workerRouterCount.clear();
    logger.error('[SFU] Mediasoup başlatılamadı:', (e as Error).message);
    return false;
  } finally {
    _initializing = false;
  }
}

function _scheduleWorkerRestart(index: number, deadWorker: MediasoupWorker, attempt: number, delayMs: number): void {
  const previous = _restartTimers.get(index);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    _restartTimers.delete(index);
    void _restartWorker(index, deadWorker, attempt);
  }, delayMs);
  timer.unref?.();
  _restartTimers.set(index, timer);
}

async function _restartWorker(index: number, deadWorker: MediasoupWorker, attempt: number): Promise<void> {
  if (!mediasoup || !_restartingSlots.has(index) || sfuWorkers[index] !== deadWorker) return;
  logger.info(`[SFU] Worker ${index} yeniden başlatılıyor — slot kilitli.`);

  try {
    const replacement = await _createWorker(index);
    // A concurrent pool reset or replacement must never resurrect a stale
    // worker or overwrite a newer slot occupant.
    if (!_restartingSlots.has(index) || sfuWorkers[index] !== deadWorker) {
      replacement.close();
      return;
    }
    sfuWorkers[index] = replacement;
    _restartingSlots.delete(index); // release only after healthy publication
    logger.info(`[SFU] Worker ${index} yeniden başlatıldı; slot açıldı.`);
  } catch (e: unknown) {
    logger.error('[SFU] Worker yeniden başlatılamadı:', (e as Error).message);
    // Failure is not recovery. Leave the dead slot quarantined and retry with
    // bounded exponential backoff rather than selecting a crashed worker.
    if (_restartingSlots.has(index) && sfuWorkers[index] === deadWorker) {
      const delay = Math.min(MAX_RESTART_DELAY_MS, RESTART_DELAY_MS * (2 ** Math.min(attempt + 1, 10)));
      _scheduleWorkerRestart(index, deadWorker, attempt + 1, delay);
    }
  }
}

// ── Round-robin (en az yüklü, sağlıklı worker'a yönlendir) ───────────────
export function getNextWorker(): MediasoupWorker {
  const { worker } = getNextWorkerWithIndex();
  return worker;
}

export function getNextWorkerWithIndex(): { worker: MediasoupWorker; index: number } {
  if (_initializing) {
    throw new Error('[mediasoup] SFU başlatılıyor — worker havuzu henüz hazır değil.');
  }
  if (sfuWorkers.length === 0) {
    throw new Error('[mediasoup] SFU henüz hazır değil — initMediasoup() tamamlanmadı.');
  }

  // Sprint 89: Restart süresindeki (kilitli) slot'ları atla.
  // Eşit yüklü worker'lar arasında round-robin yaparak yükü adil dağıt.
  let selectedIdx = -1;
  let selectedLoad = Infinity;
  for (let offset = 0; offset < sfuWorkers.length; offset++) {
    const idx = (workerIndex + offset) % sfuWorkers.length;
    if (!sfuWorkers[idx] || !isWorkerAvailableForRoom(sfuWorkers[idx], idx)) continue;
    const load = getWorkerLoad(idx);
    if (load < selectedLoad) { selectedLoad = load; selectedIdx = idx; }
  }

  if (selectedIdx === -1) {
    throw new Error('[mediasoup] Tüm worker\'lar yeniden başlatılıyor, geçici olarak kullanılamıyor.');
  }

  workerIndex = (selectedIdx + 1) % sfuWorkers.length;
  const worker = sfuWorkers[selectedIdx];
  if (!worker) {
    throw new Error('[mediasoup] Secilen worker artik mevcut degil.');
  }
  return { worker, index: selectedIdx };
}

export const isSFUReady = (): boolean =>
  !_initializing && sfuWorkers.some((worker, index) => Boolean(worker) && isWorkerAvailableForRoom(worker, index));

/**
 * How many media workers there are and how many take rooms now. The readiness probe (`REQUIRE_SFU`), `/health/mediasoup`
 * and the status page ask this. It was asked for but never exported, so the probe always read "none": a node that
 * required the SFU was never ready, and the media check always said "not configured".
 */
export async function getWorkerStats(): Promise<{ workers: number; healthy: number }> {
  let workers = 0;
  let healthy = 0;
  sfuWorkers.forEach((worker, index) => {
    if (!worker) return;
    workers += 1;
    if (!_initializing && isWorkerAvailableForRoom(worker, index)) healthy += 1;
  });
  return { workers, healthy };
}

// ── Dinamik ölçekleme ─────────────────────────────────────────────────────
function getScalingConfig() {
  const scaleUpThreshold = envSafeInt('SFU_SCALE_UP_ROUTERS', 20, { min: 1, max: 100_000 });
  const scaleDownThreshold = envSafeInt('SFU_SCALE_DOWN_ROUTERS', 5, { min: 0, max: 100_000 });
  const minWorkers = envSafeInt('SFU_MIN_WORKERS', 1, { min: 1, max: 64 });
  const maxWorkers = envSafeInt('SFU_MAX_WORKERS', 8, { min: 1, max: 64 });
  const scaleCheckMs = envSafeInt('SFU_SCALE_CHECK_MS', 30_000, { min: 1_000, max: 24 * 60 * 60_000 });
  if (minWorkers > maxWorkers) throw new Error('SFU_MIN_WORKERS must be <= SFU_MAX_WORKERS');
  if (scaleDownThreshold >= scaleUpThreshold) {
    throw new Error('SFU_SCALE_DOWN_ROUTERS must be < SFU_SCALE_UP_ROUTERS');
  }
  return { scaleUpThreshold, scaleDownThreshold, minWorkers, maxWorkers, scaleCheckMs };
}

let _scalingTimer: ReturnType<typeof setInterval> | null = null;
let _scalingCheckInFlight = false;

function _startScalingMonitor(scaling: ReturnType<typeof getScalingConfig>): void {
  if (_scalingTimer) return;
  _scalingTimer = setInterval(_checkScaling, scaling.scaleCheckMs);
  _scalingTimer.unref?.();
  logger.info(`[SFU] Dinamik ölçekleme aktif — kontrol aralığı: ${scaling.scaleCheckMs / 1000}s, min: ${scaling.minWorkers}, max: ${scaling.maxWorkers} worker`);
}

async function _checkScaling(): Promise<void> {
  // setInterval does not await async callbacks. A slow createWorker() used to
  // let later ticks enter with the same stale worker count and start parallel
  // scale-ups, potentially overshooting SFU_MAX_WORKERS.
  if (_scalingCheckInFlight) return;
  _scalingCheckInFlight = true;
  try {
    await _checkScalingOnce();
  } finally {
    _scalingCheckInFlight = false;
  }
}

async function _checkScalingOnce(): Promise<void> {
  if (!mediasoup || sfuWorkers.length === 0 || _restartingSlots.size > 0) return;
  // Do not reindex a pool while an old worker's replacement is pending.

  const currentCount = sfuWorkers.length;
  const totalRouters = [..._workerRouterCount.values()].reduce((a, b) => a + b, 0);
  const avgLoad      = totalRouters / currentCount;
  const scaling = getScalingConfig();

  if (avgLoad >= scaling.scaleUpThreshold && currentCount < scaling.maxWorkers) {
    const newIndex = sfuWorkers.length;
    try {
      const worker = await _createWorker(newIndex);
      sfuWorkers.push(worker);
      logger.info(`[SFU] Scale UP — yeni worker eklendi (toplam: ${sfuWorkers.length}, ortalama yük: ${avgLoad.toFixed(1)} router/worker)`);
    } catch (err) {
      logger.error('[SFU] Scale UP hatası:', (err as Error).message);
    }
    return;
  }

  if (avgLoad <= scaling.scaleDownThreshold && currentCount > scaling.minWorkers) {
    // Rooms keep the original array slot as _workerIndex for load accounting.
    // Removing an interior idle worker shifts all later indices and corrupts
    // load accounting when those active rooms finally close. Trim only the tail.
    const tailIdx = sfuWorkers.length - 1;
    if (tailIdx >= 0 && !_restartingSlots.has(tailIdx) && getWorkerLoad(tailIdx) === 0) {
      try {
        const worker = sfuWorkers[tailIdx];
        if (!worker) return;
        // Detach before close so a late synchronous death event is ignored.
        sfuWorkers.pop();
        _workerRouterCount.delete(tailIdx);
        workerIndex %= sfuWorkers.length;
        worker.close();
        logger.info(`[SFU] Scale DOWN — sondaki boş worker kapatıldı (toplam: ${sfuWorkers.length})`);
      } catch (err) {
        logger.error('[SFU] Scale DOWN hatası:', (err as Error).message);
      }
    }
  }
}

export function stopScalingMonitor(): void {
  if (_scalingTimer) {
    clearInterval(_scalingTimer);
    _scalingTimer = null;
    logger.info('[SFU] Dinamik ölçekleme durduruldu.');
  }
}

/** @internal Test only */
export function _resetWorkersForTest(): void {
  if (process.env.NODE_ENV !== 'test') return;
  sfuWorkers.length = 0;
  workerIndex = 0;
  _initializing = false;
  _workerRouterCount.clear();
  _restartingSlots.clear();
  for (const timer of _restartTimers.values()) clearTimeout(timer);
  _restartTimers.clear();
  _scalingCheckInFlight = false;
  if (_scalingTimer) { clearInterval(_scalingTimer); _scalingTimer = null; }
}

/** @internal Test only */
export function _setMediasoupForTest(mod: MediasoupModule): void {
  if (process.env.NODE_ENV !== 'test') return;
  mediasoup = mod;
}

/** @internal Test only — restart slot durumunu sorgula */
export function _isSlotRestarting(idx: number): boolean {
  if (process.env.NODE_ENV !== 'test') return false;
  return _restartingSlots.has(idx);
}
