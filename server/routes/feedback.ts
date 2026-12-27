/**
 * @openapi
 * /feedback:
 *   post:
 *     tags: [Account]
 *     summary: Send feedback to the operators; the text is redacted, diagnostics are what the person saw
 *     responses:
 *       201: { description: Kept }
 *       400: { description: Not a kind, no text, or diagnostics that are not allowed }
 *   get:
 *     tags: [Admin]
 *     summary: Feedback, newest first (feedback.read)
 *     responses:
 *       200: { description: The feedback }
 *       403: { $ref: '#/components/responses/Forbidden' }
 * /feedback/mine:
 *   get:
 *     tags: [Account]
 *     summary: The person's own feedback that may be answered, with the answers (support tickets)
 *     responses:
 *       200: { description: Their feedback }
 * /feedback/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: One feedback with its answers (feedback.read)
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: The feedback }
 *       404: { description: No such feedback }
 * /feedback/{id}/replies:
 *   post:
 *     tags: [Account]
 *     summary: Answer feedback, as the person who sent it or as support; the text is redacted
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       201: { description: Kept }
 *       400: { description: No text, or too long }
 *       404: { description: No such feedback that may be answered }
 * /feedback/{id}/seen:
 *   post:
 *     tags: [Account]
 *     summary: The person saw the answers
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Marked }
 * /feedback/{id}/close:
 *   post:
 *     tags: [Admin]
 *     summary: Mark feedback as dealt with (feedback.read)
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Closed }
 *       404: { description: No such open feedback }
 */
// server/routes/feedback.ts — feedback from people to the operators (directive 43; migration 125).
//
//   * The text goes through lib/redact.ts before it is kept: no e-mail address, token, card, phone or address.
//   * Diagnostics are a closed list of named facts (version, platform, language, screen size, connection, theme)
//     that the client shows the person before sending; nothing else is taken, and no identifier.
//   * The account is kept only when the person allows to be answered (`mayAnswer`); otherwise nobody can tell who
//     sent it, not even the operators.

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { capabilityOnly, hasCapability } from '../lib/adminAuthority';
import type { Server as IoServer } from 'socket.io';
import { Feedback, type FeedbackKind } from '../db/repositories/FeedbackRepository';
import { redact } from '../lib/redact';
import logger from '../lib/logger';

const router = express.Router();

export const KINDS: readonly FeedbackKind[] = ['problem', 'idea', 'praise'];
export const AREAS = ['messages', 'voice', 'video', 'communities', 'settings', 'sign-in', 'games', 'accessibility', 'other'] as const;
/** The only diagnostics there are, each with the values it may have. */
export const DIAGNOSTICS: Record<string, RegExp> = {
  appVersion: /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.]{1,20})?$/,
  platform: /^(?:web|desktop|android|ios)$/,
  browser: /^[A-Za-z ]{2,20}(?: \d{1,4})?$/,
  os: /^[A-Za-z ]{2,20}(?: [\d.]{1,10})?$/,
  locale: /^[a-z]{2}(?:-[A-Z]{2})?$/,
  screen: /^(?:small|medium|large)$/,
  connection: /^(?:online|offline|reconnecting)$/,
  theme: /^(?:dark|light|amoled|aurora|midnight|contrast|system)$/,
};
export const MAX_TEXT = 2_000;

export type FeedbackInput =
  | { ok: true; kind: FeedbackKind; area: string | null; text: string; diagnostics: Record<string, string> | null; mayAnswer: boolean }
  | { ok: false; error: 'KIND_INVALID' | 'TEXT_REQUIRED' | 'TEXT_TOO_LONG' | 'AREA_INVALID' | 'DIAGNOSTICS_INVALID' };

export function readFeedback(body: unknown): FeedbackInput {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (!KINDS.includes(b.kind as FeedbackKind)) return { ok: false, error: 'KIND_INVALID' };
  const raw = typeof b.text === 'string' ? b.text.trim() : '';
  if (!raw) return { ok: false, error: 'TEXT_REQUIRED' };
  if (raw.length > MAX_TEXT) return { ok: false, error: 'TEXT_TOO_LONG' };
  const area = b.area == null || b.area === '' ? null : String(b.area);
  if (area !== null && !(AREAS as readonly string[]).includes(area)) return { ok: false, error: 'AREA_INVALID' };
  let diagnostics: Record<string, string> | null = null;
  if (b.diagnostics != null) {
    if (typeof b.diagnostics !== 'object' || Array.isArray(b.diagnostics)) return { ok: false, error: 'DIAGNOSTICS_INVALID' };
    diagnostics = {};
    for (const [key, value] of Object.entries(b.diagnostics as Record<string, unknown>)) {
      const allowed = DIAGNOSTICS[key];
      if (!allowed || typeof value !== 'string' || !allowed.test(value)) return { ok: false, error: 'DIAGNOSTICS_INVALID' };
      diagnostics[key] = value;
    }
    if (Object.keys(diagnostics).length === 0) diagnostics = null;
  }
  return { ok: true, kind: b.kind as FeedbackKind, area, text: raw, diagnostics, mayAnswer: b.mayAnswer === true };
}

