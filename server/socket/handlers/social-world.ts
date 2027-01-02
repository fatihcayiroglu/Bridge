// server/socket/handlers/social-world.ts
//
// The four-district social world of a voice channel: everyone in the call can walk the same 3D world.
//
//   · identity and name come from the authenticated connection, never from the payload;
//   · entry needs the voice room of the channel (`voice:<channelId>`, joined by the server after its own checks) and
//     VIEW_CHANNELS + CONNECT now; leaving voice, by any path, ends it (activityDetach.ts);
//   · the server decides positions: speed, step length, order, world bounds and obstacles
//     (lib/social-world/world-map.ts). A refused step is answered with the position that counts;
//   · an avatar's look is a handful of small indexes (lib/social-world/avatar.ts): no uploads, no free text;
//     The account keeps its look, so every device of a person shows the same avatar;
//   · a silent client (crash, lost node) is dropped after LEASE_MS;
//   · a portal opens one of the ten games, run by the server (lib/social-world/game-host.ts);
//     whoever stands there may also only watch;
//   · whoever looks for somebody to play with is brought together with other members (lib/social-world/matchmaking.ts);
//   · moderators can remove a member from the world for REMOVED_MS; members can report one another, which lands in
//     the server's audit log.
//
// State is one record per channel under a lock, in Redis when it is configured (every node sees the same world) and
// in memory for a single node. With Redis configured but unavailable an operation is refused, not decided locally.
// Off unless SOCIAL_WORLD_ENABLED=true, until the owner accepts it.

import type { HandlerServer, HandlerSocket } from '../handler-contracts';
import { isolateSocketHandler } from '../handlerIsolation';
import { Auth, Channels, Members, Users } from '../../db/repositories';
import { cache } from '../../lib/redisAdapter';
import logger from '../../lib/logger';
import { PERMS, canActOn, hasAnyPermission, hasPermission, resolvePermissions } from '../../lib/permissions';
import { isWalkableWorldSegment, isWorldPosition, nearbyWorldPortal, type WorldPoint } from '../../lib/social-world/world-map';
import { GameRefusal, disconnectGame, enterGame, holdsSeat, isGame, leaveGame, onTournamentMoved, playGame, startGame, tournamentsChanged, watchGame } from '../../lib/social-world/game-host';
import { broughtHere, invite, seek, stopSeeking } from '../../lib/social-world/matchmaking';
import { parseAppearance, parseEmote, type Appearance, type Emote } from '../../lib/social-world/avatar';
import { ROOM_SPAWNS, nearestClear, roomAllows, roomSolids, standsInside, type Room } from '../../lib/social-world/room-decor';
import { WorldRooms } from '../../db/repositories/WorldRoomRepository';
import { GameCourses, partsKey } from '../../db/repositories/GameCourseRepository';

export const MAX_OCCUPANTS = 16;
export const LEASE_MS = 30_000;
export const REMOVED_MS = 10 * 60_000;
/** Same movement limits as the staged authority core (client/staging/bridge-core/activities/social-room.ts). */
const MAX_SPEED = 4;
const MAX_STEP = 1;
const MIN_MOVE_INTERVAL_MS = 50;
const RECORD_TTL_S = 60 * 60;
const MAX_REPORT_DETAIL = 500;
const REPORT_REASONS = ['harassment', 'offensive_name', 'disruption', 'other'] as const;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SPAWNS: readonly WorldPoint[] = ROOM_SPAWNS.slice(0, MAX_OCCUPANTS);

interface Avatar {
  userId: string; socketId: string; name: string; appearance: Appearance; emote: Emote;
  x: number; z: number; sequence: number; movedAt: number; seenAt: number;
}
/** The room of the channel (lib/social-world/room-decor.ts), as it was when somebody came in or it was changed. */
interface WorldRoom extends Room { version: number }
interface World { revision: number; avatars: Avatar[]; removed: { userId: string; until: number }[]; room?: WorldRoom }
type LeaveReason = 'left' | 'timeout' | 'removed' | 'replaced';

