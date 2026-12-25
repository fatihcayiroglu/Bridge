// P8-06 / X-P8-D — game SDK: grant management for the signed-in user (/api/v1/game-sdk) and the SDK API a game
// calls with its grant token (/api/v1/sdk). See lib/gameSdk.ts. Both answer 404 unless BRIDGE_GAME_SDK is on.
import express, { type NextFunction, type Request, type Response } from 'express';
import { Marketplace } from '../db/repositories/MarketplaceRepository';
import { authMiddleware } from '../middleware/auth';
import { limits, rateLimit } from '../middleware/rateLimit';
import { requireStepUp } from '../lib/stepUp';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import logger from '../lib/logger';
import { GameSdkGrants, type GameSdkGrantRow } from '../db/repositories/GameSdkGrantRepository';
import { authenticateSdkToken, createGrant, gameSdkEnabled, publicGrant, type SdkScope } from '../lib/gameSdk';
import { clearSdkActivity, setActivity } from '../lib/gameActivity';

const enabledOnly = (_req: Request, res: Response, next: NextFunction) => {
  if (!gameSdkEnabled()) return res.status(404).json({ error: 'Not found' });
  return next();
};
const unavailable = (res: Response, err: unknown) => {
  logger.warn({ errorType: err instanceof Error ? err.name : 'UnknownError', event: 'game_sdk.unavailable' }, 'Game SDK dependency unavailable');
  return res.status(503).set('Retry-After', '5').json({ error: 'Temporarily unavailable' });
};

// ── The user's own grants ────────────────────────────────────────────────────
/**
 * @openapi
 * /game-sdk/grants:
 *   get:
 *     tags: [GameSDK]
 *     summary: List the caller's active game grants (never tokens)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ grants }" }
 *       404: { description: Game SDK disabled }
 *   post:
 *     tags: [GameSDK]
 *     summary: Create a grant for one game; the token is returned once (requires a fresh account-security proof)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gameId, scopes, visibility, days]
 *             properties:
 *               gameId: { type: string }
 *               scopes: { type: array, items: { type: string, enum: ["presence:write", "voice:party"] } }
 *               visibility: { type: string, enum: [everyone, friends, hidden] }
 *               days: { type: integer, minimum: 1, maximum: 30 }
 *     responses:
 *       201: { description: "{ token, grant }" }
 *       400: { description: Invalid input }
 *       403: { description: STEP_UP_REQUIRED }
 *       409: { description: Too many active grants }
 * /game-sdk/grants/{id}:
 *   delete:
 *     tags: [GameSDK]
 *     summary: Revoke a grant; its token stops working immediately
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Revoked }
 *       404: { description: Not found }
 */
export const gameSdkGrantsRouter = express.Router();
gameSdkGrantsRouter.use(enabledOnly);

gameSdkGrantsRouter.get('/grants', authMiddleware, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const rows = await GameSdkGrants.listByUser(castAuthed(req).user.id, Date.now());
    return res.json({ grants: rows.map(publicGrant) });
  } catch (err) { return unavailable(res, err); }
});

gameSdkGrantsRouter.post('/grants', authMiddleware, limits.write(), requireStepUp('sdk.grant'), async (req: Request, res: Response) => {
  const { id: userId, v = 0 } = castAuthed(req).user;
  res.setHeader('Cache-Control', 'no-store');
  const body = (req.body ?? {}) as Record<string, unknown>;
  let result;
  try {
    // A game that staff stopped in the marketplace does not get in again by asking anew.
    if (typeof body.gameId === 'string' && await Marketplace.stopped(body.gameId)) return res.status(409).json({ error: 'This game was stopped', code: 'game_stopped' });
    result = await createGrant(userId, { gameId: body.gameId, scopes: body.scopes, visibility: body.visibility, days: body.days }, v);
  }
  catch (err) { return unavailable(res, err); }
  if (!result.ok) {
    if (result.code === 'too_many') return res.status(409).json({ error: 'Too many active game grants; revoke one first', code: result.code });
    if (result.code === 'no_user') return res.status(404).json({ error: 'User not found' });
    if (result.code === 'stale_session') return res.status(401).json({ error: 'Session revoked. Please log in again.' });
    return res.status(400).json({ error: 'Invalid grant', code: result.code });
  }
  logger.info({ userId, grantId: result.grant._id, gameId: result.grant.gameId, scopes: result.grant.scopes, event: 'game_sdk.grant.created' }, 'Game SDK grant created.');
  return res.status(201).json({ token: result.token, grant: publicGrant(result.grant) });
});

gameSdkGrantsRouter.delete('/grants/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  try {
    const removed = await GameSdkGrants.revoke(userId, String(req.params.id ?? ''));
    if (!removed) return res.status(404).json({ error: 'Grant not found' });
    await clearSdkActivity(removed).catch((err) => logger.warn({ err, event: 'game_sdk.presence_clear_failed' }, 'Revoked grant presence could not be removed from the cache'));
    logger.info({ userId, grantId: removed._id, event: 'game_sdk.grant.revoked' }, 'Game SDK grant revoked.');
    return res.json({ ok: true });
  } catch (err) { return unavailable(res, err); }
});

