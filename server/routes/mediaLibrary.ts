// server/routes/mediaLibrary.ts — a person's own playlists, albums and play history (D10-21-05/06/08); the playlists
// shared to a channel are in routes/channelPlaylists.ts.
//
/**
 * @openapi
 * /account/media/collections:
 *   get: { tags: [Account], summary: The caller's playlists and albums, responses: { '200': { description: Collections } } }
 *   post: { tags: [Account], summary: Make a playlist or an album, responses: { '201': { description: The collection }, '400': { description: A part that cannot be }, '409': { description: Too many } } }
 * /account/media/collections/{id}:
 *   get: { tags: [Account], summary: One of the caller's collections, responses: { '200': { description: The collection }, '404': { description: Not found } } }
 *   put: { tags: [Account], summary: Rename or change the items, from the revision read, responses: { '200': { description: The collection }, '409': { description: Changed on another device } } }
 *   delete: { tags: [Account], summary: Remove a collection, responses: { '204': { description: Removed } } }
 * /account/media/history:
 *   get: { tags: [Account], summary: Whether the caller keeps a play history, and what it holds, responses: { '200': { description: The setting and the lines } } }
 *   put: { tags: [Account], summary: Turn the play history on or off (off clears it), responses: { '200': { description: The setting } } }
 *   delete: { tags: [Account], summary: Clear the play history, responses: { '204': { description: Cleared } } }
 */
// Bridge keeps links only. Nothing is downloaded or played around a provider's own player, so a provider's rules and a
// work's rights stay where they are. A playlist shared to a channel is read by whoever may read the channel, and its
// words pass the rules of the channel as a message's would; it shows only while its owner is in the community.
import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { MediaLibrary, type MediaCollection } from '../db/repositories/MediaLibraryRepository';
import { itemsOf, kindOf, nameOf, wordsIn } from '../lib/mediaLibrary';
import { placeOf, wordsAllowed } from './channelPages';

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
const shown = (c: MediaCollection) => ({ id: c.id, kind: c.kind, name: c.name, items: c.items, channelId: c.channelId, revision: c.revision, createdAt: c.createdAt, updatedAt: c.updatedAt });
const announce = (req: Request, channelId: string, id: string): void => {
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${channelId}`).emit('channel:pages', { channelId, kind: 'playlist', id });
};

const router = express.Router();

router.get('/collections', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  res.json({ collections: (await MediaLibrary.list(castAuthed(req).user.id)).map(shown) });
});

router.post('/collections', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const body = bodyOf(req);
  const kind = kindOf(body.kind); const name = nameOf(body.name);
  if (!kind || !name) return res.status(400).json({ error: 'kind (playlist or album) and a name of up to 80 characters', code: 'INVALID' });
  const items = itemsOf(body.items ?? []);
  if ('bad' in items) return res.status(400).json({ error: 'At most 200 items, each an http(s) link or a file of Bridge', code: 'ITEM_INVALID', at: items.bad });
  const made = await MediaLibrary.create(castAuthed(req).user.id, kind, name, items);
  if (!made.ok) return res.status(409).json({ error: 'At most 100 collections', code: 'FULL' });
  return res.status(201).json(shown(made.value));
});

router.get('/collections/:id', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const found = await MediaLibrary.get(castAuthed(req).user.id, String(req.params.id));
  return found ? res.json(shown(found)) : res.status(404).json({ error: 'Not found' });
});

router.put('/collections/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id; const id = String(req.params.id);
  const body = bodyOf(req);
  const before = await MediaLibrary.get(userId, id);
  if (!before) return res.status(404).json({ error: 'Not found' });
  const name = body.name === undefined ? before.name : nameOf(body.name);
  const from = Number(body.revision);
  if (!name || !Number.isInteger(from) || from < 1) return res.status(400).json({ error: 'a name and the revision it was read at', code: 'INVALID' });
  const items = body.items === undefined ? before.items : itemsOf(body.items, before.items);
  if ('bad' in items) return res.status(400).json({ error: 'At most 200 items, each an http(s) link or a file of Bridge', code: 'ITEM_INVALID', at: items.bad });
  if (before.channelId) {
    // The words stay in the channel they were shared to, so they keep passing its rules. Where the owner may no longer
    // read that channel, the playlist leaves it and stays theirs.
    const at = await placeOfChannel(req, before.channelId);
    if (!at) await MediaLibrary.share(userId, id, null);
    else if (!await wordsAllowed(req, res, at, wordsIn(name, items), false)) return;
  }
  const changed = await MediaLibrary.change(userId, id, from, name, items);
  if (!changed.ok) {
    return changed.why === 'changed' ? res.status(409).json({ error: 'Changed on another device', code: 'CHANGED', current: changed.current && shown(changed.current) }) : res.status(404).json({ error: 'Not found' });
  }
  if (changed.value.channelId) announce(req, changed.value.channelId, id);
  return res.json(shown(changed.value));
});

router.delete('/collections/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id; const id = String(req.params.id);
  const before = await MediaLibrary.get(userId, id);
  if (!before || !await MediaLibrary.remove(userId, id)) return res.status(404).json({ error: 'Not found' });
  if (before.channelId) announce(req, before.channelId, id);
  return res.status(204).end();
});

router.get('/history', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const on = await MediaLibrary.historyOn(userId);
  res.json({ on, lines: on ? await MediaLibrary.history(userId) : [] });
});

router.put('/history', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const on = bodyOf(req).on;
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'on must be true or false', code: 'INVALID' });
  await MediaLibrary.setHistory(castAuthed(req).user.id, on);
  res.json({ on });
});

router.delete('/history', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  await MediaLibrary.clearHistory(castAuthed(req).user.id);
  res.status(204).end();
});


/** The same check as a channel route's, for a channel the request does not name in its path; it answers nothing. */
async function placeOfChannel(req: Request, channelId: string) {
  const quiet = { status() { return quiet; }, json() { return quiet; }, end() { return quiet; }, setHeader() { return quiet; } } as unknown as Response;
  const saved = req.params.cid;
  (req.params as Record<string, string>).cid = channelId;
  try { return await placeOf(req, quiet, 'read'); } finally { (req.params as Record<string, unknown>).cid = saved; }
}

export default router;
