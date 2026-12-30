/**
 * @openapi
 * /servers/{sid}/channels:
 *   get:
 *     tags: [Channels]
 *     summary: List server channels
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses: { '200': { description: Channel list } }
 *   post:
 *     tags: [Channels]
 *     summary: Create server channel
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses: { '201': { description: Channel created } }
 * /servers/{sid}/channels/{cid}:
 *   get:
 *     tags: [Channels]
 *     summary: Get server channel
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }, { in: path, name: cid, required: true, schema: { type: string } }]
 *     responses: { '200': { description: Channel } }
 *   patch:
 *     tags: [Channels]
 *     summary: Update server channel
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }, { in: path, name: cid, required: true, schema: { type: string } }]
 *     responses: { '200': { description: Channel updated } }
 *   delete:
 *     tags: [Channels]
 *     summary: Delete server channel
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }, { in: path, name: cid, required: true, schema: { type: string } }]
 *     responses: { '200': { description: Channel deleted }, '400': { description: Last channel of the server }, '409': { description: LAST_PERMANENT_CHANNEL, the server's only permanent channel while an expiring one remains } }
 * /servers/{sid}/channels/{cid}/expiry:
 *   put:
 *     tags: [Channels]
 *     summary: Set or clear a channel's expiry (server owner only)
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }, { in: path, name: cid, required: true, schema: { type: string } }]
 *     responses: { '200': { description: Expiry updated }, '409': { description: Version conflict or last permanent channel }, '422': { description: Lifetime outside the allowed window } }
 */
/**
 * Canonical server-channel CRUD owner.
 * Mounted by routes/servers/index.ts at /api[/v1]/servers/:sid/channels.
 *
 * This module is the single production owner for channel CRUD. Keep
 * all channel CRUD business rules in this file so production and tests cannot
 * drift onto two different implementations.
 */
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
import { normalizeChannelName } from '../../lib/channelName';
import { Channels, Members, Servers } from '../../db/repositories';
import { authMiddleware } from '../../middleware/auth';
import { getMemberPerms, hasPermission, PERMS } from '../roles';
import { resolvePermissions, viewableChannelIds } from '../../lib/permissions';
import { limits } from '../../middleware/rateLimit';
import { cache } from '../../lib/redisAdapter';
import { channelListKey, invalidateChannelList } from '../../lib/channelListCache';
import { envSafeInt } from '../../lib/envNumbers';
import type { ChannelType } from '../../db/repositories/types/entities';
import db from '../../db/loader';
import { announceChannelListChanged } from '../../lib/channelListEvents';
import { setChannelExpiry, type ExpiryConfigPool } from '../../lib/channelExpiryConfig';
import { classifyChannelExpiryWithTombstone } from '../../lib/channelExpiry';
import { enforceStepUp } from '../../lib/stepUp';
import { recheckLiveAccess } from '../../lib/liveAccessRecheck';

const router = express.Router({ mergeParams: true });
const VALID_CHANNEL_TYPES = new Set<ChannelType>(['text', 'voice', 'announcement', 'forum', 'stage']);
export const SLOWMODE_ALLOWED = Object.freeze([0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600]);
const CHANNEL_LIST_TTL_S = 30;


function isChannelType(value: string): value is ChannelType {
  return VALID_CHANNEL_TYPES.has(value as ChannelType);
}

export { invalidateChannelList };

function serverChannelCap(): number {
  return envSafeInt('MAX_CHANNELS_PER_SERVER', 500, { min: 1, max: 2_000 });
}

