// server/lib/memberKick.ts
//
// What a kick does once the route has decided that it is allowed. Two routers answer
// `POST /servers/:id/members/:id/kick` (roles is mounted first, so it is the one that is served);
// only the other one wrote the audit log, and so no kick of a real server was ever recorded.

import { Auth, Members } from '../db/repositories';
import { evictUserFromServerRooms } from './liveMembership';
import { invalidatePerms } from './permCache';

interface Kick {
  io: Parameters<typeof evictUserFromServerRooms>[0];
  serverId: string;
  actor: { id: string; name: string };
  target: { id: string; name: string };
  reason: string;
}

/** False if the membership was gone already. */
export async function kickMember({ io, serverId, actor, target, reason }: Kick): Promise<boolean> {
  const removal = await Members.removeMember(target.id, serverId);
  if (removal?.deleted !== 1) return false;
  await Auth.insertAuditLog({
    serverId,
    actorId: actor.id,
    actorName: actor.name,
    action: 'kick',
    targetId: target.id,
    targetName: target.name,
    detail: reason,
  });
  // Eski izinleriyle erişemesin.
  invalidatePerms(serverId, target.id);
  await evictUserFromServerRooms(io, target.id, serverId);
  return true;
}
