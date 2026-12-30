// server/routes/channelPlaylists.ts — playlists shared to a channel (D10-21-04).
//
/**
 * @openapi
 * /channels/{cid}/playlists:
 *   get: { tags: [Channels], summary: Playlists shared to a channel, responses: { '200': { description: Playlists } } }
 * /channels/{cid}/playlists/{id}:
 *   put: { tags: [Channels], summary: Share one of the caller's playlists to the channel, responses: { '200': { description: Shared }, '404': { description: Not found } } }
 *   delete: { tags: [Channels], summary: Take a playlist out of the channel (its owner or a moderator), responses: { '204': { description: Taken out } } }
 */
// Whoever may read the channel reads the playlists shared to it; their words pass the rules of the channel as a
// message's would, and a playlist shows only while its owner is in the community. Its owner or someone who manages
// messages takes it out; it stays its owner's.
import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { MediaLibrary, type MediaCollection } from '../db/repositories/MediaLibraryRepository';
import { wordsIn } from '../lib/mediaLibrary';
import { hasPermission, PERMS } from '../lib/permissions';
import { placeOf, wordsAllowed } from './channelPages';

const shown = (c: MediaCollection) => ({ id: c.id, kind: c.kind, name: c.name, items: c.items, channelId: c.channelId, revision: c.revision, createdAt: c.createdAt, updatedAt: c.updatedAt });
const announce = (req: Request, channelId: string, id: string): void => {
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${channelId}`).emit('channel:pages', { channelId, kind: 'playlist', id });
};

const router = express.Router();

router.get('/:cid/playlists', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const lists = await MediaLibrary.sharedTo(at.channelId, at.serverId);
  res.json({
    playlists: lists.map((c) => ({ ...shown(c), ownerId: c.userId, ownerName: c.ownerName, mine: c.userId === at.userId })),
    moderate: hasPermission(at.perms, PERMS.MANAGE_MESSAGES),
  });
});

router.put('/:cid/playlists/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const mine = await MediaLibrary.get(at.userId, String(req.params.id));
  if (!mine || mine.kind !== 'playlist') return res.status(404).json({ error: 'Not found' });
  if (!await wordsAllowed(req, res, at, wordsIn(mine.name, mine.items), false)) return;
  const shared = await MediaLibrary.share(at.userId, mine.id, at.channelId);
  if (!shared) return res.status(404).json({ error: 'Not found' });
  if (mine.channelId && mine.channelId !== at.channelId) announce(req, mine.channelId, mine.id);
  announce(req, at.channelId, mine.id);
  return res.json(shown(shared));
});

router.delete('/:cid/playlists/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const id = String(req.params.id);
  const mine = await MediaLibrary.get(at.userId, id);
  let done = false;
  if (mine && mine.channelId === at.channelId) done = Boolean(await MediaLibrary.share(at.userId, id, null));
  else if (hasPermission(at.perms, PERMS.MANAGE_MESSAGES)) done = await MediaLibrary.unshareFrom(at.channelId, id);
  else if (!mine) return res.status(403).json({ error: 'Only its owner or a moderator' });
  if (!done) return res.status(404).json({ error: 'Not found' });
  announce(req, at.channelId, id);
  return res.status(204).end();
});

export default router;
