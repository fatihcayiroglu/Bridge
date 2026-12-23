// server/lib/groupCall.ts
//
// The call of a private group. The sound goes straight from member to member; the server only knows
// who is in the socket room `gdm:voice:<groupId>`. Whoever leaves that room must therefore be named
// to the others: their connections do not end by themselves.
import logger from './logger';

export type RoomSocket = { id: string; data?: Record<string, unknown>; leave?: (room: string) => void };
type CallIo = {
  to(room: string): { emit(event: string, payload: unknown): unknown };
  in?: (room: string) => unknown;
};

export const callRoom = (groupId: string): string => `gdm:voice:${groupId}`;

export async function fetchSocketsInRoom(io: { in?: (room: string) => unknown }, room: string): Promise<RoomSocket[]> {
  const scope = typeof io.in === 'function' ? await Promise.resolve(io.in(room)) : null;
  const fetchSockets = (scope as { fetchSockets?: unknown } | null)?.fetchSockets;
  if (typeof fetchSockets !== 'function') return [];
  return await (fetchSockets as () => Promise<RoomSocket[]>).call(scope);
}

/** Nobody is in the call any more: whoever it still rings for need not answer. */
export async function announceCallOver(io: CallIo, groupId: string, leaving?: string): Promise<void> {
  if (typeof io.in !== 'function') return;
  const left = (await fetchSocketsInRoom(io, callRoom(groupId))).filter((s) => s.id !== leaving);
  if (left.length === 0) io.to(`gdm:${groupId}`).emit('gdm:call:over', { groupId });
}

/**
 * A member was removed from the group. Leaving the socket room ends the signals only: the others are
 * told to close their connections to every socket of this member, and the member's own client to stop.
 */
export async function removeFromCall(io: CallIo | undefined, userId: string, groupId: string): Promise<void> {
  if (!io?.in) return;
  try {
    const sockets = await fetchSocketsInRoom(io, callRoom(groupId));
    const theirs = sockets.filter((s) => s.data?.userId === userId);
    for (const { id: socketId } of theirs) {
      io.to(callRoom(groupId)).emit('gdm:call:peer:left', { groupId, userId, socketId, reason: 'removed' });
      io.to(socketId).emit('gdm:call:ended', { groupId, reason: 'removed' });
    }
    if (theirs.length > 0 && theirs.length === sockets.length) {
      io.to(`gdm:${groupId}`).emit('gdm:call:over', { groupId });
    }
  } catch (err) {
    // The membership is gone either way; the connection then ends with the member's socket.
    logger.error({ err, event: 'gdm.call.remove_failed', groupId }, '[gdm] A removed member could not be taken out of the call');
  }
}
