// server/routes/deviceLink.ts
//
// Signing in on a new device with a QR code shown on it and approved on a device that is signed in.
// The rules are in lib/deviceLink.ts; this file only speaks HTTP and makes the new session.
//
//   POST /api/device-link/start    new device, not signed in: a code, its poll token, when it ends
//   POST /api/device-link/claim    new device: waiting, seen, refused, ended, or a session of its own
//   POST /api/device-link/cancel   new device: the code is given up
//   POST /api/device-link/open     signed-in device: what asks, and the code is held for this session
//   POST /api/device-link/approve  signed-in device, after the person confirmed it
//   POST /api/device-link/deny     signed-in device

import express from 'express';
import type { Request, Response } from 'express';
import { authMiddleware, makeRefreshToken, makeToken } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { clientLabel, newSession, noteActivity, noteSignIn } from '../lib/accountSessions';
import { tellLiveSessions } from '../lib/sessionRevocation';
import { setRefreshCookie } from '../lib/authCookies';
import { setMediaCookie } from '../lib/mediaCookie';
import { parseTokenVersion } from '../lib/tokenVersion';
import { sanitizeOwnUser, shownStatus } from '../lib/userUtils';
import { Auth, Users } from '../db/repositories';
import type { Account } from '../lib/accountEmail';
import logger from '../lib/logger';
import {
  CLAIM_TTL_MS, DeviceLinkError, LINK_TTL_MS, cancelLink, claimLink, decideLink, formatCode, openLink, parseCode, startLink,
  type Approver, type LinkRefusal,
} from '../lib/deviceLink';

const router = express.Router();

const STATUS: Record<LinkRefusal, number> = {
  LINK_NOT_FOUND: 404, LINK_EXPIRED: 410, LINK_TAKEN: 409, LINK_DECIDED: 409, LINK_NOT_OPENED: 409, LINK_DENIED: 410,
};

function refuse(res: Response, error: unknown, event: string): Response {
  if (error instanceof DeviceLinkError) return res.status(STATUS[error.code]).json({ error: error.code, code: error.code });
  logger.error({ err: error, event }, 'Device link failed');
  return res.status(503).json({ error: 'LINK_UNAVAILABLE', code: 'LINK_UNAVAILABLE' });
}

/** Where a camera that is not Bridge's own takes the code: the web client of this server. */
function linkAddress(req: Request, code: string): string {
  const base = (process.env.APP_URL || `${req.protocol}://${req.get('host') ?? 'localhost'}`).replace(/\/+$/, '');
  return `${base}/link-device#${formatCode(code)}`;
}

type QrModule = { toString(text: string, options: Record<string, unknown>): Promise<string> };
async function qrSvg(text: string): Promise<string | null> {
  try {
    const imported = await import('qrcode') as unknown as QrModule & { default?: QrModule };
    const qr = imported.default ?? imported;
    // Dark on light whatever the theme: cameras read that best. The quiet zone is part of the picture.
    return await qr.toString(text, { type: 'svg', margin: 4, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
  } catch (err) {
    logger.warn({ err, event: 'device_link.qr_failed' }, 'QR code could not be drawn');
    return null;
  }
}

/** The session that approves, as it is now. Without a session id there is nothing to bind the code to. */
async function approverOf(req: Request, res: Response): Promise<Approver | null> {
  const { id, sid } = castAuthed(req).user;
  if (!sid) { res.status(409).json({ error: 'SIGN_IN_AGAIN', code: 'SIGN_IN_AGAIN' }); return null; }
  const user = await Users.findById(id) as { tokenVersion?: unknown } | null;
  if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return { userId: id, sid, tokenVersion: parseTokenVersion(user.tokenVersion), client: clientLabel(req.headers['user-agent']) };
}

function codeOf(req: Request, res: Response): string | null {
  const code = parseCode((req.body as { code?: unknown } | undefined)?.code);
  if (!code) res.status(400).json({ error: 'LINK_CODE_INVALID', code: 'LINK_CODE_INVALID' });
  return code;
}

/**
 * @openapi
 * /device-link/start:
 *   post:
 *     tags: [Auth]
 *     summary: A new device asks to be signed in by a device that is signed in (QR code)
 *     security: []
 *     responses:
 *       201: { description: 'code (shown and in the QR code), pollToken (kept by this device only), expiresAt, link, qrSvg' }
 *       429: { description: Too many codes from this address }
 *       503: { description: Codes cannot be kept right now }
 */
router.post('/start', limits.deviceLinkStart(), async (req: Request, res: Response) => {
  try {
    const started = await startLink(clientLabel(req.headers['user-agent']));
    const link = linkAddress(req, started.code);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      code: formatCode(started.code), pollToken: started.pollToken, expiresAt: started.expiresAt,
      ttlSeconds: Math.round(LINK_TTL_MS / 1000), link, qrSvg: await qrSvg(link),
    });
  } catch (error) { refuse(res, error, 'device_link.start_failed'); }
});

/**
 * @openapi
 * /device-link/claim:
 *   post:
 *     tags: [Auth]
 *     summary: The new device asks whether it was approved; an approved link gives a session once
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code, pollToken]
 *             properties: { code: { type: string }, pollToken: { type: string } }
 *     responses:
 *       200: { description: 'Signed in: token and user, refresh and media cookies are set' }
 *       202: { description: 'state is waiting (not read yet) or seen (read, not decided yet)' }
 *       400: { description: The code is not one }
 *       401: { description: 'The approving session ended or the account signed out everywhere meanwhile' }
 *       404: { description: No such code for this device }
 *       410: { description: 'LINK_EXPIRED or LINK_DENIED' }
 */
