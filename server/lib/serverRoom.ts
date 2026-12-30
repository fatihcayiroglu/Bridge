/**
 * Keeps already-open connections in step with a server somebody joined, changed or deleted.
 *
 * A socket enters `server:<id>` for each membership when it connects. A person who joined or made a
 * server afterwards stayed outside until the next reconnect: no channel list changes, no presence,
 * no member events. No client ever asked for the room (measured with two native clients, 2026-12-23).
 */
import { Members } from '../db/repositories';
import logger from './logger';
import { invalidateMemberships } from './presenceCache';

/** Name, icon or settings changed. Server id only; each client reloads what it may see. */
export const SERVER_CHANGED_EVENT = 'server:changed';

interface Emitter { emit(event: string, payload: unknown): unknown }
interface Rooms { socketsJoin(room: string): void; socketsLeave(room: string): void }
interface ServerRoomIo {
  to(room: string): Emitter & { except?(room: string): Emitter };
  in?(room: string): Rooms;
}

function isIo(value: unknown): value is ServerRoomIo {
  return typeof value === 'object' && value !== null && typeof (value as { to?: unknown }).to === 'function';
}

/**
 * Every connection of the user, on every node, enters the server's room.
 * The membership is read again afterwards: a ban that ran in between must win.
 * Best effort: the membership is already stored, and a reconnect enters the room as well.
 */
export async function admitToServerRoom(io: unknown, userId: string, serverId: string): Promise<void> {
  if (!isIo(io) || typeof io.in !== 'function' || !userId || !serverId) return;
  const room = `server:${serverId}`;
  try {
    await invalidateMemberships(userId);
    const sockets = io.in(`user:${userId}`);
    sockets.socketsJoin(room);
    let member: unknown = null;
    try {
      member = await Members.findOne(userId, serverId);
    } finally {
      if (!member) sockets.socketsLeave(room);
    }
  } catch (err) {
    logger.error({ err, userId, serverId, event: 'socket.server_room_join.failed' }, 'Open connections could not enter the server room.');
  }
}

export function announceServerChanged(io: unknown, serverId: string): void {
  if (!isIo(io) || !serverId) return;
  try {
    io.to(`server:${serverId}`).emit(SERVER_CHANGED_EVENT, { serverId });
  } catch (err) {
    logger.warn({ err, serverId, event: 'server.changed_broadcast.failed' }, 'Server change could not be announced.');
  }
}

/** The members lost it; whoever deleted it only needs their other devices to reload. */
export function announceServerDeleted(io: unknown, serverId: string, ownerId: string): void {
  if (!isIo(io) || !serverId) return;
  try {
    const members = io.to(`server:${serverId}`);
    (members.except?.(`user:${ownerId}`) ?? members).emit('membership:revoked', { serverId });
    io.to(`user:${ownerId}`).emit(SERVER_CHANGED_EVENT, { serverId });
  } catch (err) {
    logger.warn({ err, serverId, event: 'server.deleted_broadcast.failed' }, 'Server deletion could not be announced.');
  }
}
