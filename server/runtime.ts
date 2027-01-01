// server/runtime.ts
// Sprint 38: require() karışımı → ES import (Sprint 33+ TypeScript altyapısıyla uyumlu)
// Önceki: 8 adet eslint-disable-next-line @typescript-eslint/no-var-requires
// Sonraki: sıfır disable comment, tam tip güvenliği

import './lib/env';
import './lib/telemetry'; // OTel + Sentry — auto-instrumentation için en erken init

import http from 'http';
import type { Server as SocketServer } from 'socket.io';

// ── DB & Seed ────────────────────────────────────────────────────────────────
import db from './db/loader';
import seed from './db/seed';
import { seedMarketplace } from './db/seed-marketplace'; // canonical marketplace seed owner

// ── Socket ───────────────────────────────────────────────────────────────────
import { socketUsers, voiceRooms } from './socket';

// ── Logger ───────────────────────────────────────────────────────────────────
import logger from './lib/logger';
import { reportLimits } from './lib/limitsReport';
import { reportPortableTrust } from './lib/portableTrustReport';
import { getPrivateStorageAdapter, getStorageAdapter } from './lib/storageAdapter';

// ── Jobs ─────────────────────────────────────────────────────────────────────
import { startCleanupJob, stopCleanupJob }        from './jobs/cleanupUploads';
import { startChunkSessionSweeper, stopChunkSessionSweeper } from './jobs/chunkSessionSweeper';
import { startNodeLiveness, stopNodeLiveness } from './lib/nodeLiveness';
import { retireNodeLease, startRegistryMaintenance, stopRegistryMaintenance } from './lib/sfuRegistry';
import { startScheduledJob, stopScheduledJob }      from './jobs/scheduledMessages';
import { startAutomationJob, stopAutomationJob }    from './lib/automation/runtime';
import { startStatusExpiryJob, stopStatusExpiryJob } from './jobs/statusExpiry';
import { startAutoModerationJob, stopAutoModerationJob } from './jobs/autoModeration';
import { startFederationHeartbeat, stopFederationHeartbeat } from './jobs/federationHeartbeat';
import { startIrcLinks, stopIrcLinks } from './jobs/ircLinks';
import { startMatrixLinks, stopMatrixLinks } from './jobs/matrixLinks';
import { startWebTransportRelay, stopWebTransportRelay } from './lib/webTransportRelay';
import { startFederationDeliveryWorker, stopFederationDeliveryWorker } from './routes/federation/delivery';
import { startEventReminderJob, stopEventReminderJob } from './jobs/eventReminders';
import { startSavedMessageReminderJob, stopSavedMessageReminderJob } from './jobs/savedMessageReminders';
import { startChannelExpiryJob, stopChannelExpiryJob } from './jobs/channelExpiry';
import { startAuditLogRetentionJob, stopAuditLogRetentionJob } from './jobs/auditLogRetention';
import { startReportEvidenceRetentionJob, stopReportEvidenceRetentionJob } from './jobs/reportEvidenceRetention';
import { startOutgoingWebhookDeliveryJob, stopOutgoingWebhookDeliveryJob } from './routes/outgoingWebhooks';
// Sprint 120: A4 — pgvector geçmiş mesaj batch embed job kayıt altına alındı
import { scheduleEmbedHistoryJob, cancelEmbedHistoryJob, scheduleEmbedSweep, cancelEmbedSweep } from './jobs/embedHistory';

// ── App ──────────────────────────────────────────────────────────────────────
import { authMiddleware, startAuthCleanup, stopAuthCleanup }     from './middleware/auth';
import { startE2eeRetention, stopE2eeRetention } from './lib/e2eeDelivery';
import { createApp }                            from './app/createApp';
import { pluginRouterOf, setupRoutes }          from './app/setupRoutes';
import { createSocketServer, setupSocketInfra } from './app/setupSocket';
import { hooks as pluginHooks, loadPlugins, registerPluginListRoute, stopWasmPlugins } from './plugins/loader';
import { startInstalledPlugins, stopInstalledPlugins } from './plugins/installedPlugins';
import { envSafeInt } from './lib/envNumbers';
import { createGracefulShutdown, trackServerConnections } from './lib/gracefulShutdown';
import { drainShutdownWork, trackShutdownWork } from './lib/shutdownDrain';
import { disconnect as disconnectRedis, releaseRedisSignalHooks } from './lib/redisAdapter';