router.post('/claim', limits.deviceLinkPoll(), async (req: Request, res: Response) => {
  const code = codeOf(req, res);
  if (!code) return;
  res.setHeader('Cache-Control', 'no-store');
  let claim;
  try {
    claim = await claimLink(code, String((req.body as { pollToken?: unknown }).pollToken ?? ''));
  } catch (error) { refuse(res, error, 'device_link.claim_failed'); return; }
  if (claim.state !== 'approved') { res.status(202).json(claim); return; }

  // What was approved still holds: the account, its sign-outs and the session that approved it.
  const { approver } = claim;
  const user = await Users.findById(approver.userId) as (Account & { tokenVersion?: number }) | null;
  if (!user || parseTokenVersion(user.tokenVersion) !== approver.tokenVersion || !await Auth.sessionIsOpen(approver.userId, approver.sid)) {
    res.status(401).json({ error: 'LINK_REVOKED', code: 'LINK_REVOKED' });
    return;
  }
  const session = newSession(req);
  const status = shownStatus(user);
  await Users.setStatus(user._id, status);
  const token = makeToken(user, session.sid);
  const refreshToken = await makeRefreshToken(user, session);
  setRefreshCookie(res, refreshToken);
  setMediaCookie(res, user, session.sid);
  await noteSignIn(req, user, session.client);
  // Every device of the account hears it, also those that did not approve it.
  await noteActivity(user._id, 'device_linked', session.client);
  await tellLiveSessions(user._id, 'device_linked', session.client);
  // A linked device is no fresh proof of the password or a passkey: it gets no step-up grants.
  res.json({ token, user: sanitizeOwnUser({ ...user, status }) });
});

/**
 * @openapi
 * /device-link/cancel:
 *   post:
 *     tags: [Auth]
 *     summary: The new device gives up its code
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code, pollToken]
 *             properties: { code: { type: string }, pollToken: { type: string } }
 *     responses:
 *       204: { description: The code ends, whether it was there or not }
 */
router.post('/cancel', limits.deviceLinkPoll(), async (req: Request, res: Response) => {
  const code = codeOf(req, res);
  if (!code) return;
  try { await cancelLink(code, String((req.body as { pollToken?: unknown }).pollToken ?? '')); }
  catch (error) { refuse(res, error, 'device_link.cancel_failed'); return; }
  res.status(204).end();
});

/**
 * @openapi
 * /device-link/open:
 *   post:
 *     tags: [Auth]
 *     summary: A signed-in device reads a code; the code is held for this session until it is decided
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [code], properties: { code: { type: string } } }
 *     responses:
 *       200: { description: 'client (kind of program and system), createdAt, expiresAt, secondsLeft, claimSeconds' }
 *       400: { description: The code is not one }
 *       404: { description: No such code }
 *       409: { description: 'LINK_TAKEN (read on another device) or LINK_DECIDED' }
 *       410: { description: LINK_EXPIRED }
 */
router.post('/open', authMiddleware, limits.deviceLinkApprove(), async (req: Request, res: Response) => {
  const code = codeOf(req, res);
  if (!code) return;
  const approver = await approverOf(req, res);
  if (!approver) return;
  try {
    const seen = await openLink(code, approver);
    res.setHeader('Cache-Control', 'no-store');
    // How long is left, so that the other clock does not have to be trusted.
    const secondsLeft = Math.max(0, Math.ceil((seen.expiresAt - Date.now()) / 1000));
    res.json({ code: formatCode(code), ...seen, secondsLeft, claimSeconds: Math.round(CLAIM_TTL_MS / 1000) });
  } catch (error) { refuse(res, error, 'device_link.open_failed'); }
});

async function decide(req: Request, res: Response, approve: boolean): Promise<void> {
  const code = codeOf(req, res);
  if (!code) return;
  const approver = await approverOf(req, res);
  if (!approver) return;
  try {
    await decideLink(code, approver, approve);
    res.json({ ok: true, state: approve ? 'approved' : 'denied' });
  } catch (error) { refuse(res, error, 'device_link.decide_failed'); }
}

/**
 * @openapi
 * /device-link/approve:
 *   post:
 *     tags: [Auth]
 *     summary: The session that read the code approves it; the new device may then sign in once
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [code], properties: { code: { type: string } } }
 *     responses:
 *       200: { description: Approved }
 *       409: { description: 'LINK_NOT_OPENED, LINK_TAKEN or LINK_DECIDED' }
 *       410: { description: LINK_EXPIRED }
 */
router.post('/approve', authMiddleware, limits.deviceLinkApprove(), (req: Request, res: Response) => decide(req, res, true));

/**
 * @openapi
 * /device-link/deny:
 *   post:
 *     tags: [Auth]
 *     summary: The session that read the code refuses it
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [code], properties: { code: { type: string } } }
 *     responses:
 *       200: { description: Refused }
 *       409: { description: 'LINK_NOT_OPENED, LINK_TAKEN or LINK_DECIDED' }
 *       410: { description: LINK_EXPIRED }
 */
router.post('/deny', authMiddleware, limits.deviceLinkApprove(), (req: Request, res: Response) => decide(req, res, false));

export default router;
