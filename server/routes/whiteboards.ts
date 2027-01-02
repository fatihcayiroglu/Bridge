// server/routes/whiteboards.ts — whiteboards a channel keeps (D10-11-07; lib/whiteboards.ts).
//
// GET    /api/channels/:cid/whiteboards               the boards, newest first, without their strokes
// GET    /api/channels/:cid/whiteboards/:id           one board with its strokes
// GET    /api/channels/:cid/whiteboards/:id/svg       one board as a picture
// POST   /api/channels/:cid/whiteboards               { title, strokes }
// PUT    /api/channels/:cid/whiteboards/:id           { title, version, strokes? }
// DELETE /api/channels/:cid/whiteboards/:id
//
// Whoever may read a channel's history sees its boards; whoever may write in it saves one (also from a drawing
// session, socket/handlers/activities/draw-together.ts). Who saved a board, and whoever may manage the channel's
// messages, rename, redraw or remove it.

/**
 * @openapi
 * /channels/{cid}/whiteboards:
 *   get:
 *     tags: [Channels]
 *     summary: The channel's saved whiteboards, newest first, without their strokes
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The boards with title, stroke count, version and whether the caller may save one' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or the channel''s history may not be read' }
 *       404: { description: 'No such channel' }
 *   post:
 *     tags: [Channels]
 *     summary: Save a whiteboard
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: 'The board' }
 *       400: { description: 'A title and strokes within the limits of a drawing session required' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'May not write in the channel' }
 *       404: { description: 'No such channel' }
 *       409: { description: 'FULL: the channel keeps 50 boards' }
 * /channels/{cid}/whiteboards/{id}:
 *   get:
 *     tags: [Channels]
 *     summary: One whiteboard with its strokes
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The board' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or the channel''s history may not be read' }
 *       404: { description: 'Not found' }
 *   put:
 *     tags: [Channels]
 *     summary: Rename a whiteboard, or replace its strokes, from a known version
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The board' }
 *       400: { description: 'A title, the version, and strokes within the limits when given, required' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Neither who saved it nor allowed to manage messages' }
 *       404: { description: 'Not found' }
 *       409: { description: 'CHANGED (with what is there now)' }
 *   delete:
 *     tags: [Channels]
 *     summary: Remove a whiteboard
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Removed' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Neither who saved it nor allowed to manage messages' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/whiteboards/{id}/svg:
 *   get:
 *     tags: [Channels]
 *     summary: One whiteboard as an SVG picture, to keep or share
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'image/svg+xml, as an attachment' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or the channel''s history may not be read' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/whiteboards/{id}/versions:
 *   get:
 *     tags: [Channels]
 *     summary: The earlier versions of a whiteboard, the newest first (at most 20)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Each version, its title, how many strokes it had and when it was saved' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or the channel''s history may not be read' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/whiteboards/{id}/versions/{version}:
 *   get:
 *     tags: [Channels]
 *     summary: One earlier version of a whiteboard, to be opened in a drawing session and saved again
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: cid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *       - { name: version, in: path, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: 'The version with its strokes' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or the channel''s history may not be read' }
 *       404: { description: 'No such version' }
 */

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Channels, Members } from '../db/repositories';
import { Whiteboards, type Saved } from '../db/repositories/WhiteboardRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { strokesOf, svgOf, titleOf } from '../lib/whiteboards';

const router = express.Router();

interface Place { userId: string; channelId: string; write: boolean; manage: boolean }

/** Who asks, in which channel and with which rights; null when the refusal is sent already. */
async function placeOf(req: Request, res: Response): Promise<Place | null> {
  const refuse = (status: number, error: string) => { res.status(status).json({ error }); return null; };
  const userId = castAuthed(req).user.id;
  const channelId = String(req.params.cid ?? '');
  const channel = await Channels.findById(channelId) as { serverId?: unknown } | null;
  if (!channel?.serverId) return refuse(404, 'Not found');
  const serverId = String(channel.serverId);
  if (!await Members.findOne(userId, serverId)) return refuse(403, 'Not a member');
  const perms = await resolvePermissions(userId, serverId, channelId).catch(() => 0);
  if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.READ_HISTORY)) return refuse(403, 'Missing permission: READ_HISTORY');
  return { userId, channelId, write: hasPermission(perms, PERMS.SEND_MESSAGES), manage: hasPermission(perms, PERMS.MANAGE_MESSAGES) };
}

