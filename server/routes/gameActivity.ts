/**
 * @openapi
 * /game-activity/me:
 *   get:
 *     tags: [Users]
 *     summary: The caller's own game activity (or null)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ activity: { presence, visibility, updatedAt } | null }" }
 *   put:
 *     tags: [Users]
 *     summary: Set the caller's game activity ("Playing X") with a visibility choice
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [presence, visibility]
 *             properties:
 *               presence: { type: object, description: "gameId, state, detail?, startedAt?" }
 *               visibility: { type: string, enum: [everyone, friends, hidden] }
 *     responses:
 *       200: { description: Stored }
 *       400: { description: Invalid presence or visibility }
 *       429: { description: Updated too often }
 *       503: { description: Presence store unavailable }
 *   delete:
 *     tags: [Users]
 *     summary: Clear the caller's game activity
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Cleared }
 * /game-activity/lookup:
 *   post:
 *     tags: [Users]
 *     summary: Game activities the caller may see for up to 100 user ids (hidden and absent look the same)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ activities: { [userId]: { gameId, state, detail, startedAt } } }" }
 *       400: { description: userIds must be an array of 1..100 ids }
 */
// X-P8-D / P8-06 — game activity presence (lib/gameActivity.ts). No external game SDK: the user sets it.
import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import logger from '../lib/logger';
import { Members, Social } from '../db/repositories';
import { isDmBlocked } from '../lib/dmAccessPolicy';
import { isPresenceVisible } from '../lib/presenceCache';
import { clearActivity, getOwnActivity, lookupActivities, MAX_LOOKUP, setActivity, type RelationSources } from '../lib/gameActivity';
import { isListeningSource, listeningSources, MANUAL_SOURCE } from '../lib/listeningProviders';

export const relationSources: RelationSources = {
  isBlocked: (a, b) => isDmBlocked(a, b),
  isFriend: async (a, b) => (await Social.findFriendship(a, b) as { status?: string } | null)?.status === 'accepted',
  serverIds: async (userId) => ((await Members.findByUser(userId)) as Array<{ serverId?: unknown }>).map((m) => String(m.serverId ?? '')).filter(Boolean),
  presenceVisible: (userId) => isPresenceVisible(userId),
};

const router = express.Router();
const unavailable = (res: Response, err: unknown) => {
  logger.warn({ err, event: 'game_activity.store_unavailable' }, 'Game activity store unavailable');
  return res.status(503).set('Retry-After', '5').json({ error: 'Presence store temporarily unavailable' });
};

router.get('/me', authMiddleware, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try { return res.json({ activity: await getOwnActivity(castAuthed(req).user.id) }); }
  catch (err) { return unavailable(res, err); }
});

router.put('/me', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { presence?: unknown; visibility?: unknown };
  let result;
  try { result = await setActivity(castAuthed(req).user.id, body.presence, body.visibility); }
  catch (err) { return unavailable(res, err); }
  if (!result.ok) {
    if (result.code === 'rate_limited') return res.status(429).set('Retry-After', '5').json({ error: 'Game activity updated too often' });
    return res.status(400).json({ error: result.code === 'bad_visibility' ? 'visibility must be everyone, friends or hidden' : 'Invalid game activity', reason: result.reason });
  }
  return res.json({ activity: result.activity });
});

router.delete('/me', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  try { await clearActivity(castAuthed(req).user.id); }
  catch (err) { return unavailable(res, err); }
  return res.json({ ok: true });
});

router.post('/lookup', authMiddleware, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const ids = (req.body as { userIds?: unknown } | undefined)?.userIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_LOOKUP || !ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    return res.status(400).json({ error: `userIds must be an array of 1..${MAX_LOOKUP} ids` });
  }
  const viewer = castAuthed(req).user.id;
  // P10-04: "listening" is a separate kind under the same per-viewer rules; the response keeps its old field.
  const [activities, listening] = await Promise.all([
    lookupActivities(viewer, ids as string[], relationSources),
    lookupActivities(viewer, ids as string[], relationSources, 'listening'),
  ]);
  return res.json({ activities, listening });
});

// ── P10-04 / X-P10-G: music presence ("Listening to …"), user-entered, interface-only providers ──────────────
/**
 * @openapi
 * /game-activity/listening/me:
 *   get:
 *     tags: [GameActivity]
 *     summary: Own "listening" presence (music metadata only; no media is streamed)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ activity, sources }" }
 *       503: { description: Presence store unavailable }
 *   put:
 *     tags: [GameActivity]
 *     summary: Set "listening" presence with a visibility (everyone, friends, hidden)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [listening, visibility]
 *             properties:
 *               listening: { type: object, required: [track], properties: { track: { type: string, maxLength: 64 }, artist: { type: string, maxLength: 64 }, source: { type: string } } }
 *               visibility: { type: string, enum: [everyone, friends, hidden] }
 *     responses:
 *       200: { description: The stored activity }
 *       400: { description: Invalid text, visibility or unknown/unlicensed source }
 *       429: { description: Updated too often }
 *       503: { description: Presence store unavailable }
 *   delete:
 *     tags: [GameActivity]
 *     summary: Clear "listening" presence
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Cleared }
 *       503: { description: Presence store unavailable }
 */
router.get('/listening/me', authMiddleware, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try { return res.json({ activity: await getOwnActivity(castAuthed(req).user.id, 'listening'), sources: listeningSources() }); }
  catch (err) { return unavailable(res, err); }
});

router.put('/listening/me', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { listening?: unknown; visibility?: unknown };
  const l = body.listening as { track?: unknown; artist?: unknown; source?: unknown } | null | undefined;
  if (!l || typeof l !== 'object' || Array.isArray(l)) return res.status(400).json({ error: 'Invalid listening activity' });
  const source = l.source === undefined ? MANUAL_SOURCE : l.source;
  if (!isListeningSource(source)) return res.status(400).json({ error: 'Unknown or unlicensed listening source' });
  let result;
  // Stored with the same validator as game activity: source id → gameId, track → state, artist → detail.
  try { result = await setActivity(castAuthed(req).user.id, { gameId: source, state: l.track, detail: l.artist }, body.visibility, Date.now(), 'listening'); }
  catch (err) { return unavailable(res, err); }
  if (!result.ok) {
    if (result.code === 'rate_limited') return res.status(429).set('Retry-After', '5').json({ error: 'Listening activity updated too often' });
    return res.status(400).json({ error: result.code === 'bad_visibility' ? 'visibility must be everyone, friends or hidden' : 'Invalid listening activity', reason: result.reason });
  }
  return res.json({ activity: result.activity });
});

router.delete('/listening/me', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  try { await clearActivity(castAuthed(req).user.id, 'listening'); }
  catch (err) { return unavailable(res, err); }
  return res.json({ ok: true });
});

export default router;
