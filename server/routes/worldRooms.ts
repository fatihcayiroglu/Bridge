// server/routes/worldRooms.ts — the room of a voice channel's world (D10-09-03, D10-09-09, D10-20-04).
/**
 * @openapi
 * /channels/{cid}/world-room:
 *   get:
 *     tags: [Channels]
 *     summary: The look of the central square of a voice channel's world and the things put in it
 *     responses:
 *       200: { description: 'The room, its version (0: never made) and whether the caller may change it' }
 *       403: { description: Not a member, or the channel may not be seen }
 *       404: { description: No such voice channel, or the world is off }
 *   put:
 *     tags: [Channels]
 *     summary: Change the room (whoever may manage the channel); the world of the channel shows it at once
 *     responses:
 *       200: { description: The room as kept }
 *       400: { description: 'A room that cannot be: a thing outside the square, on a place where people appear, on another thing, or one that shuts a place in' }
 *       403: { description: May not manage the channel }
 *       409: { description: Somebody changed the room meanwhile; the current one is sent }
 * /channels/{cid}/world-room/versions:
 *   get:
 *     tags: [Channels]
 *     summary: The earlier versions of the room, the newest first (at most 20), for whoever may see it
 *     responses:
 *       200: { description: 'Each version, its colours, how many things it held and when it was made' }
 * /channels/{cid}/world-room/versions/{version}:
 *   get:
 *     tags: [Channels]
 *     summary: One earlier version of the room, to be brought back by keeping it again
 *     responses:
 *       200: { description: The room as it was }
 *       404: { description: No such version }
 */
// Whoever may see a voice channel sees its room; whoever may manage it changes it, and the change is in the community's
// audit log. Off with the world (SOCIAL_WORLD_ENABLED), as the world is.
import express, { type Request, type Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { Auth, Channels, Members } from '../db/repositories';
import { WorldRooms } from '../db/repositories/WorldRoomRepository';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { parseRoom } from '../lib/social-world/room-decor';
import { roomChanged, socialWorldEnabled } from '../socket/handlers/social-world';
import type { HandlerServer } from '../socket/handler-contracts';
import logger from '../lib/logger';

const router = express.Router();
router.use(authMiddleware);

interface Place { userId: string; channelId: string; serverId: string; manage: boolean }

async function placeOf(req: Request, res: Response): Promise<Place | null> {
  const refuse = (status: number, code: string) => { res.status(status).json({ error: code, code }); return null; };
  if (!socialWorldEnabled()) return refuse(404, 'WORLD_OFF');
  const userId = castAuthed(req).user.id;
  const channelId = String(req.params.cid ?? '');
  const channel = await Channels.findById(channelId) as { serverId?: unknown; type?: unknown } | null;
  if (!channel?.serverId || channel.type !== 'voice') return refuse(404, 'NOT_FOUND');
  const serverId = String(channel.serverId);
  if (!await Members.findOne(userId, serverId)) return refuse(403, 'FORBIDDEN');
  const perms = await resolvePermissions(userId, serverId, channelId);
  if (!hasPermission(perms, PERMS.VIEW_CHANNELS)) return refuse(403, 'FORBIDDEN');
  return { userId, channelId, serverId, manage: hasPermission(perms, PERMS.MANAGE_CHANNELS) };
}

const shown = (r: Awaited<ReturnType<typeof WorldRooms.of>>, manage: boolean) =>
  ({ theme: r.theme, items: r.items, version: r.version, updatedAt: r.updatedAt, may: { change: manage } });

router.get('/:cid/world-room', async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  res.json(shown(await WorldRooms.of(at.channelId), at.manage));
});

// Earlier versions are brought back by keeping one again with PUT, which checks it as any room and is in the audit log.
router.get('/:cid/world-room/versions', async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  res.json({ versions: await WorldRooms.versions(at.channelId) });
});

router.get('/:cid/world-room/versions/:version', async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const version = Number(req.params.version);
  if (!Number.isSafeInteger(version) || version < 1) return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND' });
  const earlier = await WorldRooms.version(at.channelId, version);
  if (!earlier) return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND' });
  res.json(earlier);
});

router.put('/:cid/world-room', limits.write(), async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  if (!at.manage) return res.status(403).json({ error: 'FORBIDDEN', code: 'FORBIDDEN' });
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  const version = body.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return res.status(400).json({ error: 'INVALID', code: 'INVALID' });
  const room = parseRoom(body);
  if (typeof room === 'string') return res.status(400).json({ error: room, code: room });
  const kept = await WorldRooms.keep(at.channelId, room, version, at.userId);
  if (kept === null) return res.status(409).json({ error: 'CHANGED', code: 'CHANGED', current: shown(await WorldRooms.of(at.channelId), at.manage) });
  await Auth.insertAuditLog({
    serverId: at.serverId, actorId: at.userId, actorName: String(castAuthed(req).user.username ?? ''), action: 'WORLD_ROOM_CHANGED',
    targetId: at.channelId, extra: { theme: room.theme, items: room.items.length, version: kept },
  });
  const io = req.app.get('io') as IoServer | undefined;
  if (io) {
    // Kept already: a world that cannot be told now is told when the next person comes in.
    await roomChanged(io as unknown as HandlerServer, at.channelId, { ...room, version: kept }).catch((err: unknown) => {
      logger.warn({ event: 'socialworld.room_not_shown', channelId: at.channelId, err }, '[socialworld] the changed room was not shown in the world');
    });
  }
  res.json(shown({ ...room, version: kept, updatedAt: Date.now() }, true));
});

export default router;
