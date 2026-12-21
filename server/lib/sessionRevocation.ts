import logger from './logger';

type RevocableSocket = {
  emit(event: string, payload: unknown): unknown;
  disconnect(close?: boolean): unknown;
};

type SocketIoLike = {
  in(room: string): {
    fetchSockets(): Promise<RevocableSocket[]>;
    emit(event: string, payload: unknown): unknown;
    disconnectSockets(close?: boolean): unknown;
  };
};

/** Testable core: revoke all sockets currently joined to the canonical user room. */
export async function disconnectUserSockets(
  io: SocketIoLike | null | undefined,
  userId: string,
  reason: string,
): Promise<number> {
  if (!io || !userId) return 0;
  let sockets: RevocableSocket[];
  try {
    sockets = await io.in(`user:${userId}`).fetchSockets();
  } catch (err) {
    // One unresponsive node fails the cluster-wide lookup. These broadcasts need no reply, so
    // every working node still drops the user's sockets; the failure is still reported.
    io.in(`user:${userId}`).emit('auth:revoked', { reason });
    io.in(`user:${userId}`).disconnectSockets(true);
    throw err;
  }
  for (const socket of sockets) {
    socket.emit('auth:revoked', { reason });
    socket.disconnect(true);
  }
  return sockets.length;
}

/**
 * Route-safe wrapper. Dynamic import avoids making auth routes a static owner
 * of the Socket.IO bootstrap while still enforcing immediate revocation.
 */
export async function disconnectLiveUserSessions(userId: string, reason: string): Promise<number> {
  try {
    const socketModule = await import('../socket');
    return await disconnectUserSockets(socketModule.getIo?.() as SocketIoLike | null, userId, reason);
  } catch (err) {
    logger.error({ event: 'session.socket_revocation_failed', userId, reason,
      err: err instanceof Error ? err.message : String(err) },
    'Server-side token revocation succeeded but live socket revocation failed');
    throw err;
  }
}
