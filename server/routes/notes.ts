/**
 * @openapi
 * /notes:
 *   get: { tags: [Notes], summary: 'The caller''s own notes, without their texts; q and tag narrow them', responses: { '200': { description: Notes with a snippet }, '400': { description: 'A search that cannot be' } } }
 *   post: { tags: [Notes], summary: Write a new note, responses: { '201': { description: The note }, '400': { description: 'Title, text or tags cannot be used' }, '409': { description: 'The title is taken, or there is no room for more' } } }
 * /notes/graph:
 *   get: { tags: [Notes], summary: Which notes link to which, responses: { '200': { description: 'Nodes, edges and links to titles nobody wrote' } } }
 * /notes/{id}:
 *   get: { tags: [Notes], summary: One note, responses: { '200': { description: The note }, '404': { description: Not found } } }
 *   put: { tags: [Notes], summary: Change a note made from a known version, responses: { '200': { description: The note }, '400': { description: 'Title, text, tags or version cannot be used' }, '404': { description: Not found }, '409': { description: 'Changed meanwhile (what is there now comes with it), or the title is taken' } } }
 *   delete: { tags: [Notes], summary: Remove a note, responses: { '200': { description: Removed }, '404': { description: Not found } } }
 * /notes/{id}/backlinks:
 *   get: { tags: [Notes], summary: The notes that link to this one, responses: { '200': { description: Notes }, '404': { description: Not found } } }
 * /notes/{id}/versions:
 *   get: { tags: [Notes], summary: Earlier versions of a note, responses: { '200': { description: Versions } } }
 * /notes/{id}/versions/{version}:
 *   get: { tags: [Notes], summary: One earlier version of a note, responses: { '200': { description: 'Its title and text' }, '404': { description: Not found } } }
 */
// server/routes/notes.ts — a person's own notes (Bridge Knowledge, D10-12-01/03; Workspace, D10-11-02).
//
// Only the owner reads and writes them; nobody else is ever told they exist. They are not checked against the rules of a
// community, as nobody else reads them, and they go with the account (migration 131, ON DELETE CASCADE) and its export.
import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { PersonalNotes } from '../db/repositories/PersonalNoteRepository';
import type { Written } from '../db/repositories/ChannelPageRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { graphOf, linksOf, tagsOf } from '../lib/pageLinks';
import { BODY_MAX, TITLE_MAX, searchOf } from './channelPages';

const router = express.Router();
router.use(authMiddleware);

const owner = (req: Request): string => castAuthed(req).user.id;
const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});

function noteOf(body: Record<string, unknown>): { title: string; body: string; tags: string[] | undefined; links: string[] } | null {
  const title = typeof body.title === 'string' ? body.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  if (!title || title.length > TITLE_MAX) return null;
  if (typeof body.body !== 'string' || body.body.length > BODY_MAX || body.body.includes('\u0000')) return null;
  const tags = body.tags === undefined ? undefined : tagsOf(body.tags);
  if (tags === null) return null;
  return { title, body: body.body, tags, links: linksOf(body.body) };
}

function answer<T>(res: Response, written: Written<T>, status = 200): Response {
  if (written.ok) return res.status(status).json(written.value);
  if (written.why === 'changed') return res.status(409).json({ error: 'Changed meanwhile', code: 'CHANGED', current: written.value });
  if (written.why === 'title_taken') return res.status(409).json({ error: 'There is a note with this title', code: 'TITLE_TAKEN' });
  if (written.why === 'full') return res.status(409).json({ error: 'There is no room for more notes', code: 'FULL' });
  return res.status(404).json({ error: 'Not found' });
}

router.get('/', async (req: Request, res: Response) => {
  const asked = searchOf(req.query as Record<string, unknown>);
  if (!asked) return res.status(400).json({ error: 'q of up to 100 characters and one tag' });
  res.json({ notes: await PersonalNotes.list(owner(req), asked.q, asked.tag) });
});

router.get('/graph', async (req: Request, res: Response) => {
  res.json(graphOf(await PersonalNotes.linkMap(owner(req))));
});

router.post('/', limits.write(), async (req: Request, res: Response) => {
  const note = noteOf(bodyOf(req));
  if (!note) return res.status(400).json({ error: `A title of up to ${TITLE_MAX} and a text of up to ${BODY_MAX} characters, and up to 10 tags` });
  return answer(res, await PersonalNotes.create(owner(req), { ...note, tags: note.tags ?? [] }), 201);
});

router.get('/:id', async (req: Request, res: Response) => {
  const note = await PersonalNotes.find(owner(req), String(req.params.id));
  return note ? res.json(note) : res.status(404).json({ error: 'Not found' });
});

router.put('/:id', limits.write(), async (req: Request, res: Response) => {
  const note = noteOf(bodyOf(req));
  const from = bodyOf(req).version;
  if (!note || !Number.isSafeInteger(from) || (from as number) < 1) return res.status(400).json({ error: 'title, body and the version it was made from required' });
  return answer(res, await PersonalNotes.change(owner(req), String(req.params.id), from as number, note));
});

router.delete('/:id', limits.write(), async (req: Request, res: Response) => {
  return await PersonalNotes.remove(owner(req), String(req.params.id)) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
});

router.get('/:id/backlinks', async (req: Request, res: Response) => {
  const note = await PersonalNotes.find(owner(req), String(req.params.id));
  if (!note) return res.status(404).json({ error: 'Not found' });
  res.json({ notes: (await PersonalNotes.backlinks(owner(req), note.title)).filter((n) => n.id !== note.id) });
});

router.get('/:id/versions', async (req: Request, res: Response) => {
  res.json({ versions: await PersonalNotes.versions(owner(req), String(req.params.id)) });
});

router.get('/:id/versions/:version', async (req: Request, res: Response) => {
  const version = /^\d{1,9}$/.test(String(req.params.version)) ? Number(req.params.version) : 0;
  const found = await PersonalNotes.version(owner(req), String(req.params.id), version);
  return found ? res.json(found) : res.status(404).json({ error: 'Not found' });
});

export default router;
