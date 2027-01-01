// server/routes/dashboards.ts — dashboards of a community (D10-20-07; lib/dashboards.ts).
//
// GET    /api/servers/:sid/dashboards
// POST   /api/servers/:sid/dashboards        { name, tiles }
// PUT    /api/servers/:sid/dashboards/:id    { name, tiles, version }
// DELETE /api/servers/:sid/dashboards/:id
//
// Who may see the figures of a community (MANAGE_SERVER, routes/stats.ts) puts its dashboards together. A tile only
// names what it shows: the figures are read when it is looked at, with the rights of whoever looks.

/**
 * @openapi
 * /servers/{sid}/dashboards:
 *   get:
 *     tags: [Stats]
 *     summary: The community's dashboards, by name
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The dashboards with their names, tiles and versions' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *   post:
 *     tags: [Stats]
 *     summary: Make a dashboard
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: 'The dashboard' }
 *       400: { description: 'A name and tiles of this community required' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       409: { description: 'FULL, or NAME_TAKEN' }
 * /servers/{sid}/dashboards/{id}:
 *   put:
 *     tags: [Stats]
 *     summary: Change a dashboard made from a known version
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The dashboard' }
 *       400: { description: 'A name, tiles of this community and the version required' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'Not found' }
 *       409: { description: 'CHANGED (with what is there now), or NAME_TAKEN' }
 *   delete:
 *     tags: [Stats]
 *     summary: Remove a dashboard
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Removed' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'Not found' }
 * /servers/{sid}/dashboards/{id}/versions:
 *   get:
 *     tags: [Stats]
 *     summary: The earlier versions of a dashboard, the newest first (at most 20)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Each version, its name, how many tiles it had and when it was made' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'Not found' }
 * /servers/{sid}/dashboards/{id}/versions/{version}:
 *   get:
 *     tags: [Stats]
 *     summary: One earlier version of a dashboard, to be brought back by saving it again
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *       - { name: version, in: path, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: 'The version' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'No such version' }
 */

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Channels, Members } from '../db/repositories';
import { Dashboards, type Saved } from '../db/repositories/DashboardRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { channelsOf, nameOf, tilesOf } from '../lib/dashboards';

const router = express.Router();

/** The community of a manager, or the refusal is sent already. */
async function requireDashboardManager(req: Request, res: Response): Promise<string | null> {
  const userId = castAuthed(req).user.id;
  const serverId = String(req.params.sid ?? '');
  const member = await Members.findOne(userId, serverId);
  const perms = member ? await resolvePermissions(userId, serverId, null).catch(() => 0) : 0;
  if (!member || !hasPermission(perms, PERMS.MANAGE_SERVER)) { res.status(403).json({ error: 'Missing permission: MANAGE_SERVER' }); return null; }
  return serverId;
}

/** The name and the tiles of a body, every channel of them of this community; null when they cannot be. */
async function wordsOf(serverId: string, body: Record<string, unknown>) {
  const name = nameOf(body.name);
  const tiles = tilesOf(body.tiles);
  if (!name || !tiles) return null;
  const named = channelsOf(tiles);
  if (named.length) {
    const ours = new Set((await Channels.findByServer(serverId)).map((c: { _id: string }) => c._id));
    if (named.some((id) => !ours.has(id))) return null;
  }
  return { name, tiles };
}

function answer(res: Response, saved: Saved, status = 200) {
  if (saved.ok) return res.status(status).json(saved.value);
  if (saved.why === 'changed') return res.status(409).json({ error: 'Changed meanwhile', code: 'CHANGED', current: saved.value });
  if (saved.why === 'full') return res.status(409).json({ error: 'There is no room for more', code: 'FULL' });
  if (saved.why === 'name_taken') return res.status(409).json({ error: 'There is a dashboard with this name', code: 'NAME_TAKEN' });
  return res.status(404).json({ error: 'Not found' });
}
const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {});

router.get('/:sid/dashboards', authMiddleware, async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ dashboards: await Dashboards.list(serverId) });
});

router.post('/:sid/dashboards', authMiddleware, limits.write(), async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  const words = await wordsOf(serverId, bodyOf(req));
  if (!words) return res.status(400).json({ error: 'A name and tiles of this community required' });
  return answer(res, await Dashboards.create(serverId, words.name, words.tiles), 201);
});

router.put('/:sid/dashboards/:id', authMiddleware, limits.write(), async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  const body = bodyOf(req);
  const words = await wordsOf(serverId, body);
  const from = Number.isSafeInteger(body.version) && (body.version as number) >= 1 ? body.version as number : null;
  if (!words || !from) return res.status(400).json({ error: 'A name, tiles of this community and the version it was made from required' });
  return answer(res, await Dashboards.change(serverId, String(req.params.id), from, words.name, words.tiles));
});

router.delete('/:sid/dashboards/:id', authMiddleware, limits.write(), async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  if (!await Dashboards.remove(serverId, String(req.params.id))) return res.status(404).json({ error: 'Not found' });
  return res.json({ ok: true });
});

router.get('/:sid/dashboards/:id/versions', authMiddleware, async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  const versions = await Dashboards.versions(serverId, String(req.params.id));
  if (!versions) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ versions });
});

router.get('/:sid/dashboards/:id/versions/:version', authMiddleware, async (req, res) => {
  const serverId = await requireDashboardManager(req, res);
  if (!serverId) return;
  const version = Number(req.params.version);
  const earlier = Number.isSafeInteger(version) && version >= 1 ? await Dashboards.version(serverId, String(req.params.id), version) : null;
  if (!earlier) return res.status(404).json({ error: 'No such version' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(earlier);
});

export default router;