router.post('/', authMiddleware, rateLimit(5, 60 * 60_000, 'feedback', { mode: 'user' }), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const input = readFeedback(req.body);
  if (!input.ok) return res.status(400).json({ error: input.error });
  const { text, removed } = redact(input.text, MAX_TEXT);
  try {
    const kept = await Feedback.add({ userId: input.mayAnswer ? id : null, kind: input.kind, area: input.area, body: text, diagnostics: input.diagnostics });
    // What was taken out is said back, so the person sees it was not sent; never what it was.
    return res.status(201).json({ id: kept._id, removed });
  } catch (err) {
    logger.error({ err, event: 'feedback.failed' }, '[feedback] could not be kept');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

// The person's own feedback that may be answered, with the answers: their support tickets.
router.get('/mine', authMiddleware, async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    const items = await Feedback.mine(id);
    const withReplies = await Promise.all(items.map(async (f) => ({
      id: f._id, kind: f.kind, area: f.area, body: f.body, createdAt: f.createdAt, closedAt: f.closedAt,
      unread: f.answeredAt != null && (f.seenAt == null || f.seenAt < f.answeredAt),
      // Who in support answered stays with support; the person sees that support answered.
      replies: (await Feedback.replies(f._id)).map((r) => ({ id: r._id, fromSupport: r.fromSupport, body: r.body, createdAt: r.createdAt })),
    })));
    return res.json({ items: withReplies });
  } catch (err) {
    logger.error({ err, event: 'feedback.mine_failed' }, '[feedback] own feedback could not be read');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

router.post('/:id/seen', authMiddleware, async (req: Request, res: Response) => {
  try {
    await Feedback.markSeen(String(req.params.id), castAuthed(req).user.id);
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err, event: 'feedback.seen_failed' }, '[feedback] could not mark seen');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

/**
 * An answer, from the person who sent it or from support. Support can answer only feedback the person allowed to
 * be answered about; anyone else gets the same 404 as for feedback that does not exist.
 */
router.post('/:id/replies', authMiddleware, rateLimit(30, 60 * 60_000, 'feedback-reply', { mode: 'user' }), async (req: Request, res: Response) => {
  const { id: me } = castAuthed(req).user;
  const raw = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!raw) return res.status(400).json({ error: 'TEXT_REQUIRED' });
  if (raw.length > MAX_TEXT) return res.status(400).json({ error: 'TEXT_TOO_LONG' });
  try {
    const feedback = await Feedback.find(String(req.params.id));
    if (!feedback || feedback.userId === null) return res.status(404).json({ error: 'FEEDBACK_NOT_FOUND' });
    const own = feedback.userId === me;
    if (!own && !(await hasCapability(me, 'feedback.read'))) return res.status(404).json({ error: 'FEEDBACK_NOT_FOUND' });
    const { text, removed } = redact(raw, MAX_TEXT);
    const kept = await Feedback.addReply({ feedbackId: feedback._id, fromSupport: !own, authorId: me, body: text });
    if (!own) (req.app.get('io') as IoServer | undefined)?.to(`user:${feedback.userId}`).emit('feedback:answered', { feedbackId: feedback._id });
    return res.status(201).json({ id: kept._id, removed });
  } catch (err) {
    logger.error({ err, event: 'feedback.reply_failed' }, '[feedback] answer could not be kept');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

router.get('/:id', authMiddleware, capabilityOnly('feedback.read'), async (req: Request, res: Response) => {
  try {
    const feedback = await Feedback.find(String(req.params.id));
    if (!feedback) return res.status(404).json({ error: 'FEEDBACK_NOT_FOUND' });
    const { userId, ...rest } = feedback;
    return res.json({ ...rest, mayAnswer: userId !== null, userId, replies: await Feedback.replies(feedback._id) });
  } catch (err) {
    logger.error({ err, event: 'feedback.read_failed' }, '[feedback] could not be read');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

router.get('/', authMiddleware, capabilityOnly('feedback.read'), async (req: Request, res: Response) => {
  const before = Number(req.query.before);
  try {
    const items = await Feedback.list({
      includeClosed: req.query.closed === 'true',
      before: Number.isSafeInteger(before) && before > 0 ? before : undefined,
      limit: Number(req.query.limit) || 50,
    });
    // Whether the person may be answered, not who they are: the account is looked up by those who answer.
    return res.json({ items: items.map(({ userId, ...rest }) => ({ ...rest, mayAnswer: userId !== null, userId })) });
  } catch (err) {
    logger.error({ err, event: 'feedback.list_failed' }, '[feedback] could not be read');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

router.post('/:id/close', authMiddleware, capabilityOnly('feedback.read'), async (req: Request, res: Response) => {
  try {
    return (await Feedback.close(String(req.params.id)))
      ? res.json({ ok: true })
      : res.status(404).json({ error: 'FEEDBACK_NOT_FOUND' });
  } catch (err) {
    logger.error({ err, event: 'feedback.close_failed' }, '[feedback] could not be closed');
    return res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
  }
});

export default router;