// ── Güvenlik: JWT_SECRET erken kontrol ──────────────────────────────────────
// Detaylı doğrulama lib/env.ts içinde yapılır; bu blok açık bir hata mesajı için.
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    logger.error('[FATAL] JWT_SECRET is not set. Refusing to start in production without a secret.');
    process.exit(1);
  }
  logger.warn(
    { event: 'config.jwt_secret.missing' },
    'JWT_SECRET is not configured; development fallback will be used.',
  );
}

// ── Express App ──────────────────────────────────────────────────────────────
const { app, allowedOrigins } = createApp();
setupRoutes(app);

const server = http.createServer(app);
// A proxy keeps its connections for the next request (nginx: 60 s). Node's own 5 s would close one just as a request
// goes out on it, and that request fails: the proxy has to be the one that hangs up.
server.keepAliveTimeout = 75_000;
// Every TCP connection, including upgraded WebSockets: lets shutdown release vanished peers.
const serverConnections = trackServerConnections(server);
const io: SocketServer = createSocketServer(server, allowedOrigins);
app.set('io', io);
const pluginRouter = pluginRouterOf(app);
registerPluginListRoute(pluginRouter, authMiddleware);

const PORT = envSafeInt('PORT', 3000, { min: 1, max: 65_535 });
const HOST = process.env.HOST ?? '0.0.0.0';

// ── Bootstrap ────────────────────────────────────────────────────────────────
async function bootstrap(): Promise<void> {
  // Validate storage configuration before DB/job/listener startup. A remote
  // private/public bucket typo must fail at boot, not after the first upload.
  // Construction performs credential/bucket isolation checks without network IO.
  getStorageAdapter();
  getPrivateStorageAdapter();
  const pgDb = db as { _initSchema?: () => Promise<void> };
  if (typeof pgDb._initSchema === 'function') {
    await pgDb._initSchema();
  }
  await setupSocketInfra(io);
  await seed();
  await seedMarketplace(); // idempotent marketplace catalog seed
  await loadPlugins(pluginRouter, db, io, authMiddleware);
  await startInstalledPlugins(pluginHooks);

  startCleanupJob();
  startChunkSessionSweeper();
  startNodeLiveness();
  startRegistryMaintenance();
  startAuthCleanup();
  startE2eeRetention();
  startScheduledJob(io);
  startAutomationJob(io);
  startStatusExpiryJob(io); // D10-22-16: status words go when their time is up
  startAutoModerationJob(io);
  startEventReminderJob();
  startSavedMessageReminderJob();
  // P7 D2: claims expired channels and cleans their graph (no-op until expiry is configurable).
  startChannelExpiryJob(io);
  startAuditLogRetentionJob();
  startReportEvidenceRetentionJob();   // P7 B5: report evidence retention
  startFederationHeartbeat();
  // P5 SH-01b: after initSchema — the queue table is created by the migration chain.
  startFederationDeliveryWorker();
  startOutgoingWebhookDeliveryJob();
  // D10-05-46: only with the operator's BRIDGE_IRC_LINKS.
  startIrcLinks(io);
  // D10-05-45: only with the operator's BRIDGE_MATRIX_LINKS.
  startMatrixLinks(io);
  // D10-05-02: only with the operator's BRIDGE_WEBTRANSPORT_RELAY_PORT and the door beside this server.
  startWebTransportRelay(io, allowedOrigins);
  // Sprint 120: A4 — pgvector geçmiş mesaj embed job'u (her gün 03:00 UTC)
  scheduleEmbedHistoryJob(db._pool);
  // P6: the live caller of the embedding writer (bounded, cluster-claimed).
  scheduleEmbedSweep(db._pool);

  server.listen(PORT, HOST, () => {
    logger.info({ event: 'server.start', port: PORT, host: HOST }, `Bridge listening on ${HOST}:${PORT}`);
    // Katmanli sinirlar TEK BIR YERDE gorunur olsun (operator kesfedilebilirligi).
    reportLimits();
    // P7 C4: which source keys this installation trusts (public data only).
    reportPortableTrust();

    // CALISMA-ZAMANI VERITABANI AYRICALIGI: bu kurulumda rol SUPERUSER olarak
    // olculdu. Uygulamanin ihtiyaci yalnizca CRUD'dur; fazlasi ele gecirilmis
    // bir surece tum kumeyi ve `COPY TO PROGRAM` ile kabuk erisimi verir.
    // En az ayricalik modeli kanitlandi: scripts/db-least-privilege-proof.cjs
    void (async () => {
      try {
        const { pool } = await import('./db/postgres/pool');
        const { checkDbPrivileges } = await import('./lib/dbPrivilegeCheck');
        await checkDbPrivileges((sql: string) => pool.query(sql));
      } catch { /* teshis araci onyuklemeyi bozmaz */ }
    })();
  });
}

