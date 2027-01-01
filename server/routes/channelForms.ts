// server/routes/channelForms.ts — forms of a channel (D10-20-06).
//
/**
 * @openapi
 * /channels/{cid}/forms:
 *   get: { tags: [Channels], summary: The forms of a channel, with how many answered and whether the caller did, responses: { '200': { description: Forms and what the caller may do } } }
 *   post: { tags: [Channels], summary: Make a form, responses: { '201': { description: The form }, '400': { description: A part that cannot be }, '409': { description: Too many forms, or the channel is encrypted } } }
 * /channels/{cid}/forms/{id}:
 *   get: { tags: [Channels], summary: A form and the caller's own answer, responses: { '200': { description: The form }, '404': { description: Not found } } }
 *   put: { tags: [Channels], summary: Change a form (its maker or a moderator), responses: { '200': { description: The form }, '409': { description: Questions change only before anyone answered } } }
 *   delete: { tags: [Channels], summary: Remove a form and its answers (its maker or a moderator), responses: { '204': { description: Removed } } }
 * /channels/{cid}/forms/{id}/versions:
 *   get: { tags: [Channels], summary: The earlier versions of a form, the newest first (its maker or a moderator; at most 20), responses: { '200': { description: Each version, its title, how many questions it had and when it was made }, '403': { description: Not theirs }, '404': { description: Not found } } }
 * /channels/{cid}/forms/{id}/versions/{version}:
 *   get: { tags: [Channels], summary: One earlier version of a form, to be brought back by saving it again (its maker or a moderator), responses: { '200': { description: The version }, '403': { description: Not theirs }, '404': { description: No such version } } }
 * /channels/{cid}/forms/{id}/response:
 *   put: { tags: [Channels], summary: Answer, or change the caller's answer, while the form is open, responses: { '200': { description: The answer kept }, '400': { description: An answer that cannot be }, '409': { description: Closed } } }
 *   delete: { tags: [Channels], summary: Withdraw the caller's answer, responses: { '204': { description: Withdrawn } } }
 * /channels/{cid}/forms/{id}/results:
 *   get: { tags: [Channels], summary: What came of a form (its maker or a moderator); names only when it is not anonymous, responses: { '200': { description: Counts and written answers } } }
 * /channels/{cid}/forms/{id}/results.csv:
 *   get: { tags: [Channels], summary: The answers as a table (its maker or a moderator), responses: { '200': { description: CSV } } }
 */
// Whoever may read the channel reads its forms and answers them where they may write; what is written passes the rules
// of the channel, as a message would. The maker of a form, or someone who manages messages, changes it, closes it and
// sees what came of it. In a channel with encrypted messages no form is made or answered: the server would hold the words.

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { ChannelForms, type ChannelForm } from '../db/repositories/ChannelFormRepository';
import {
  FormError, normalizeAnswers, normalizeDescription, normalizeQuestions, normalizeTitle, summarize, toCsv, wordsOf,
} from '../lib/channelForms';
import { mayOf, placeOf, wordsAllowed } from './channelPages';

