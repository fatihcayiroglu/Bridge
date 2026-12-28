/**
 * @openapi
 * /servers/{sid}/workspace/search:
 *   get: { tags: [Pages], summary: 'Pages of a community by words and tag, in the channels the caller may read', responses: { '200': { description: 'Pages with the channel and a snippet' }, '400': { description: 'A search that cannot be' }, '403': { description: Not a member }, '503': { description: 'Which channels may be read cannot be checked now' } } }
 * /servers/{sid}/workspace/files:
 *   get: { tags: [Pages], summary: 'Files sent in the channels of a community that the caller may read, the newest first', responses: { '200': { description: Files }, '403': { description: Not a member }, '503': { description: 'Which channels may be read cannot be checked now' } } }
 */
// server/routes/workspace.ts — Bridge Workspace across a community (D10-11-08, D10-11-15, D10-12-13).
//
// What may be found is what may be read: only channels where the person may view and read the history, that are live
// (not expired), and whose messages are not encrypted. Every request asks again; nothing is kept in an index of its own.
import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { ChannelPages, Channels, Members } from '../db/repositories';
import { pool } from '../db/postgres/pool';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { getChannelKeyPackage } from '../lib/channelE2EE';
import { ChannelAvailabilityUnverifiable, liveReadableChannelIds } from '../lib/channelLiveReadSet';
import { searchOf } from './channelPages';
import logger from '../lib/logger';

const router = express.Router();
export const FILES_MAX = 100;

/** The channels of the community this person may read now, or null after answering the request. */
async function readable(req: Request, res: Response): Promise<{ serverId: string; ids: string[]; names: Map<string, string> } | null> {
  const userId = castAuthed(req).user.id;
  const serverId = String(req.params.sid ?? '');
  if (!await Members.findOne(userId, serverId)) { res.status(403).json({ error: 'Not a member' }); return null; }
  const channels = await Channels.findByServer(serverId) as Array<{ _id: string; name?: string; type?: string }>;
  const text = channels.filter((c) => c.type !== 'voice' && c.type !== 'category');
  let live: Set<string>;
  try {
    live = await liveReadableChannelIds(userId, serverId, text.map((c) => String(c._id)));
  } catch (err) {
    if (err instanceof ChannelAvailabilityUnverifiable) { res.status(503).json({ error: 'Not available just now' }); return null; }
    throw err;
  }
  const ids: string[] = [];
  for (const c of text) {
    const id = String(c._id);
    if (live.has(id) && !await getChannelKeyPackage(id)) ids.push(id);
  }
  return { serverId, ids, names: new Map(text.map((c) => [String(c._id), String(c.name ?? '')])) };
}

router.get('/:sid/workspace/search', authMiddleware, limits.search(), async (req: Request, res: Response) => {
  const asked = searchOf(req.query as Record<string, unknown>);
  if (!asked || (!asked.q && !asked.tag)) return res.status(400).json({ error: 'q of up to 100 characters, or one tag' });
  const place = await readable(req, res);
  if (!place) return;
  const pages = await ChannelPages.search(place.ids, asked.q, asked.tag, 50);
  res.json({ pages: pages.map((p) => ({ ...p, channelName: place.names.get(p.channelId) ?? '' })) });
});

router.get('/:sid/workspace/files', authMiddleware, async (req: Request, res: Response) => {
  const place = await readable(req, res);
  if (!place) return;
  if (!place.ids.length) return res.json({ files: [] });
  try {
    const before = Number(req.query.before);
    const { rows } = await pool.query(
      `SELECT _id, "channelId", "fileUrl", "fileName", "fileType", "userId", "displayName", "createdAt" FROM messages
       WHERE "channelId" = ANY($1) AND "serverId" = $2 AND "fileUrl" IS NOT NULL AND "deletedAt" IS NULL
         AND ($3::bigint IS NULL OR "createdAt" < $3)
       ORDER BY "createdAt" DESC, _id DESC LIMIT $4`,
      [place.ids, place.serverId, Number.isSafeInteger(before) && before > 0 ? before : null, FILES_MAX]);
    res.json({
      files: rows.map((r) => ({
        messageId: String(r._id), channelId: String(r.channelId), channelName: place.names.get(String(r.channelId)) ?? '',
        url: String(r.fileUrl), name: String(r.fileName ?? ''), type: String(r.fileType ?? ''),
        from: String(r.displayName ?? ''), at: Number(r.createdAt),
      })),
    });
  } catch (err) {
    logger.error({ err, event: 'workspace.files_failed' }, 'The files of a community could not be listed');
    res.status(503).json({ error: 'Not available just now' });
  }
});

export default router;
