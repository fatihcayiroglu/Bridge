// server/lib/gracefulShutdown.ts
//
// SIGTERM/SIGINT İLE DÜZENLİ KAPANIŞ (Final21 Faz 19)
//
// ════════════════════════════════════════════════════════════════════════════
// KAPATILAN KUSUR (üretim imajında ölçüldü: tools/p19-prod-sim-p4b.sh)
// ════════════════════════════════════════════════════════════════════════════
// Kapanış yalnızca `server.close()` çağırıyordu. HTTP sunucusu AÇIK bağlantılar bitene kadar
// kapanmaz ve Socket.IO istemcileri kalıcı bağlantıdır: tek bir bağlı istemciyle bile kapanış
// 10 sn'lik zorlamaya kadar asılı kaldı ve süreç KOD 1 ile çıktı ("Graceful shutdown zaman aşımı").
// İstemci düzenli bir sunucu kopuşu yerine süreç ölünce "transport close" gördü. Kubernetes'te
// her dağıtım bir çökme gibi kaydedilir ve istemciler 10 sn ölü bir sokette kalırdı.
//
// SIRA: işler durdurulur → Socket.IO kapatılır (her soket kapatılır, bağdaştırıcı ve motor
// kapanır, ardından HTTP sunucusu yeni bağlantı almayı bırakır; Node boşta bekleyen keep-alive
// bağlantılarını da kapatır) → çıkış 0. Zaman aşımı yedeği korunur (kod 1).
//
// ════════════════════════════════════════════════════════════════════════════
// KAPATILAN KUSUR 2 (MEDIA-11 laboratuvarı, netchange:crash, 2026-11-16)
// ════════════════════════════════════════════════════════════════════════════
// (a) EŞİ KAYBOLMUŞ BAĞLANTILAR: istemcinin ağ arayüzü kaybolunca (Wi-Fi→hücresel) sunucuda
//     FIN/RST almamış WebSocket bağlantıları kalır. `io.close()` kapanış çerçevesini yollar,
//     `ws` yanıtı 30 sn bekler; HTTP sunucusu bu bağlantılar bitmeden kapanmaz. Ölçüm:
//     SIGTERM → 10,8 sn sonra "zaman aşımı — zorla çıkılıyor" (KOD 1). Artık kısa bir el
//     sıkışma süresinden (`connectionGraceMs`, 2 sn) sonra kalan bağlantılar yok edilir.
// (b) BAĞIMLILIK SIRASI: Redis kendi sinyal dinleyicisiyle kapanışla EŞ ZAMANLI koparılıyor,
//     ayrılma temizliği (ses odası, presence, WS kirası) Redis'siz kalıp bayat kayıt
//     bırakıyordu. SIRA artık: io.close → bekleyen ayrılma temizliği (`drain`) →
//     bağımlılıklar (`closeDependencies`) → çıkış 0. Zaman aşımı TEK üst sınırdır (kod 1).

//
// ════════════════════════════════════════════════════════════════════════════
// X-P9-E (2026-12-03): LEAVE ROTATION BEFORE CLOSING
// ════════════════════════════════════════════════════════════════════════════
// /health/ready kept answering 200 until the port closed, so a load balancer that had not yet seen the endpoint
// removal sent new requests to a closed port. The node is now marked draining at the signal (readiness 503 from
// then on, lib/nodeDraining.ts). An optional readiness drain (`readinessDrainMs`, default from
// BRIDGE_SHUTDOWN_READINESS_DRAIN_MS, 0..60000, default 0 = close at once as before) keeps serving that long so
// probes observe the 503 first. The forced-exit timeout starts after the drain.

import { envSafeInt } from './envNumbers';
import { markNodeDraining } from './nodeDraining';

/** Readiness drain from the environment; an invalid value fails at startup (envSafeInt). */
export function readinessDrainMsFromEnv(): number {
  return envSafeInt('BRIDGE_SHUTDOWN_READINESS_DRAIN_MS', 0, { min: 0, max: 60_000 });
}

export interface ShutdownTarget {
  /** Socket.IO `Server.close`: soketleri, bağdaştırıcıyı, motoru ve bağlı HTTP sunucusunu kapatır. */
  close(fn?: (err?: Error) => void): unknown;
}