const router = express.Router();

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
const refused = (res: Response, err: unknown): Response => {
  if (err instanceof FormError) return res.status(400).json({ error: err.code, code: err.code, ...(err.at ? { at: err.at } : {}) });
  throw err;
};
const announce = (req: Request, channelId: string, id: string): void => {
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${channelId}`).emit('channel:pages', { channelId, kind: 'form', id });
};
const shown = (f: ChannelForm) => ({
  id: f.id, title: f.title, description: f.description, questions: f.questions, anonymous: f.anonymous, closed: f.closed,
  createdBy: f.createdBy, createdAt: f.createdAt, updatedAt: f.updatedAt,
});
const runs = (f: ChannelForm, userId: string, moderate: boolean): boolean => moderate || (f.createdBy !== null && f.createdBy === userId);

router.get('/:cid/forms', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const may = await mayOf(at);
  const forms = await ChannelForms.list(at.channelId, at.userId);
  res.json({
    forms: forms.map((f) => ({ ...shown(f), questions: undefined, questionCount: f.questions.length, responses: f.responses, answered: f.answered, runs: runs(f, at.userId, may.moderate) })),
    may,
  });
});

router.post('/:cid/forms', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'write'); if (!at) return;
  const body = bodyOf(req);
  let made: { title: string; description: string; questions: ReturnType<typeof normalizeQuestions> };
  try {
    made = { title: normalizeTitle(body.title), description: normalizeDescription(body.description), questions: normalizeQuestions(body.questions) };
  } catch (err) { return refused(res, err); }
  if (!await wordsAllowed(req, res, at, wordsOf(made), true)) return;
  const form = await ChannelForms.create({ serverId: at.serverId, channelId: at.channelId, ...made, anonymous: body.anonymous === true, createdBy: at.userId });
  if (!form) return res.status(409).json({ error: 'There is no room for more here', code: 'FULL' });
  announce(req, at.channelId, form.id);
  res.status(201).json(shown(form));
});

router.get('/:cid/forms/:id', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  const may = await mayOf(at);
  res.json({ ...shown(form), mine: await ChannelForms.answersOf(form.id, at.userId), runs: runs(form, at.userId, may.moderate), may });
});

router.put('/:cid/forms/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'remove'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  if (!runs(form, at.userId, (await mayOf(at)).moderate)) return res.status(403).json({ error: 'Not yours to change', code: 'NOT_YOURS' });
  const body = bodyOf(req);
  const change: Parameters<typeof ChannelForms.update>[2] = {};
  try {
    if (body.title !== undefined) change.title = normalizeTitle(body.title);
    if (body.description !== undefined) change.description = normalizeDescription(body.description);
    if (body.questions !== undefined) change.questions = normalizeQuestions(body.questions);
  } catch (err) { return refused(res, err); }
  if (body.anonymous !== undefined) change.anonymous = body.anonymous === true;
  if (body.closed !== undefined) change.closed = body.closed === true;
  const words = wordsOf({ title: change.title, description: change.description, questions: change.questions });
  if (words && !await wordsAllowed(req, res, at, words, false)) return;
  const kept = await ChannelForms.update(form.id, at.channelId, change);
  if (kept === 'answered') return res.status(409).json({ error: 'Somebody answered already', code: 'HAS_RESPONSES' });
  if (!kept) return res.status(404).json({ error: 'Not found' });
  announce(req, at.channelId, form.id);
  res.json(shown(kept));
});

// What a form asked before each change, for its maker or a moderator, who may bring one back by saving it as any change.
router.get('/:cid/forms/:id/versions', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  if (!runs(form, at.userId, (await mayOf(at)).moderate)) return res.status(403).json({ error: 'Not yours', code: 'NOT_YOURS' });
  const versions = await ChannelForms.versions(form.id, at.channelId);
  if (!versions) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ versions });
});

router.get('/:cid/forms/:id/versions/:version', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  if (!runs(form, at.userId, (await mayOf(at)).moderate)) return res.status(403).json({ error: 'Not yours', code: 'NOT_YOURS' });
  const version = Number(req.params.version);
  const earlier = Number.isSafeInteger(version) && version >= 1 ? await ChannelForms.version(form.id, at.channelId, version) : null;
  if (!earlier) return res.status(404).json({ error: 'No such version' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(earlier);
});

router.delete('/:cid/forms/:id', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  if (!runs(form, at.userId, (await mayOf(at)).moderate)) return res.status(403).json({ error: 'Not yours to remove', code: 'NOT_YOURS' });
  await ChannelForms.remove(form.id, at.channelId);
  announce(req, at.channelId, form.id);
  res.status(204).end();
});

router.put('/:cid/forms/:id/response', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'write'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  if (form.closed) return res.status(409).json({ error: 'This form is closed', code: 'FORM_CLOSED' });
  let answers: ReturnType<typeof normalizeAnswers>;
  try { answers = normalizeAnswers(form.questions, bodyOf(req).answers); } catch (err) { return refused(res, err); }
  // An answer posts nothing in the channel, so it is read by the rules for words and links as an edit is, without
  // counting as a new message; the route's own limit holds how often.
  const words = wordsOf({ answers });
  if (words && !await wordsAllowed(req, res, at, words, false)) return;
  if (!await ChannelForms.answer(form.id, at.userId, answers)) return res.status(409).json({ error: 'This form is closed', code: 'FORM_CLOSED' });
  res.json({ answers });
});

router.delete('/:cid/forms/:id/response', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) return res.status(404).json({ error: 'Not found' });
  await ChannelForms.withdraw(form.id, at.userId);
  res.status(204).end();
});

async function resultsPlace(req: Request, res: Response, at: NonNullable<Awaited<ReturnType<typeof placeOf>>>): Promise<{ form: ChannelForm } | null> {
  const form = await ChannelForms.get(String(req.params.id), at.channelId);
  if (!form) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!runs(form, at.userId, (await mayOf(at)).moderate)) { res.status(403).json({ error: 'Only its maker sees the answers', code: 'NOT_YOURS' }); return null; }
  return { form };
}

router.get('/:cid/forms/:id/results', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const place = await resultsPlace(req, res, at); if (!place) return;
  res.json({ anonymous: place.form.anonymous, ...summarize(place.form.questions, await ChannelForms.responses(place.form.id), place.form.anonymous) });
});

router.get('/:cid/forms/:id/results.csv', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const at = await placeOf(req, res, 'read'); if (!at) return;
  const place = await resultsPlace(req, res, at); if (!place) return;
  const csv = toCsv(place.form.questions, await ChannelForms.responses(place.form.id), place.form.anonymous);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="form.csv"');
  res.send(`\uFEFF${csv}`);
});

export default router;
