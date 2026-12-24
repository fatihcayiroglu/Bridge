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
  return userId ? disconnectRoom(io, `user:${userId}`, reason) : 0;
}

/** Each connection joins the room of the session its token was made for (socket/index.ts). */
export const sessionRoom = (sid: string): string => `session:${sid}`;

async function disconnectRoom(
  io: SocketIoLike | null | undefined,
  room: string,
  reason: string,
): Promise<number> {
  if (!io) return 0;
  let sockets: RevocableSocket[];
  try {
    sockets = await io.in(room).fetchSockets();
  } catch (err) {
    // One unresponsive node fails the cluster-wide lookup. These broadcasts need no reply, so
    // every working node still drops the user's sockets; the failure is still reported.
    io.in(room).emit('auth:revoked', { reason });
    io.in(room).disconnectSockets(true);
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

/** The same for one session. Its tokens no longer count, so a failure here leaves at most an open connection. */
export async function disconnectLiveSession(sid: string, reason: string): Promise<number> {
  try {
    const socketModule = await import('../socket');
    return await disconnectRoom(socketModule.getIo?.() as SocketIoLike | null, sessionRoom(sid), reason);
  } catch (err) {
    logger.error({ event: 'session.socket_revocation_failed', reason,
      err: err instanceof Error ? err.message : String(err) },
    'A session was ended but its live connections could not be closed');
    throw err;
  }
}
