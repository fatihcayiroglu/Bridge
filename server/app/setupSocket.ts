// server/app/setupSocket.ts
// Socket.IO sunucusunu kurar. Handler/SFU/Redis hazırlığı dinleme başlamadan
// önce setupSocketInfra tarafından tamamlanır.

import { IncomingMessage, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { isNodeDraining } from '../lib/nodeDraining';

/**
 * P9 (2026-12-09): a draining node refuses NEW Engine.IO sessions (HTTP 403, "Forbidden"), so a
 * client that reaches it during the readiness drain reconnects through the load balancer to a
 * ready node instead of joining a node that is about to close it. Engine.IO calls this only for
 * handshakes (requests without a session id); sessions that already exist keep polling and
 * upgrading until the shutdown closes them.
 */
export function refuseHandshakesWhileDraining(
  _req: IncomingMessage,
  callback: (err: string | null | undefined, success: boolean) => void,
): void {
  if (isNodeDraining()) callback('node draining', false);
  else callback(null, true);
}

export function createSocketServer(
  httpServer: HttpServer,
  allowedOrigins: string[],
): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors:              { origin: allowedOrigins, methods: ['GET', 'POST'] },
    transports:        ['websocket', 'polling'],
    maxHttpBufferSize: 1e6,
    allowRequest:      refuseHandshakesWhileDraining,
  });

  return io;
}

export async function setupSocketInfra(io: SocketIOServer): Promise<void> {
  const [{ setupSocket }, { initMediasoup }, { applyAdapter }, { default: logger }] = await Promise.all([
    import('../socket/index.js'),
    import('../socket/handlers/mediasoup/index.js'),
    import('../lib/redisAdapter.js'),
    import('../lib/logger.js'),
  ]);
  const adapterReady = await applyAdapter(io);
  if (process.env.REDIS_URL && !adapterReady) {
    throw new Error('Redis Socket.IO adapter is required when REDIS_URL is configured');
  }
  const sfuReady = await initMediasoup();
  if (sfuReady) logger.info({ event: 'mediasoup.start' }, '[Server] Mediasoup SFU aktif');
  else logger.info({ event: 'mediasoup.skip' }, '[Server] Mediasoup kapalı, P2P fallback aktif');
  setupSocket(io);
}