export interface ShutdownDeps {
  io: ShutdownTarget;
  stopJobs: () => void;
  exit: (code: number) => void;
  log: {
    info: (obj: Record<string, unknown> | string, msg?: string) => void;
    warn: (obj: Record<string, unknown> | string, msg?: string) => void;
  };
  timeoutMs?: number;
  /** Bekleyen soket ayrılma temizliği (lib/shutdownDrain). Bağımlılıklar kapanmadan ÖNCE biter. */
  drain?: () => Promise<void>;
  /** Paylaşılan bağımlılıklar (Redis): YALNIZCA `drain` bittikten sonra kapatılır. */
  closeDependencies?: () => Promise<void>;
  /** Eşi kaybolmuş bağlantıları yok eder (ör. `http.Server.closeAllConnections`). */
  forceCloseConnections?: () => void;
  /** Canlı eşlere kapanış el sıkışması için tanınan süre; sonra `forceCloseConnections`. */
  connectionGraceMs?: number;
  /** X-P9-E: serve this long after the signal (readiness already 503) before closing. Default: environment. */
  readinessDrainMs?: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface ConnectionSource {
  on(event: 'connection', listener: (socket: { destroy(): void; once(event: 'close', fn: () => void): unknown }) => void): unknown;
}

/**
 * Track EVERY accepted TCP connection of an HTTP server, including the ones later
 * upgraded to WebSocket. `http.Server.closeAllConnections()` does not reach upgraded
 * sockets (measured: shutdown still fell to the 10 s forced exit), so a vanished peer
 * can only be released at the TCP level.
 */
export function trackServerConnections(server: ConnectionSource): { destroyAll: () => void; size: () => number } {
  const open = new Set<{ destroy(): void }>();
  server.on('connection', (socket) => {
    open.add(socket);
    socket.once('close', () => { open.delete(socket); });
  });
  return {
    destroyAll: () => { for (const socket of open) socket.destroy(); },
    size: () => open.size,
  };
}

export function createGracefulShutdown(deps: ShutdownDeps): (signal: string) => void {
  let started = false;
  const readinessDrainMs = deps.readinessDrainMs ?? readinessDrainMsFromEnv();
  return (signal: string) => {
    // İkinci sinyal (ör. SIGTERM ardından SIGINT) kapanışı yeniden başlatmaz.
    if (started) return;
    started = true;
    markNodeDraining();
    deps.log.info({ signal }, 'Shutdown sinyali alındı, kapatılıyor...');
    deps.stopJobs();
    if (readinessDrainMs > 0) {
      deps.log.info({ event: 'shutdown.readiness_drain', readinessDrainMs },
        'Node marked not ready; serving until the load balancer stops routing to it.');
      setTimeout(() => closeAll(deps), readinessDrainMs).unref?.();
    } else {
      closeAll(deps);
    }
  };
}

/** Close sockets and the HTTP server, drain, close dependencies, exit; the forced-exit timer starts here. */
function closeAll(deps: ShutdownDeps): void {
  let finished = false;
  let grace: ReturnType<typeof setTimeout> | null = null;
  const finish = (code: number): void => {
    if (finished) return;                // zorlama ile düzenli yol asla iki kez çıkmaz
    finished = true;
    clearTimeout(timer);
    if (grace) clearTimeout(grace);
    deps.exit(code);
  };
  const timer = setTimeout(() => {
    deps.log.warn('Graceful shutdown zaman aşımı — zorla çıkılıyor');
    finish(1);
  }, deps.timeoutMs ?? 10_000);
  timer.unref?.();

  if (deps.forceCloseConnections) {
    const force = deps.forceCloseConnections;
    grace = setTimeout(() => {
      if (finished) return;
      deps.log.warn({ event: 'shutdown.force_close_connections' },
        'Kapanış el sıkışmasını tamamlamayan bağlantılar kapatılıyor (eşi kaybolmuş olabilir).');
      try { force(); } catch (err) {
        deps.log.warn({ err: message(err) }, 'Bağlantılar zorla kapatılamadı.');
      }
    }, deps.connectionGraceMs ?? 2_000);
    grace.unref?.();
  }

  deps.io.close((err?: Error) => {
    if (grace) clearTimeout(grace);
    if (err) deps.log.warn({ err: err.message }, 'HTTP sunucusu zaten kapalıydı.');
    void (async () => {
      if (deps.drain) {
        try { await deps.drain(); } catch (drainErr) {
          deps.log.warn({ err: message(drainErr) }, 'Ayrılma temizliği tamamlanamadı.');
        }
      }
      if (deps.closeDependencies) {
        try { await deps.closeDependencies(); } catch (depErr) {
          deps.log.warn({ err: message(depErr) }, 'Bağımlılıklar kapatılamadı.');
        }
      }
      deps.log.info('Soketler ve HTTP sunucusu kapatıldı. Çıkılıyor.');
      finish(0);
    })();
  });
}