function answer(res: Response, saved: Saved, status = 200) {
  if (saved.ok) return res.status(status).json(saved.value);
  if (saved.why === 'changed') return res.status(409).json({ error: 'Changed meanwhile', code: 'CHANGED', current: saved.value });
  if (saved.why === 'full') return res.status(409).json({ error: 'The channel keeps no more boards', code: 'FULL' });
  return res.status(404).json({ error: 'Not found' });
}
const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {});

router.get('/:cid/whiteboards', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ boards: await Whiteboards.list(at.channelId), may: { save: at.write, manage: at.manage } });
});

router.get('/:cid/whiteboards/:id', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const board = await Whiteboards.find(at.channelId, String(req.params.id));
  if (!board) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(board);
});

router.get('/:cid/whiteboards/:id/svg', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const board = await Whiteboards.find(at.channelId, String(req.params.id));
  if (!board) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  // A picture to keep, never a page to open here: an SVG shown inline could carry what a page carries.
  res.setHeader('Content-Disposition', 'attachment; filename="whiteboard.svg"');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.send(svgOf(board.strokes, board.title));
});

// Whoever may look at a board may look at what it was: the same strokes, drawn before.
router.get('/:cid/whiteboards/:id/versions', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const versions = await Whiteboards.versions(at.channelId, String(req.params.id));
  if (!versions) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ versions });
});

router.get('/:cid/whiteboards/:id/versions/:version', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const version = Number(req.params.version);
  const earlier = Number.isSafeInteger(version) && version >= 1 ? await Whiteboards.version(at.channelId, String(req.params.id), version) : null;
  if (!earlier) return res.status(404).json({ error: 'No such version' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(earlier);
});

router.post('/:cid/whiteboards', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  if (!at.write) return res.status(403).json({ error: 'Missing permission: SEND_MESSAGES' });
  const body = bodyOf(req);
  const title = titleOf(body.title);
  const strokes = strokesOf(body.strokes);
  if (!title || !strokes) return res.status(400).json({ error: 'A title and strokes within the limits of a drawing session required' });
  return answer(res, await Whiteboards.create(at.channelId, title, strokes, at.userId), 201);
});

/** Who saved the board, or whoever may manage the channel's messages; the refusal is sent otherwise. */
async function mayChange(at: Place, id: string, res: Response): Promise<boolean> {
  const board = await Whiteboards.find(at.channelId, id);
  if (!board) { res.status(404).json({ error: 'Not found' }); return false; }
  if (board.createdBy !== at.userId && !at.manage) { res.status(403).json({ error: 'Missing permission: MANAGE_MESSAGES' }); return false; }
  return true;
}

router.put('/:cid/whiteboards/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const body = bodyOf(req);
  const title = titleOf(body.title);
  const from = Number.isSafeInteger(body.version) && (body.version as number) >= 1 ? body.version as number : null;
  const strokes = body.strokes === undefined ? null : strokesOf(body.strokes);
  if (!title || !from || (body.strokes !== undefined && !strokes)) return res.status(400).json({ error: 'A title, the version, and strokes within the limits when given, required' });
  const id = String(req.params.id);
  if (!await mayChange(at, id, res)) return;
  return answer(res, await Whiteboards.change(at.channelId, id, from, title, strokes));
});

router.delete('/:cid/whiteboards/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const id = String(req.params.id);
  if (!await mayChange(at, id, res)) return;
  if (!await Whiteboards.remove(at.channelId, id)) return res.status(404).json({ error: 'Not found' });
  return res.json({ ok: true });
});

export default router;