const publicRoom = (r: WorldRoom | undefined) => ({ theme: r?.theme ?? 'classic', items: r?.items ?? [], version: r?.version ?? 0 });

/** The kept room of a channel; the plain square when it cannot be read, which is no reason to keep anybody out. */
async function keptRoom(channelId: string): Promise<WorldRoom> {
  try {
    const { theme, items, version } = await WorldRooms.of(channelId);
    return { theme, items, version };
  } catch (err) {
    logger.warn({ event: 'socialworld.room_unread', channelId, err }, '[socialworld] the room could not be read; the square is plain');
    return { theme: 'classic', items: [], version: 0 };
  }
}

/**
 * A room that was just kept reaches the world of the channel, if anybody is in it: whoever stands where a thing now is
 * is moved to the nearest clear place, and everyone is told.
 */
export async function roomChanged(io: HandlerServer, channelId: string, changed: WorldRoom): Promise<void> {
  if (!socialWorldEnabled()) return;
  await mutate(channelId, (world) => {
    if (!world.avatars.length || (world.room && world.room.version >= changed.version)) return;
    world.room = changed;
    const solids = roomSolids(changed);
    for (const a of world.avatars) {
      if (!standsInside(solids, a)) continue;
      Object.assign(a, nearestClear(solids, a));
      io.to(room(channelId)).emit('world:avatar', { channelId, revision: ++world.revision, avatar: publicAvatar(a) });
    }
    io.to(room(channelId)).emit('world:room', { channelId, revision: ++world.revision, room: publicRoom(changed) });
  }, DOOR_WAIT_MS);
}

export function socialWorldEnabled(): boolean {
  return process.env.SOCIAL_WORLD_ENABLED === 'true';
}

const id = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const room = (channelId: string): string => `world:${channelId}`;
/** What the others may see: no socket ids and no server clocks. */
const publicAvatar = (a: Avatar) => ({ userId: a.userId, name: a.name, appearance: a.appearance, emote: a.emote, x: a.x, z: a.z, sequence: a.sequence });

/** Whether the world of a channel has room for `people` more, and nobody plays `game` there. */
async function hasRoom(channelId: string, game: string, people: number): Promise<boolean> {
  const world = await cache.getAuthoritative<World>(`socialworld:room:${channelId}`);
  if ((world?.avatars.length ?? 0) + people > MAX_OCCUPANTS) return false;
  return await cache.getAuthoritative(`socialworld:game:${channelId}:${game}`) === null;
}

/** How long coming and going wait for their turn: unlike a step, they are not repeated by themselves. */
const DOOR_WAIT_MS = 10_000;

/** `fn` runs under the channel's lock; whatever it leaves in `world` is stored. */
async function mutate<T>(channelId: string, fn: (world: World, now: number) => T | Promise<T>, waitMs = 2_000): Promise<T> {
  const key = `socialworld:room:${channelId}`;
  return cache.withKeyLock(`socialworld:${channelId}`, async () => {
    const now = Date.now();
    const stored = await cache.getAuthoritative<World>(key);
    const world: World = { revision: stored?.revision ?? 0, avatars: stored?.avatars ?? [], removed: (stored?.removed ?? []).filter(r => r.until > now), room: stored?.room };
    const result = await fn(world, now);
    if (world.avatars.length || world.removed.length) await cache.setAuthoritative(key, world, RECORD_TTL_S);
    else if (stored) await cache.delAuthoritative(key);
    return result;
  }, { leaseSeconds: 5, waitMs, retryMs: 5 });
}

