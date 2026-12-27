// server/lib/social-world/matchmaking.ts
//
// Finds people for a game among the members of one community who are looking for somebody at the same moment.
//
//   · who is waiting is one record per community under a lock, in Redis when it is configured: people on different nodes
//     find each other. A client says again that it is looking; who falls silent is forgotten after SEEK_MS;
//   · nobody is brought together with somebody who blocked them or whom they blocked, and neither is told why they wait on;
//   · the place is a voice channel that every one of them may see and join now, that has room, and where this game is not being
//     played. It is kept for them for HELD_S. Nobody is moved: each is asked, and joins like anybody else;
//   · who was brought together may sit down at the game without walking to its portal, in that channel only.

import { Channels } from '../../db/repositories';
import { isDmBlocked } from '../dmAccessPolicy';
import { PERMS, hasPermission, resolvePermissions } from '../permissions';
import { cache } from '../redisAdapter';
import { GAME_MODULES } from './games/index';

export const SEEK_MS = 45_000;
export const HELD_S = 180;
/** Of one community at one moment. */
export const MAX_SEEKERS = 200;

export interface Seeker { userId: string; socketId: string; name: string; game: string; since: number; seenAt: number }
export interface Found { channelId: string; players: Seeker[] }
export type Sought = { found: Found } | { waiting: number } | { refused: 'NO_CHANNEL' | 'BUSY' };

const listKey = (serverId: string): string => `gameseek:list:${serverId}`;
const heldKey = (channelId: string, game: string): string => `gameseek:held:${channelId}:${game}`;
const ticketKey = (channelId: string, userId: string): string => `gameseek:ticket:${channelId}:${userId}`;

async function underLock<T>(serverId: string, fn: (list: Seeker[], now: number) => Promise<{ list: Seeker[]; result: T }>): Promise<T> {
  return cache.withKeyLock(`gameseek:${serverId}`, async () => {
    const now = Date.now();
    const kept = await cache.getAuthoritative<Seeker[]>(listKey(serverId)) ?? [];
    const { list, result } = await fn(kept.filter((s) => now - s.seenAt <= SEEK_MS && s.seenAt <= now + SEEK_MS), now);
    if (list.length) await cache.setAuthoritative(listKey(serverId), list, Math.ceil(SEEK_MS / 1000));
    else if (kept.length) await cache.delAuthoritative(listKey(serverId));
    return result;
  }, { leaseSeconds: 10, waitMs: 5_000, retryMs: 10 });
}

/** The voice channels of a community this person may see and join. */
async function openTo(userId: string, serverId: string, channelIds: readonly string[]): Promise<string[]> {
  const open: string[] = [];
  for (const channelId of channelIds) {
    const perms = await resolvePermissions(userId, serverId, channelId);
    if (hasPermission(perms, PERMS.VIEW_CHANNELS) && hasPermission(perms, PERMS.CONNECT)) open.push(channelId);
  }
  return open;
}

/** Looks for others for `me`, or says again that `me` is looking. `free`: whether a channel has room for so many more. */
export async function seek(
  serverId: string, me: Omit<Seeker, 'since' | 'seenAt'>, free: (channelId: string, game: string, people: number) => Promise<boolean>,
): Promise<Sought> {
  const module = GAME_MODULES.find((m) => m.id === me.game);
  if (!module) throw new Error('unknown game');
  const voice = (await Channels.findByServer(serverId)).filter((c) => c.type === 'voice').map((c) => String(c._id));
  const mine = await openTo(me.userId, serverId, voice);
  if (!mine.length) return { refused: 'NO_CHANNEL' };
  return underLock<Sought>(serverId, async (list, now) => {
    const before = list.find((s) => s.userId === me.userId && s.game === me.game);
    const self: Seeker = { ...me, since: before?.since ?? now, seenAt: now };
    const others = list.filter((s) => s.userId !== me.userId);
    if (others.length >= MAX_SEEKERS) return { list: others, result: { refused: 'BUSY' } };
    const group = [self];
    let rooms = mine;
    for (const other of others.filter((s) => s.game === me.game).sort((a, b) => a.since - b.since)) {
      if (group.length >= module.minPlayers) break;
      if ((await Promise.all(group.map((one) => isDmBlocked(one.userId, other.userId)))).some(Boolean)) continue;
      // They may have lost a channel since they began to look.
      const shared = await openTo(other.userId, serverId, rooms);
      if (!shared.length) continue;
      rooms = shared;
      group.push(other);
    }
    const waiting = { list: [...others, self], result: { waiting: others.filter((s) => s.game === me.game).length } };
    if (group.length < module.minPlayers) return waiting;
    for (const channelId of rooms) {
      if (!await free(channelId, me.game, group.length)) continue;
      if (!await cache.setIfAbsentAuthoritative(heldKey(channelId, me.game), me.userId, HELD_S)) continue;
      for (const one of group) await cache.setAuthoritative(ticketKey(channelId, one.userId), me.game, HELD_S);
      return { list: others.filter((s) => !group.includes(s)), result: { found: { channelId, players: group } } };
    }
    return waiting;
  });
}

/** Stops looking. Another connection of the same person that took over goes on. */
export async function stopSeeking(serverId: string, userId: string, socketId: string): Promise<void> {
  await underLock(serverId, async (list) => ({ list: list.filter((s) => s.userId !== userId || s.socketId !== socketId), result: undefined }));
}

/** Whether this person was brought here for this game a moment ago. */
export async function broughtHere(channelId: string, game: string, userId: string): Promise<boolean> {
  return await cache.getAuthoritative<string>(ticketKey(channelId, userId)) === game;
}