function normalizeForumTags(value: unknown): Array<{ id: string; name: string; color: string }> | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 20).map((raw, index) => {
    const tag = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = typeof tag.name === 'string' ? tag.name.trim().slice(0, 20) : '';
    const suppliedId = typeof tag.id === 'string' ? tag.id.trim() : '';
    const id = (suppliedId || `tag-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 40);
    const color = typeof tag.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(tag.color) ? tag.color : '#2d9cdb';
    return { id, name, color };
  }).filter((tag) => tag.name.length > 0);
}

function readForumTags(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

/**
 * Kanal satırını istemci sözleşmesine çevirir: `forumTags` her zaman DİZİDİR.
 *
 * Depoda bu sütun JSON metni olarak tutulur; ham hâliyle döndürülürse istemci
 * bir dizgeyi diziymiş gibi işlemeye çalışır. Dönüş tipi bilinçli olarak
 * `Record<string, unknown>`tir — satırın geri kalanı ŞEFFAF taşınır ve burada
 * ikinci bir kanal şeması TANIMLANMAZ.
 */
type ChannelRow = Record<string, unknown>;

/** PostgreSQL `integer`. */
const MAX_PLACE = 2_147_483_647;

function presentChannel<T extends ChannelRow | null | undefined>(
  channel: T,
): T extends null | undefined ? T : ChannelRow {
  if (!channel) return channel as never;
  return { ...channel, forumTags: readForumTags(channel.forumTags) } as never;
}

/**
 * P7 D2: channel metadata is hidden once the channel expires, before the
 * worker removes the row. Uses the app clock: this is listing metadata only;
 * content reads use the authoritative PostgreSQL preflight. Corrupt expiry
 * metadata hides the channel (fail closed).
 */
function listedAsLive(channel: unknown, now = Date.now()): boolean {
  // The classifier never throws: corrupt input is already `invalid`.
  return classifyChannelExpiryWithTombstone(channel, null, now).accessible;
}

/** Nothing given, null for no category, or one of this server's categories. */
async function isCategoryChoice(categoryId: unknown, serverId: string): Promise<boolean> {
  if (categoryId === undefined || categoryId === null) return true;
  return typeof categoryId === 'string' && Boolean(await Channels.findCategoryByIdAndServer(categoryId, serverId));
}

// GET /api/servers/:sid/channels
router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const membership = await Members.findOne(userId, sid);
    if (!membership) return void res.status(403).json({ error: 'Not a member' });

    const key = channelListKey(sid);
    let channels: Awaited<ReturnType<typeof Channels.findByServer>> | null = null;
    let cacheHit = false;
    try {
      const cached = await cache.get(key);
      if (Array.isArray(cached)) { channels = cached as Awaited<ReturnType<typeof Channels.findByServer>>; cacheHit = true; }
    } catch { /* cache read failure falls back to canonical DB */ }
    if (!channels) {
      channels = await Channels.findByServer(sid);
      try { await cache.set(key, channels, CHANNEL_LIST_TTL_S); } catch { /* cache write is best effort */ }
    }

    const visible = await viewableChannelIds(userId, sid, channels.map((ch) => String(ch._id)));
    res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
    const now = Date.now();
    return void res.json(channels
      .filter((ch) => visible.has(String(ch._id)) && listedAsLive(ch, now))
      .map((ch) => presentChannel(ch as unknown as ChannelRow)));
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/servers/:sid/channels
router.post('/', authMiddleware, limits.channels(), async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const perms = await getMemberPerms(userId, sid);
    if (!hasPermission(perms, PERMS.MANAGE_CHANNELS)) return void res.status(403).json({ error: 'Missing permission: MANAGE_CHANNELS' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.name !== 'string' || !body.name.trim()) return void res.status(400).json({ error: 'Channel name required' });
    if (typeof body.type !== 'string' || !isChannelType(body.type)) return void res.status(400).json({ error: 'Invalid channel type' });
    if (body.topic !== undefined && typeof body.topic !== 'string') return void res.status(400).json({ error: 'Invalid topic' });
    if (body.category !== undefined && typeof body.category !== 'string') return void res.status(400).json({ error: 'Invalid category' });
    if (body.nsfw !== undefined && typeof body.nsfw !== 'boolean' && body.nsfw !== 0 && body.nsfw !== 1) return void res.status(400).json({ error: 'Invalid nsfw value' });
    if (body.bitrate !== undefined && (typeof body.bitrate !== 'number' || !Number.isSafeInteger(body.bitrate))) return void res.status(400).json({ error: 'Invalid bitrate' });
    if (body.slowmode !== undefined && (typeof body.slowmode !== 'number' || !Number.isSafeInteger(body.slowmode) || !SLOWMODE_ALLOWED.includes(body.slowmode))) return void res.status(400).json({ error: 'Invalid slowmode' });
    if (!(await isCategoryChoice(body.categoryId, sid))) return void res.status(400).json({ error: 'Invalid categoryId' });
    if (body.forumTags !== undefined && !Array.isArray(body.forumTags)) return void res.status(400).json({ error: 'Invalid forumTags' });

    const cap = serverChannelCap();
    const created = await Channels.createUnderCapAtomic({
      id: uuidv4(),
      serverId: sid,
      name: normalizeChannelName(body.name).slice(0, 32),
      type: body.type,
      topic: typeof body.topic === 'string' ? body.topic.trim().slice(0, 1024) : '',
      category: typeof body.category === 'string' && body.category.trim() ? body.category.trim().toUpperCase().slice(0, 32) : 'GENERAL',
      categoryId: typeof body.categoryId === 'string' ? body.categoryId : null,
      nsfw: body.nsfw ? 1 : 0,
      bitrate: body.type === 'voice' && typeof body.bitrate === 'number' ? Math.min(384000, Math.max(8000, body.bitrate)) : 64000,
      slowmode: typeof body.slowmode === 'number' ? body.slowmode : 0,
      forumTags: normalizeForumTags(body.forumTags) ?? [],
      createdAt: Date.now(),
      cap,
    });
    if (created.status === 'server_not_found') return void res.status(404).json({ error: 'Server not found' });
    if (created.status === 'limit') return void res.status(400).json({ error: `Channel limit reached (max ${cap} per server)` });
    await invalidateChannelList(sid);
    announceChannelListChanged(req.app.get('io'), sid);
    // Channel metadata is intentionally NOT broadcast to the whole server
    // room: private-channel visibility is requester/channel scoped. The
    // announcement above carries only the server id; each client refetches
    // its own authorized list.
    return void res.status(201).json(presentChannel(created.channel as unknown as ChannelRow));
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /servers/{sid}/channels/arrange:
 *   post:
 *     summary: Kanalların sırasını ve kategorilerini birlikte değiştir
 *     tags: [Channels]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [channels]
 *             properties:
 *               channels:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [id, order]
 *                   properties:
 *                     id:         { type: string }
 *                     order:      { type: integer, minimum: 0 }
 *                     categoryId: { type: string, nullable: true }
 *     responses:
 *       200: { description: Hepsi uygulandı }
 *       400: { description: Geçersiz liste }
 *       403: { description: İzin yok }
 *       404: { description: Kanal ya da kategori bu sunucuda değil; hiçbiri uygulanmadı }
 */
// POST /api/servers/:sid/channels/arrange
router.post('/arrange', authMiddleware, limits.channels(), async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const perms = await getMemberPerms(userId, sid);
    if (!hasPermission(perms, PERMS.MANAGE_CHANNELS)) return void res.status(403).json({ error: 'Missing permission: MANAGE_CHANNELS' });
    const list = (req.body as { channels?: unknown } | undefined)?.channels;
    if (!Array.isArray(list) || !list.length || list.length > serverChannelCap()) return void res.status(400).json({ error: 'Invalid channels' });
    const items: Array<{ id: string; order: number; categoryId: string | null }> = [];
    for (const raw of list as unknown[]) {
      const { id, order, categoryId = null } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      if (typeof id !== 'string' || !id || items.some((item) => item.id === id)
        || typeof order !== 'number' || !Number.isInteger(order) || order < 0 || order > MAX_PLACE
        || (categoryId !== null && (typeof categoryId !== 'string' || !categoryId))) {
        return void res.status(400).json({ error: 'Invalid channels' });
      }
      items.push({ id, order, categoryId });
    }
    // Somebody who may not see a channel cannot find out by moving it that it exists.
    const visible = await viewableChannelIds(userId, sid, items.map((item) => item.id));
    if (items.some((item) => !visible.has(item.id)) || !await Channels.arrangeChannelsAtomic(sid, items)) {
      return void res.status(404).json({ error: 'Channel or category not found' });
    }
    await invalidateChannelList(sid);
    announceChannelListChanged(req.app.get('io'), sid);
    return void res.json({ ok: true });
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/servers/:sid/channels/:cid
router.patch('/:cid', authMiddleware, limits.channels(), async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const cid = String(req.params.cid ?? '');
    const channel = await Channels.findByIdAndServer(cid, sid);
    if (!channel || !listedAsLive(channel)) return void res.status(404).json({ error: 'Channel not found' });
    const perms = await resolvePermissions(userId, sid, cid).catch(() => 0);
    if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.MANAGE_CHANNELS)) return void res.status(403).json({ error: 'Missing channel permission' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) return void res.status(400).json({ error: 'Invalid channel name' });
      updates.name = normalizeChannelName(body.name).slice(0, 32);
    }
    if (body.topic !== undefined) {
      if (typeof body.topic !== 'string') return void res.status(400).json({ error: 'Invalid topic' });
      updates.topic = body.topic.trim().slice(0, 1024);
    }
    if (body.category !== undefined) {
      if (typeof body.category !== 'string' || !body.category.trim()) return void res.status(400).json({ error: 'Invalid category' });
      updates.category = body.category.trim().toUpperCase().slice(0, 32);
    }
    if (body.categoryId !== undefined) {
      if (!(await isCategoryChoice(body.categoryId, sid))) return void res.status(400).json({ error: 'Invalid categoryId' });
      updates.categoryId = body.categoryId;
    }
    if (body.order !== undefined) {
      if (typeof body.order !== 'number' || !Number.isSafeInteger(body.order) || body.order < 0) return void res.status(400).json({ error: 'Invalid order' });
      updates.order = body.order;
    }
    if (body.position !== undefined) {
      if (typeof body.position !== 'number' || !Number.isSafeInteger(body.position) || body.position < 0) return void res.status(400).json({ error: 'Invalid position' });
      updates.position = body.position;
    }
    if (body.slowmode !== undefined) {
      if (typeof body.slowmode !== 'number' || !Number.isSafeInteger(body.slowmode) || !SLOWMODE_ALLOWED.includes(body.slowmode)) return void res.status(400).json({ error: 'Invalid slowmode' });
      updates.slowmode = body.slowmode;
    }
    if (body.forumTags !== undefined) {
      const tags = normalizeForumTags(body.forumTags);
      if (!tags) return void res.status(400).json({ error: 'Invalid forumTags' });
      updates.forumTags = tags;
    }
    if (body.nsfw !== undefined) {
      if (typeof body.nsfw !== 'boolean' && body.nsfw !== 0 && body.nsfw !== 1) return void res.status(400).json({ error: 'Invalid nsfw value' });
      updates.nsfw = body.nsfw ? 1 : 0;
    }
    if (body.bitrate !== undefined) {
      if (typeof body.bitrate !== 'number' || !Number.isSafeInteger(body.bitrate)) return void res.status(400).json({ error: 'Invalid bitrate' });
      updates.bitrate = Math.min(384000, Math.max(8000, body.bitrate));
    }
    if (!Object.keys(updates).length) return void res.status(400).json({ error: 'Nothing to update' });

    await Channels.updateByIdAndServer(cid, sid, updates);
    const updated = await Channels.findByIdAndServer(cid, sid);
    await invalidateChannelList(sid);
    announceChannelListChanged(req.app.get('io'), sid);
    return void res.json(presentChannel(updated as unknown as ChannelRow));
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/servers/:sid/channels/:cid/expiry  body: { expiresAt: number|null, expectedVersion?: number }
const EXPIRY_ERRORS = {
  not_found: [404, 'Channel not found'],
  forbidden: [403, 'Only the server owner may change channel expiry'],
  invalid_request: [400, 'Invalid expiry request'],
  outside_window: [422, 'Channel lifetime out of bounds'],
  version_conflict: [409, 'Channel expiry changed; reload and retry'],
  last_permanent_channel: [409, 'A server must keep at least one permanent channel'],
} as const;

router.put('/:cid/expiry', authMiddleware, limits.channels(), async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const cid = String(req.params.cid ?? '');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(body, 'expiresAt')) return void res.status(400).json({ error: 'expiresAt is required' });
    const pool = (db as unknown as { _pool?: ExpiryConfigPool })._pool;
    if (!pool) return void res.status(503).json({ error: 'Channel expiry requires PostgreSQL' });
    // Hide channels the caller cannot see; the owner check runs under lock.
    const channel = await Channels.findByIdAndServer(cid, sid);
    if (!channel) return void res.status(404).json({ error: 'Channel not found' });
    const perms = await resolvePermissions(userId, sid, cid).catch(() => 0);
    if (!hasPermission(perms, PERMS.VIEW_CHANNELS)) return void res.status(404).json({ error: 'Channel not found' });
    // Authorize the owner before prompting; the locked write rechecks ownership.
    const server = await Servers.findById(sid);
    if (!server || server.ownerId !== userId) return void res.status(403).json({ error: 'Only the server owner may change channel expiry' });
    if (!(await enforceStepUp(req, res, userId, 'channel.expiry.change'))) return;

    const result = await setChannelExpiry(pool, {
      serverId: sid, channelId: cid, actorId: userId,
      expiresAt: body.expiresAt, expectedVersion: body.expectedVersion,
    });
    if (!result.ok) {
      const [status, error] = EXPIRY_ERRORS[result.reason];
      return void res.status(status).json({ error, code: result.reason.toUpperCase() });
    }
    await invalidateChannelList(sid);
    announceChannelListChanged(req.app.get('io'), sid);
    return void res.json({ channelId: cid, expiresAt: result.expiresAt, expiryVersion: result.expiryVersion });
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/servers/:sid/channels/:cid
router.get('/:cid', authMiddleware, async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const cid = String(req.params.cid ?? '');
    const channel = await Channels.findByIdAndServer(cid, sid);
    if (!channel || !listedAsLive(channel)) return void res.status(404).json({ error: 'Channel not found' });
    const perms = await resolvePermissions(userId, sid, cid).catch(() => 0);
    if (!hasPermission(perms, PERMS.VIEW_CHANNELS)) return void res.status(404).json({ error: 'Channel not found' });
    return void res.json(presentChannel(channel as unknown as ChannelRow));
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/servers/:sid/channels/:cid
router.delete('/:cid', authMiddleware, limits.channels(), async (req, res) => {
  try {
    const userId = castAuthed(req).user.id;
    const sid = String(req.params.sid ?? '');
    const cid = String(req.params.cid ?? '');
    const channel = await Channels.findByIdAndServer(cid, sid);
    if (!channel) return void res.status(404).json({ error: 'Channel not found' });
    const perms = await resolvePermissions(userId, sid, cid).catch(() => 0);
    if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.MANAGE_CHANNELS)) return void res.status(403).json({ error: 'Missing channel permission' });
    if (!(await enforceStepUp(req, res, userId, 'channel.delete'))) return;

    const result = await Channels.deleteGraphAtomic(cid, sid);
    if (result === 'not_found') return void res.status(404).json({ error: 'Channel not found' });
    if (result === 'last_channel') return void res.status(400).json({ error: 'Cannot delete the last channel' });
    if (result === 'last_permanent_channel') {
      return void res.status(409).json({ error: EXPIRY_ERRORS.last_permanent_channel[1], code: 'LAST_PERMANENT_CHANNEL' });
    }
    recheckLiveAccess(sid, { deletedChannelIds: [cid] });
    await invalidateChannelList(sid);
    announceChannelListChanged(req.app.get('io'), sid);
    return void res.json({ deleted: true });
  } catch {
    return void res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
module.exports = router;
module.exports.default = router;
// Assigning module.exports above replaces TypeScript's generated named-export
// object. Preserve the public cache/invariant helpers for CommonJS consumers
// and tests instead of silently returning undefined at runtime.
module.exports.invalidateChannelList = invalidateChannelList;
module.exports.SLOWMODE_ALLOWED = SLOWMODE_ALLOWED;
