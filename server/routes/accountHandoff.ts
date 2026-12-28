/**
 * @openapi
 * /account/handoff/devices:
 *   get: { tags: [Account], summary: "The caller's other open sessions, which may be offered something, and whether clipboard text may go", responses: { '200': { description: Sessions with their client label and whether one is connected now } } }
 * /account/handoff/settings:
 *   put: { tags: [Account], summary: Allow or stop clipboard text between the caller's devices, responses: { '200': { description: The choice kept } } }
 * /account/handoff:
 *   post: { tags: [Account], summary: Offer something to another session of the caller, responses: { '201': { description: The offer and when it ends }, '400': { description: Not something that can be handed over }, '403': { description: Clipboard text is not allowed }, '404': { description: No such open session }, '409': { description: Too many offers wait }, '429': { description: Too fast } } }
 * /account/handoff/pending:
 *   get: { tags: [Account], summary: Offers that wait for this session, without what they carry, responses: { '200': { description: Offers } } }
 * /account/handoff/{id}/accept:
 *   post: { tags: [Account], summary: Accept an offer; what it carries is given once, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: What was handed over }, '404': { description: Gone, taken or not for this session }, '410': { description: The session that offered it ended } } }
 * /account/handoff/{id}/decline:
 *   post: { tags: [Account], summary: Decline an offer, or take one back, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: Removed }, '404': { description: Gone } } }
 */
// server/routes/accountHandoff.ts — Bridge Continuity (D10-17; lib/handoff.ts): offers between one's own devices.

import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware, sessionStillOpen } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Auth, Users } from '../db/repositories';
import { Handoffs } from '../db/repositories/HandoffRepository';
import { sessionRoom } from '../lib/sessionRevocation';
import { HandoffError, continuityOf, noticeOf, normalizePayload } from '../lib/handoff';
import logger from '../lib/logger';

const router = express.Router();

const io = (req: Request): IoServer | undefined => req.app.get('io') as IoServer | undefined;
const refused = (res: Response, err: unknown) => {
  if (err instanceof HandoffError) return res.status(err.status).json({ error: err.code, code: err.code });
  throw err;
};

/** The session of this request; offers go between sessions, so a token without one cannot take part. */
function sessionOf(req: Request, res: Response): { userId: string; sid: string } | null {
  const { id, sid } = castAuthed(req).user as { id: string; sid?: string };
  if (!sid) { res.status(409).json({ error: 'Sign in again on this device', code: 'NO_SESSION' }); return null; }
  return { userId: id, sid };
}

router.get('/devices', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const [sessions, user] = await Promise.all([Auth.listSessions(me.userId), Users.findById(me.userId)]);
  const server = io(req);
  const devices = await Promise.all(sessions.filter((s) => s.id !== me.sid).map(async (s) => ({
    id: s.id, client: s.client, usedAt: s.usedAt ?? null,
    online: server ? (await server.in(sessionRoom(s.id)).fetchSockets()).length > 0 : false,
  })));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ devices, continuity: continuityOf((user as { continuity?: unknown } | null)?.continuity) });
});

router.put('/settings', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const clipboard = (req.body as { clipboard?: unknown } | undefined)?.clipboard;
  if (typeof clipboard !== 'boolean') return res.status(400).json({ error: 'INVALID_SETTING', code: 'INVALID_SETTING' });
  await Users.update(me.userId, { continuity: { clipboard } });
  res.json({ continuity: { clipboard } });
});

router.post('/', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const body = (req.body ?? {}) as { to?: unknown; kind?: unknown; payload?: unknown };
  let payload;
  try { payload = normalizePayload(body.kind, body.payload); } catch (err) { return refused(res, err); }
  const to = typeof body.to === 'string' ? body.to : '';
  if (!to || to === me.sid) return res.status(404).json({ error: 'NO_SUCH_DEVICE', code: 'NO_SUCH_DEVICE' });
  const sessions = await Auth.listSessions(me.userId);
  const target = sessions.find((s) => s.id === to);
  if (!target) return res.status(404).json({ error: 'NO_SUCH_DEVICE', code: 'NO_SUCH_DEVICE' });
  if (payload.kind === 'clipboard') {
    const user = await Users.findById(me.userId) as { continuity?: unknown } | null;
    if (!continuityOf(user?.continuity).clipboard) return res.status(403).json({ error: 'CLIPBOARD_OFF', code: 'CLIPBOARD_OFF' });
  }
  const fromClient = sessions.find((s) => s.id === me.sid)?.client ?? null;
  const offer = await Handoffs.create({ id: randomUUID(), userId: me.userId, fromSession: me.sid, fromClient, toSession: to, kind: payload.kind, payload });
  if (!offer) return res.status(409).json({ error: 'TOO_MANY_OFFERS', code: 'TOO_MANY_OFFERS' });
  // The other device hears who offers what kind of thing; what it carries waits for an acceptance.
  io(req)?.to(sessionRoom(to)).emit('handoff:offer', {
    id: offer.id, kind: offer.kind, from: { id: me.sid, client: fromClient }, notice: noticeOf(payload), expiresAt: offer.expiresAt,
  });
  logger.info({ userId: me.userId, kind: offer.kind, event: 'handoff.offered' }, '[handoff] offered');
  res.status(201).json({ id: offer.id, expiresAt: offer.expiresAt });
});

router.get('/pending', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const waiting = await Handoffs.waiting(me.userId, me.sid);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ offers: waiting.map((h) => ({ id: h.id, kind: h.kind, from: { id: h.fromSession, client: h.fromClient }, notice: noticeOf(h.payload), expiresAt: h.expiresAt })) });
});

router.post('/:id/accept', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const offer = await Handoffs.take(me.userId, String(req.params.id ?? ''), me.sid);
  if (!offer) return res.status(404).json({ error: 'HANDOFF_GONE', code: 'HANDOFF_GONE' });
  // A session that ended (signed out, ended elsewhere, a stolen token's family removed) offers nothing any more.
  if (!await sessionStillOpen({ id: me.userId, sid: offer.fromSession })) return res.status(410).json({ error: 'SENDER_GONE', code: 'SENDER_GONE' });
  if (offer.kind === 'clipboard') {
    const user = await Users.findById(me.userId) as { continuity?: unknown } | null;
    if (!continuityOf(user?.continuity).clipboard) return res.status(403).json({ error: 'CLIPBOARD_OFF', code: 'CLIPBOARD_OFF' });
  }
  io(req)?.to(sessionRoom(offer.fromSession)).emit('handoff:accepted', { id: offer.id, kind: offer.kind });
  logger.info({ userId: me.userId, kind: offer.kind, event: 'handoff.accepted' }, '[handoff] accepted');
  res.setHeader('Cache-Control', 'no-store');
  res.json({ id: offer.id, kind: offer.kind, payload: offer.payload });
});

router.post('/:id/decline', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const me = sessionOf(req, res);
  if (!me) return;
  const offer = await Handoffs.drop(me.userId, String(req.params.id ?? ''), me.sid);
  if (!offer) return res.status(404).json({ error: 'HANDOFF_GONE', code: 'HANDOFF_GONE' });
  const other = offer.toSession === me.sid ? offer.fromSession : offer.toSession;
  io(req)?.to(sessionRoom(other)).emit('handoff:declined', { id: offer.id });
  res.json({ id: offer.id });
});

export default router;