// ── The SDK API (called by a game with its grant token) ──────────────────────
type SdkRequest = Request & { sdkGrant: GameSdkGrantRow };
const sdkAccountLimit = rateLimit(30, 60_000, 'game-sdk', { mode: 'user', identify: req => (req as SdkRequest).sdkGrant.userId });

function sdkAuth(scope: SdkScope | null) {
  return async (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    let grant: GameSdkGrantRow | null;
    try { grant = token ? await authenticateSdkToken(token) : null; }
    catch (err) { return unavailable(res, err); }
    if (!grant) return res.status(401).json({ error: 'Invalid or expired game token' });
    if (scope && !grant.scopes.includes(scope)) return res.status(403).json({ error: `This grant does not include ${scope}` });
    (req as SdkRequest).sdkGrant = grant;
    return sdkAccountLimit(req, res, () => {
      void GameSdkGrants.touch(grant._id, Date.now()).catch(() => {});
      next();
    });
  };
}

/**
 * @openapi
 * /sdk/me:
 *   get:
 *     tags: [GameSDK]
 *     summary: The grant behind this game token
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ grant }" }
 *       401: { description: Invalid or expired game token }
 * /sdk/presence:
 *   put:
 *     tags: [GameSDK]
 *     summary: Set what the player is doing in this game (scope presence:write)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [state]
 *             properties:
 *               state: { type: string, maxLength: 64 }
 *               detail: { type: string, maxLength: 64 }
 *               partyId: { type: string }
 *               partySize: { type: integer }
 *               partyMax: { type: integer }
 *               startedAt: { type: integer }
 *     responses:
 *       200: { description: Stored }
 *       400: { description: Invalid presence }
 *       403: { description: Scope not granted }
 *       429: { description: Updated too often }
 *   delete:
 *     tags: [GameSDK]
 *     summary: Clear this game's presence (scope presence:write)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Cleared }
 * /sdk/voice:
 *   get:
 *     tags: [GameSDK]
 *     summary: Whether the player is in a Bridge voice channel (scope voice:party; counts only, no other people)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ inVoice, channelId, participants }" }
 */
export const sdkRouter = express.Router();
sdkRouter.use(enabledOnly, limits.api());

sdkRouter.get('/me', sdkAuth(null), (req: Request, res: Response) => res.json({ grant: publicGrant((req as SdkRequest).sdkGrant) }));

sdkRouter.put('/presence', sdkAuth('presence:write'), async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let result;
  try {
    result = await GameSdkGrants.withActivePresenceGrant((req as SdkRequest).sdkGrant, (grant, now) => {
      const presence = { gameId: grant.gameId, state: body.state, detail: body.detail, partyId: body.partyId, partySize: body.partySize, partyMax: body.partyMax, startedAt: body.startedAt };
      return setActivity(grant.userId, presence, grant.visibility, now, 'game', grant);
    });
  } catch (err) { return unavailable(res, err); }
  if (!result) return res.status(401).json({ error: 'Invalid or expired game token' });
  if (!result.ok) {
    if (result.code === 'rate_limited') return res.status(429).set('Retry-After', '5').json({ error: 'Presence updated too often' });
    return res.status(400).json({ error: 'Invalid presence', reason: result.reason });
  }
  return res.json({ ok: true });
});

sdkRouter.delete('/presence', sdkAuth('presence:write'), async (req: Request, res: Response) => {
  try { await clearSdkActivity((req as SdkRequest).sdkGrant); }
  catch (err) { return unavailable(res, err); }
  return res.json({ ok: true });
});

type RemoteSocketLike = { rooms: Set<string> | string[] };
type IoLike = { in(room: string): { fetchSockets(): Promise<RemoteSocketLike[]> } };

/** The player's own voice channel (any of their connections, on any node) and how many accounts are in it. */
export async function voiceStateFor(io: IoLike, userId: string): Promise<{ inVoice: boolean; channelId: string | null; participants: number }> {
  const mine = await io.in(`user:${userId}`).fetchSockets();
  const room = mine.flatMap((s) => [...s.rooms]).find((r) => r.startsWith('voice:'));
  if (!room) return { inVoice: false, channelId: null, participants: 0 };
  const members = await io.in(room).fetchSockets();
  const accounts = new Set(members.flatMap((s) => [...s.rooms].filter((r) => r.startsWith('user:'))));
  if (!accounts.has(`user:${userId}`)) return { inVoice: false, channelId: null, participants: 0 };
  return { inVoice: true, channelId: room.slice('voice:'.length), participants: accounts.size };
}

sdkRouter.get('/voice', sdkAuth('voice:party'), async (req: Request, res: Response) => {
  const io = req.app.get('io') as IoLike | undefined;
  if (!io) return res.status(503).json({ error: 'Voice state unavailable' });
  try { return res.json(await voiceStateFor(io, (req as SdkRequest).sdkGrant.userId)); }
  catch (err) { return unavailable(res, err); }
});
