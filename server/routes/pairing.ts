// server/routes/pairing.ts — a new device signs in with the help of one that is signed in; the rules are in lib/devicePairing.ts.
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { Users } from '../db/repositories';
import { clientLabel, newSession, noteSignIn, noteWarning } from '../lib/accountSessions';
import type { Account } from '../lib/accountEmail';
import { setRefreshCookie } from '../lib/authCookies';
import { answerPairing, beginPairing, cancelPairing, collectPairing, lookAtPairing, networkOf, PAIRING_SECONDS, requestOf, tidyCode } from '../lib/devicePairing';
import { getClientIp } from '../lib/clientIp';
import logger from '../lib/logger';
import { setMediaCookie } from '../lib/mediaCookie';
import { requireStepUp } from '../lib/stepUp';
import { parseTokenVersion } from '../lib/tokenVersion';
import { sanitizeOwnUser } from '../lib/userUtils';
import { authMiddleware, castAuthed, makeRefreshToken, makeToken } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';

const router = express.Router();

/** Nothing here may be kept, and without the shared store nobody is let in. */
const careful = (work: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  try { await work(req, res); } catch (err) {
    logger.error({ err, event: 'auth.pairing.failed' }, 'Pairing a device failed');
    if (!res.headersSent) res.status(503).json({ error: 'Pairing is not available right now', code: 'PAIRING_UNAVAILABLE' });
  }
};
const gone = (res: Response): Response => res.status(410).json({ error: 'This code is not valid any more', code: 'PAIRING_OVER' });

/** The squares of a QR code, row by row: each client draws them itself, the web one without a picture from elsewhere. */
async function squares(text: string): Promise<string[]> {
  const { create } = await import('qrcode');
  const { modules: { size, data } } = create(text, { errorCorrectionLevel: 'M' });
  return Array.from({ length: size }, (_, y) => Array.from(data.slice(y * size, (y + 1) * size), (dark) => (dark ? '1' : '0')).join(''));
}

/**
 * @openapi
 * /pair/begin:
 *   post:
 *     tags: [Auth]
 *     summary: A new device asks to be signed in by another one; `previous` is the secret of a code it gives up for this one
 *     security: []
 *     responses:
 *       200: { description: "{ secret, code, link, rows, seconds }" }
 */
router.post('/begin', limits.pairBegin(), careful(async (req, res) => {
  await cancelPairing((req.body as { previous?: unknown } | undefined)?.previous);
  const { secret, code } = await beginPairing(clientLabel(req.headers['user-agent']), networkOf(getClientIp(req)));
  // After the `#`: it is never sent to a server, so it stands in no log.
  const link = `${(process.env.INSTANCE_URL || 'http://localhost:3001').replace(/\/+$/, '')}/#pair=${code}`;
  res.json({ secret, code, link, rows: await squares(link), seconds: PAIRING_SECONDS });
}));

/**
 * @openapi
 * /pair/collect:
 *   post:
 *     tags: [Auth]
 *     summary: The new device asks whether it was allowed; if so it gets a session of its own, once
 *     security: []
 *     responses:
 *       200: { description: Signed in }
 *       202: { description: "{ waiting, seconds }: nobody has answered yet, and how long the code is still valid" }
 *       403: { description: Refused on the other device }
 *       410: { description: Too late, or collected before }
 */
router.post('/collect', limits.pairCollect(), careful(async (req, res) => {
  const found = await collectPairing((req.body as { secret?: unknown } | undefined)?.secret);
  if (found.state === 'waiting') return res.status(202).json({ waiting: true, seconds: found.seconds });
  if (found.state === 'refused') return res.status(403).json({ error: 'Refused on the other device', code: 'PAIRING_REFUSED' });
  if (found.state !== 'allowed') return gone(res);
  const { user } = found;
  const session = newSession(req);
  const token = makeToken(user, session.sid);
  const refreshToken = await makeRefreshToken(user, session);
  await noteSignIn(req, user as Account, session.client);
  // Whoever has this account open sees it at once, also where the device was known before.
  await noteWarning(user._id, 'device_paired', session.client);
  setRefreshCookie(res, refreshToken);
  setMediaCookie(res, user, session.sid);
  // No proof for protected actions goes with it: nobody has proved anything on this device yet.
  return res.json({ token, user: sanitizeOwnUser(user) });
}));

/**
 * @openapi
 * /pair/cancel:
 *   post:
 *     tags: [Auth]
 *     summary: The new device gives up; its code is worth nothing from now on
 *     security: []
 *     responses:
 *       200: { description: Said also when there was nothing to give up }
 */
router.post('/cancel', limits.pairCollect(), careful(async (req, res) => {
  await cancelPairing((req.body as { secret?: unknown } | undefined)?.secret);
  return res.json({ ok: true });
}));

/**
 * @openapi
 * /pair/look:
 *   post:
 *     tags: [Auth]
 *     summary: Which device asks with this code
 *     responses:
 *       200: { description: "{ client, askedAt, request, otherNetwork }" }
 *       410: { description: No such code, or no longer }
 */
router.post('/look', authMiddleware, limits.pairAnswer(), careful(async (req, res) => {
  const code = tidyCode((req.body as { code?: unknown } | undefined)?.code);
  const asking = code && await lookAtPairing(code);
  if (!asking) return gone(res);
  // Only the warning is worth saying: behind some proxies everybody seems to be in one network.
  return res.json({ client: asking.client, askedAt: asking.askedAt, request: requestOf(asking), otherNetwork: asking.network !== networkOf(getClientIp(req)) });
}));

/**
 * @openapi
 * /pair/allow:
 *   post:
 *     tags: [Auth]
 *     summary: Let the device with this code into the account; needs a fresh proof and the `request` that /pair/look named
 *     responses:
 *       200: { description: It will be signed in }
 *       403: { description: STEP_UP_REQUIRED }
 *       410: { description: No such code, or no longer }
 */
router.post('/allow', authMiddleware, limits.pairAnswer(), requireStepUp('device.pair'), careful(async (req, res) => {
  const code = tidyCode((req.body as { code?: unknown } | undefined)?.code);
  const { id, sid } = castAuthed(req).user as { id: string; sid?: string };
  const user = code && await Users.findById(id);
  if (!code || !user) return gone(res);
  const asking = await answerPairing(code, { allowed: true, userId: id, tokenVersion: parseTokenVersion(user.tokenVersion), ...(sid && { sid }) }, (req.body as { request?: unknown }).request);
  return asking ? res.json({ ok: true, client: asking.client }) : gone(res);
}));

/**
 * @openapi
 * /pair/refuse:
 *   post:
 *     tags: [Auth]
 *     summary: Refuse the device with this code
 *     responses:
 *       200: { description: Its code is worth nothing now }
 */
router.post('/refuse', authMiddleware, limits.pairAnswer(), careful(async (req, res) => {
  const code = tidyCode((req.body as { code?: unknown } | undefined)?.code);
  if (code) await answerPairing(code, { allowed: false });
  return res.json({ ok: true });
}));

export default router;
