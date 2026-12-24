// Who may use the delivery of an encrypted conversation, and what the others are told.
//
// The server cannot read the messages and does not decide who holds the keys: every client checks for itself who
// was added by whom (rust/bridge-e2ee). What is enforced here is who may read and write the log at all, and that
// nothing readable is written into a conversation once it is encrypted (E2eeRepository, DmRepository).
import type { Server as IoServer } from 'socket.io';
import { Dms, E2ee, GroupDms, Users } from '../db/repositories';
import { isDmBlocked } from './dmAccessPolicy';
import { deliverDmPushBatched } from './dmPush';
import logger from './logger';

export const E2EE_LOG_KEPT_MS = 90 * 24 * 60 * 60_000;

export interface E2eeRoom { kind: 'dm' | 'gdm'; participants: string[]; name?: string }

/** The conversation, if this person is in it now. */
export async function e2eeRoom(conversationId: string, userId: string): Promise<E2eeRoom | null> {
  const dm = await Dms.findConversation(conversationId);
  if (dm) {
    const participants = Array.isArray(dm.participants) ? dm.participants.map(String) : [];
    if (participants.length !== 2 || !participants.includes(userId)) return null;
    return { kind: 'dm', participants };
  }
  if (!await GroupDms.findMember(conversationId, userId)) return null;
  const [members, group] = await Promise.all([GroupDms.findMembers(conversationId), GroupDms.findById(conversationId)]);
  return {
    kind: 'gdm', participants: members.map((member) => String(member.userId)),
    ...(typeof group?.name === 'string' && { name: group.name }),
  };
}

/** Blocking ends a direct conversation whether it is encrypted or not. */
export async function mayWrite(room: E2eeRoom, userId: string): Promise<boolean> {
  if (room.kind === 'gdm') return true;
  const other = room.participants.find((id) => id !== userId);
  return Boolean(other) && !await isDmBlocked(userId, String(other));
}

/** Say that there is something new. Clients fetch it, so an announcement that got lost loses no message. */
export async function announce(
  io: IoServer | undefined, conversationId: string, room: E2eeRoom, from: string, position: number, message: boolean,
): Promise<void> {
  if (message) {
    if (room.kind === 'dm') await Dms.touchConversation(conversationId);
    else await GroupDms.update(conversationId, { lastMessageAt: Date.now() });
  }
  for (const id of room.participants) {
    io?.to(`user:${id}`).emit('e2ee:log', { conversationId, position });
    if (message && id !== from) io?.to(`user:${id}`).emit('inbox:changed', { reason: room.kind });
  }
  if (!message) return;
  const sender = await Users.findById(from);
  for (const id of room.participants) {
    deliverDmPushBatched(id, {
      userId: from, displayName: sender?.displayName, username: sender?.username, content: '', e2e: true,
    }, room.kind === 'dm'
      ? { kind: 'dm', dmId: conversationId, fromUserId: from }
      : { kind: 'gdm', groupId: conversationId, ...(room.name && { groupName: room.name }) });
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Forget what is older than it is kept, now and every six hours. Any node may do it. */
export function startE2eeRetention(): void {
  if (timer) return;
  const run = () => void E2ee.removeBefore(Date.now() - E2EE_LOG_KEPT_MS).catch((err) => {
    logger.error({ err, event: 'e2ee.retention_failed' }, 'Old encrypted messages could not be removed');
  });
  run();
  timer = setInterval(run, 6 * 60 * 60_000);
  timer.unref?.();
}

export function stopE2eeRetention(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