export function registerSocialWorldHandlers(
  socket: HandlerSocket,
  io: HandlerServer,
  user: { _id: string; displayName?: string; username?: string },
): void {
  if (!socialWorldEnabled()) return;
  const me = String(user._id);
  const name = String(user.displayName || user.username || '').slice(0, 64);
  /** Channels whose world this connection may still be in. */
  const joined = new Set<string>();

  const refuse = (channelId: string, op: string, code: string, extra: Record<string, unknown> = {}): void => {
    socket.emit('world:refused', { channelId, op, code, ...extra });
  };
  const showAvatar = (channelId: string, world: World, avatar: Avatar): void => {
    io.to(room(channelId)).emit('world:avatar', { channelId, revision: ++world.revision, avatar: publicAvatar(avatar) });
  };
  const drop = (channelId: string, world: World, gone: (a: Avatar) => boolean, reason: LeaveReason): boolean => {
    const leaving = world.avatars.filter(gone);
    world.avatars = world.avatars.filter(a => !leaving.includes(a));
    for (const a of leaving) {
      io.to(room(channelId)).emit('world:left', { channelId, revision: ++world.revision, userId: a.userId, reason });
      if (reason !== 'left') io.in?.(a.socketId)?.socketsLeave?.(room(channelId));
    }
    return leaving.length > 0;
  };
  const prune = (channelId: string, world: World, now: number): void => {
    drop(channelId, world, a => now - a.seenAt > LEASE_MS, 'timeout');
  };

  /** Registers `event`, whose refusals name it without the `world:`. The body runs only while this connection is in the channel's voice room. */
  const onWorld = (event: `world:${string}`, body: (channelId: string, payload: Record<string, unknown>) => Promise<void>): void => {
    const op = event.slice('world:'.length);
    socket.on(event, isolateSocketHandler(socket, event, async (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const payload = raw as Record<string, unknown>;
      const { channelId } = payload;
      if (!id(channelId)) return;
      if (!socket.rooms.has(`voice:${channelId}`)) return refuse(channelId, op, 'NOT_IN_VOICE');
      try {
        await body(channelId, payload);
      } catch (err) {
        if (err instanceof GameRefusal) return refuse(channelId, op, err.message);
        logger.warn({ event: 'socialworld.failed', op, channelId, err }, '[socialworld] operation failed');
        refuse(channelId, op, 'UNAVAILABLE');
      }
    }));
  };
  /** `fn` with this connection's own avatar, which must still be there. */
  const withMine = (channelId: string, op: string, fn: (world: World, mine: Avatar, now: number) => void): Promise<void> =>
    mutate(channelId, (world, now) => {
      prune(channelId, world, now);
      const mine = world.avatars.find(a => a.userId === me && a.socketId === socket.id);
      if (!mine) return refuse(channelId, op, 'NOT_IN_WORLD');
      mine.seenAt = now;
      fn(world, mine, now);
    });
  /** The caller's rights in the channel now, or null when it is not a server channel. */
  const rights = async (channelId: string): Promise<{ serverId: string; perms: number } | null> => {
    const channel = await Channels.findById(channelId);
    const serverId = String(channel?.serverId ?? '');
    return serverId ? { serverId, perms: await resolvePermissions(me, serverId, channelId) } : null;
  };
  const keepLook = async (look: Appearance): Promise<void> => {
    try {
      await Users.update(me, { worldAppearance: look });
    } catch (err) {
      logger.warn({ event: 'socialworld.look_unkept', err }, '[socialworld] the look was not kept in the account');
    }
  };
  /** The account's own look; `chosen` when it has none yet, which is then kept. Never a reason not to enter. */
  const accountLook = async (chosen: Appearance): Promise<Appearance> => {
    try {
      const kept = parseAppearance((await Users.findById(me))?.worldAppearance);
      if (kept) return kept;
    } catch (err) {
      logger.warn({ event: 'socialworld.look_unread', err }, '[socialworld] the look of the account could not be read');
      return chosen; // Not kept: it might replace the one that could not be read.
    }
    await keepLook(chosen);
    return chosen;
  };
  const mayRemove = (perms: number): boolean => hasAnyPermission(perms, PERMS.KICK_MEMBERS, PERMS.MOVE_MEMBERS);

  onWorld('world:join', async (channelId, payload) => {
    const chosen = parseAppearance(payload.appearance);
    if (!chosen) return refuse(channelId, 'join', 'INVALID');
    const access = await rights(channelId);
    if (!access || !hasPermission(access.perms, PERMS.VIEW_CHANNELS) || !hasPermission(access.perms, PERMS.CONNECT)) {
      return refuse(channelId, 'join', 'FORBIDDEN');
    }
    // A client that does not know about kept looks is shown as it asks.
    const appearance = payload.account === true ? await accountLook(chosen) : chosen;
    const kept = await keptRoom(channelId);
    await mutate(channelId, async (world, now) => {
      prune(channelId, world, now);
      if (world.removed.some(r => r.userId === me)) return refuse(channelId, 'join', 'REMOVED');
      // Voice may have ended while this waited; its departure hook has then already run.
      if (!socket.rooms.has(`voice:${channelId}`)) return refuse(channelId, 'join', 'NOT_IN_VOICE');
      const previous = world.avatars.find(a => a.userId === me);
      if (!previous && world.avatars.length >= MAX_OCCUPANTS) return refuse(channelId, 'join', 'FULL');
      if (!world.room || world.room.version < kept.version) world.room = kept;
      if (previous && previous.socketId !== socket.id) {
        io.to(previous.socketId).emit('world:left', { channelId, revision: world.revision, userId: me, reason: 'replaced' });
        io.in?.(previous.socketId)?.socketsLeave?.(room(channelId));
      }
      const spawn = previous ?? SPAWNS.find(p => !world.avatars.some(a => a.x === p.x && a.z === p.z)) ?? SPAWNS[0]!;
      const mine: Avatar = {
        userId: me, socketId: socket.id, name, appearance, emote: 'none',
        x: spawn.x, z: spawn.z, sequence: 0, movedAt: now, seenAt: now,
      };
      world.avatars = [...world.avatars.filter(a => a !== previous), mine];
      joined.add(channelId);
      showAvatar(channelId, world, mine);
      await socket.join(room(channelId));
      socket.emit('world:state', {
        channelId, you: me, revision: world.revision, canRemove: mayRemove(access.perms), avatars: world.avatars.map(publicAvatar),
        room: publicRoom(world.room),
      });
    }, DOOR_WAIT_MS);
  });

  onWorld('world:move', async (channelId, payload) => {
    const { sequence, x, z } = payload;
    await withMine(channelId, 'move', (world, mine, now) => {
      const no = (code: string): void => refuse(channelId, 'move', code, { x: mine.x, z: mine.z, sequence: mine.sequence });
      const to = { x, z };
      if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || !isWorldPosition(to)) return no('INVALID');
      if (sequence <= mine.sequence) return no('REPLAYED');
      // The time of day was set back: waiting for it to catch up would hold this person in place.
      if (mine.movedAt > now) mine.movedAt = now;
      const elapsed = now - mine.movedAt;
      if (elapsed < MIN_MOVE_INTERVAL_MS) return no('TOO_FAST');
      const step = Math.hypot(to.x - mine.x, to.z - mine.z);
      if (step > MAX_STEP + 1e-9 || step > MAX_SPEED * elapsed / 1000 + 1e-9) return no('TOO_FAST');
      if (!isWalkableWorldSegment(mine, to) || !roomAllows(roomSolids(world.room), mine, to)) return no('BLOCKED');
      Object.assign(mine, { x: to.x, z: to.z, sequence, movedAt: now, emote: 'none' });
      showAvatar(channelId, world, mine);
    });
  });

  onWorld('world:heartbeat', channelId => withMine(channelId, 'heartbeat', () => { /* renews the lease */ }));

  onWorld('world:appearance', async (channelId, payload) => {
    const appearance = parseAppearance(payload.appearance);
    if (!appearance) return refuse(channelId, 'appearance', 'INVALID');
    let shown = false;
    await withMine(channelId, 'appearance', (world, mine) => {
      mine.appearance = appearance;
      showAvatar(channelId, world, mine);
      shown = true;
    });
    if (shown) await keepLook(appearance);
  });

  onWorld('world:emote', async (channelId, payload) => {
    const emote = parseEmote(payload.emote);
    if (!emote) return refuse(channelId, 'emote', 'INVALID');
    await withMine(channelId, 'emote', (world, mine) => {
      mine.emote = emote;
      showAvatar(channelId, world, mine);
    });
  });

  /** Whether this person may go to the game now: from its portal, or because they belong there. */
  const reaches = async (channelId: string, op: string, game: string): Promise<boolean> => {
    let near = false;
    const brought = await broughtHere(channelId, game, me);
    await withMine(channelId, op, (_world, mine) => {
      near = nearbyWorldPortal(mine, game) !== null || holdsSeat(channelId, game, me) || brought;
      if (!near) refuse(channelId, op, 'TOO_FAR');
    });
    return near;
  };
  onWorld('world:portal', async (channelId, { game }) => {
    if (!isGame(game)) return refuse(channelId, 'portal', 'INVALID');
    if (await reaches(channelId, 'portal', game)) await enterGame(channelId, room(channelId), game, { id: me, name }, socket);
  });
  onWorld('world:game-watch', async (channelId, { game }) => {
    if (!isGame(game)) return refuse(channelId, 'game-watch', 'INVALID');
    if (await reaches(channelId, 'game-watch', game)) await watchGame(channelId, room(channelId), game, me, socket);
  });
  onWorld('world:game-start', async (channelId, { course }) => {
    // A community's course, by its id: one of this channel's community, read again as the round starts. One built for
    // another game than the round's is refused by the round's own reader (invalid_setup).
    if (course === undefined || course === null) return startGame(channelId, me, socket, course);
    if (!id(course)) return refuse(channelId, 'game-start', 'INVALID');
    const channel = await Channels.findById(channelId) as { serverId?: unknown } | null;
    const kept = channel?.serverId ? await GameCourses.find(String(channel.serverId), course) : null;
    if (!kept) return refuse(channelId, 'game-start', 'NO_COURSE');
    const key = partsKey(kept.game);
    startGame(channelId, me, socket, { course: { name: kept.name, [key]: kept[key] } });
  });
  onWorld('world:game-input', async (channelId, { sequence, input }) => playGame(channelId, me, socket, sequence, input));
  onWorld('world:game-leave', async channelId => leaveGame(channelId, me, socket));

  onTournamentMoved((serverId) => tournamentsChanged(io, serverId));

  /** The community in which this connection looks for somebody to play with. */
  let seekingIn: string | null = null;
  const stopLooking = async (): Promise<void> => {
    const serverId = seekingIn;
    seekingIn = null;
    if (serverId) await stopSeeking(serverId, me, socket.id);
  };
  socket.on('games:seek', isolateSocketHandler(socket, 'games:seek', async (raw: unknown) => {
    const { serverId, game } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (!id(serverId) || !isGame(game)) return;
    const no = (code: string): void => { socket.emit('games:refused', { serverId, game, code }); };
    try {
      if (!await Members.findOne(me, serverId)) return no('FORBIDDEN');
      if (seekingIn && seekingIn !== serverId) await stopLooking();
      seekingIn = serverId;
      const sought = await seek(serverId, { userId: me, socketId: socket.id, name, game }, hasRoom);
      if ('refused' in sought) { seekingIn = null; return no(sought.refused); }
      if ('waiting' in sought) return void socket.emit('games:seeking', { serverId, game, waiting: sought.waiting });
      const { channelId, players } = sought.found;
      const found = { serverId, game, channelId, players: players.map(p => ({ userId: p.userId, name: p.name })) };
      for (const player of players) io.to(player.socketId).emit('games:found', found);
    } catch (err) {
      logger.warn({ event: 'socialworld.seek_failed', serverId, err }, '[socialworld] looking for players failed');
      no('UNAVAILABLE');
    }
  }));
  // One person asks another one. Both are told where; the other one joins, or does not.
  socket.on('games:invite', isolateSocketHandler(socket, 'games:invite', async (raw: unknown) => {
    const { serverId, game, userId } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (!id(serverId) || !isGame(game) || !id(userId) || userId === me) return;
    const no = (code: string): void => { socket.emit('games:refused', { serverId, game, code }); };
    try {
      if (!await Members.findOne(me, serverId) || !await Members.findOne(userId, serverId)) return no('FORBIDDEN');
      const asked = await invite(serverId, me, userId, game, hasRoom);
      if ('refused' in asked) return no(asked.refused);
      const { channelId } = asked;
      socket.emit('games:invited', { serverId, game, channelId, userId });
      // Whoever blocked the other is not asked, and it is not said that they were not.
      if (asked.tells) io.to(`user:${userId}`).emit('games:invitation', { serverId, game, channelId, from: { userId: me, name } });
    } catch (err) {
      logger.warn({ event: 'socialworld.invite_failed', serverId, err }, '[socialworld] an invitation to a game failed');
      no('UNAVAILABLE');
    }
  }));
  socket.on('games:seek-stop', isolateSocketHandler(socket, 'games:seek-stop', stopLooking));

  async function leave(channelId: string): Promise<void> {
    if (!joined.delete(channelId)) return;
    try {
      await mutate(channelId, world => drop(channelId, world, a => a.userId === me && a.socketId === socket.id, 'left'), DOOR_WAIT_MS);
    } catch (err) {
      // Leaving voice must still complete; the lease removes the avatar.
      logger.warn({ event: 'socialworld.cleanup_failed', channelId, err }, '[socialworld] cleanup after departure failed');
    } finally {
      // Whatever happens to the record: who lost access must not go on hearing the world.
      await socket.leave(room(channelId));
    }
  }
  onWorld('world:leave', leave);
  // Called through activityDetach.ts by every voice departure.
  socket.leaveSocialWorldForChannel = leave;
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
    disconnectGame(me, socket); // Before the first await: the seat must not look abandoned.
    await stopLooking().catch((err: unknown) => logger.warn({ event: 'socialworld.seek_failed', err }, '[socialworld] a search ends by itself'));
    for (const channelId of [...joined]) await leave(channelId);
  }));

  onWorld('world:remove', async (channelId, payload) => {
    const { userId } = payload;
    if (!id(userId) || userId === me) return refuse(channelId, 'remove', 'INVALID');
    const access = await rights(channelId);
    if (!access || !mayRemove(access.perms) || !(await canActOn(me, userId, access.serverId))) {
      return refuse(channelId, 'remove', 'FORBIDDEN');
    }
    const target = await mutate(channelId, (world, now) => {
      const found = world.avatars.find(a => a.userId === userId);
      if (!found) return null;
      world.removed = [...world.removed.filter(r => r.userId !== userId), { userId, until: now + REMOVED_MS }];
      drop(channelId, world, a => a === found, 'removed');
      return found;
    });
    if (!target) return refuse(channelId, 'remove', 'NOT_IN_WORLD');
    await audit(access.serverId, channelId, 'WORLD_REMOVE', target);
  });

  onWorld('world:report', async (channelId, payload) => {
    const { userId, detail = '' } = payload;
    const reason = REPORT_REASONS.find(r => r === payload.reason);
    if (!id(userId) || userId === me || !reason || typeof detail !== 'string' || detail.length > MAX_REPORT_DETAIL) {
      return refuse(channelId, 'report', 'INVALID');
    }
    const access = await rights(channelId);
    if (!access) return refuse(channelId, 'report', 'FORBIDDEN');
    let target: Avatar | undefined;
    await withMine(channelId, 'report', world => { target = world.avatars.find(a => a.userId === userId); });
    if (!target) return refuse(channelId, 'report', 'NOT_IN_WORLD');
    // Not logAudit(): that one hides a failed write, and a report must not be confirmed when it was lost.
    await audit(access.serverId, channelId, 'WORLD_REPORT', target, `${reason}${detail.trim() ? `: ${detail.trim()}` : ''}`);
    socket.emit('world:reported', { channelId, userId });
  });

  async function audit(serverId: string, channelId: string, action: string, target: Avatar, detail = ''): Promise<void> {
    await Auth.insertAuditLog({
      serverId, channelId, actorId: me, actorName: name, action, targetId: target.userId, targetName: target.name, detail,
    });
  }
}