bootstrap().catch((err: Error) => {
  logger.fatal({ event: 'server.boot_error', err }, 'Bootstrap failed');
  process.exit(1);
});

// ── Graceful shutdown ────────────────────────────────────────────────────────
// SIGTERM: Kubernetes pod sonlandırma, `docker stop`
// SIGINT:  Ctrl-C (geliştirme ortamı)
// Socket.IO kapatılmadan HTTP sunucusu kapanamıyordu: bağlı tek bir istemci bile kapanışı
// zorlamaya (kod 1) düşürüyordu (Final21 Faz 19; lib/gracefulShutdown.ts).
// MEDIA-11 netchange:crash: Redis artık KENDİ sinyal dinleyicisiyle kapanışla yarışmaz;
// sıra burada: io.close → ayrılma temizliği → Redis → çıkış. Eşi kaybolmuş bağlantılar
// 2 sn'lik el sıkışma süresinden sonra yok edilir.
releaseRedisSignalHooks();
const gracefulShutdown = createGracefulShutdown({
  io,
  drain: drainShutdownWork,
  // Oda bırakmaları `drain` ile bitti; şimdi düğüm canlılık kirası (aynı
  // INSTANCE_ID ile yeniden başlayan halef ~30 sn kilitlenmesin), sonra Redis.
  closeDependencies: async () => {
    await retireNodeLease().catch((err: Error) => {
      logger.warn({ err: err.message, event: 'sfu_registry.node_lease_retire_failed' },
        '[SFU Registry] Node lease could not be retired; a restarted successor waits for lease expiry.');
    });
    await disconnectRedis();
  },
  forceCloseConnections: serverConnections.destroyAll,
  stopJobs: () => {
    void trackShutdownWork(stopWasmPlugins(pluginRouter));
    void trackShutdownWork(stopInstalledPlugins());
    stopAuthCleanup();
    stopE2eeRetention();
    stopEventReminderJob();
    stopSavedMessageReminderJob();
    stopChannelExpiryJob();
    stopAuditLogRetentionJob();
    stopReportEvidenceRetentionJob();
    stopFederationHeartbeat();   // Sprint 97: zaten vardı
    stopFederationDeliveryWorker();   // P5 SH-01b
    stopOutgoingWebhookDeliveryJob();
    stopIrcLinks();
    stopMatrixLinks();
    stopWebTransportRelay();
    stopAutoModerationJob();     // Sprint 98
    stopScheduledJob();          // Sprint 98
    stopAutomationJob();
    stopStatusExpiryJob();
    stopCleanupJob();            // Sprint 98
    stopChunkSessionSweeper();
    stopNodeLiveness();
    stopRegistryMaintenance();
    cancelEmbedHistoryJob();     // Sprint 120: A4
    cancelEmbedSweep();          // P6
  },
  exit: (code) => process.exit(code),
  log: logger,
});

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

export { socketUsers, voiceRooms, authMiddleware };
