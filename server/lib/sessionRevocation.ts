import logger from './logger';

type RevocableSocket = {
  rooms?: ReadonlySet<string>;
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
  replacedSid?: string,
): Promise<number> {
  return userId ? disconnectRoom(io, `user:${userId}`, reason, replacedSid) : 0;
}

/**
 * What the connections of the session that made the change are told instead of the reason. They are
 * closed like the others, but that session goes on with the token in the answer to its request.
 */
export const SESSION_REPLACED = 'session_replaced';

/** Each connection joins the room of the session its token was made for (socket/index.ts). */
export const sessionRoom = (sid: string): string => `session:${sid}`;

async function disconnectRoom(
  io: SocketIoLike | null | undefined,
  room: string,
  reason: string,
  replacedSid?: string,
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
    const replaced = replacedSid !== undefined && socket.rooms?.has(sessionRoom(replacedSid)) === true;
    socket.emit('auth:revoked', { reason: replaced ? SESSION_REPLACED : reason });
    socket.disconnect(true);
  }
  return sockets.length;
}

/** Shown by the sessions that are open now; the history has it for the others. Never fails the sign-in. */
export async function tellLiveSessions(userId: string, kind: string, client: string | null): Promise<void> {
  try {
    const socketModule = await import('../socket');
    (socketModule.getIo?.() as SocketIoLike | null)?.in(`user:${userId}`).emit('account:notice', { kind, client });
  } catch (err) {
    logger.warn({ event: 'session.notice_failed', err: err instanceof Error ? err.message : String(err) }, 'Open sessions could not be told');
  }
}

/**
 * Route-safe wrapper. Dynamic import avoids making auth routes a static owner
 * of the Socket.IO bootstrap while still enforcing immediate revocation.
 */
export async function disconnectLiveUserSessions(userId: string, reason: string, replacedSid?: string): Promise<number> {
  try {
    const socketModule = await import('../socket');
    return await disconnectUserSockets(socketModule.getIo?.() as SocketIoLike | null, userId, reason, replacedSid);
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
