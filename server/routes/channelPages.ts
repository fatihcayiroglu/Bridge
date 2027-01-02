// server/routes/channelPages.ts
//
// Notes, a wiki and tasks of a channel. They belong to the channel in every way: whoever may read its messages reads them,
// whoever may write there writes them, what somebody writes passes the same checks as a message, and they go with the channel.
//
// GET/POST        /api/channels/:cid/pages            the list (without the texts) / a new page
// GET/PUT/DELETE  /api/channels/:cid/pages/:id        PUT names the version it was made from; 409 brings what is there now
// GET             /api/channels/:cid/pages/:id/versions[/:version]
// GET             /api/channels/:cid/pages/:id/live, GET/POST …/changes   typing together (D10-11-11)
// GET/POST        /api/channels/:cid/tasks
// PATCH/DELETE    /api/channels/:cid/tasks/:id
//
// Somebody else's page or task is removed only with MANAGE_MESSAGES. In a channel with encrypted messages nothing new is
// written: the server would hold readable text of a conversation it is not supposed to read.

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { ChannelPages, Channels, Members, Users } from '../db/repositories';
import { SERVER_REPLICA, TASK_STATUSES, type TaskChange, type TaskStatus, type Written } from '../db/repositories/ChannelPageRepository';
import { parseOps } from '../lib/pageCrdt';
import { graphOf, linksOf, tagsOf } from '../lib/pageLinks';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { getChannelKeyPackage } from '../lib/channelE2EE';
import { isMemberTimedOut, parseMemberTimeoutUntil } from '../lib/memberTimeout';
import { checkEditedContent, checkMessageContent, contentRefusalHttp } from '../lib/messageContentPolicy';
import { PERMS, canViewChannel, hasPermission, resolvePermissions } from '../lib/permissions';
import { requireLiveChannelContent } from '../lib/requireLiveChannelContent';
import type { HandlerServer } from '../socket/handler-contracts';

const router = express.Router();
export const TITLE_MAX = 120;
export const BODY_MAX = 50_000;
export const TASK_MAX = 300;

interface Place { userId: string; channelId: string; serverId: string; perms: number; roles: unknown; nickname: unknown }

/** Who is asking, and whether they may read here (or write). Answers the request itself when they may not. */
export async function placeOf(req: Request, res: Response, want: 'read' | 'write' | 'remove'): Promise<Place | null> {
  const userId = castAuthed(req).user.id;
  const channelId = String(req.params.cid ?? '');
  const refuse = (status: number, body: object) => { res.status(status).json(body); return null; };
  const channel = await Channels.findById(channelId);
  if (!channel) return refuse(404, { error: 'Channel not found' });
  const serverId = String(channel.serverId);
  const member = await Members.findOne(userId, serverId);
  if (!member) return refuse(403, { error: 'Not a member' });
  const perms = await resolvePermissions(userId, serverId, channelId);
  if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.READ_HISTORY)) return refuse(403, { error: 'Missing channel permission' });
  if (!await requireLiveChannelContent(channelId, serverId, res)) return null;
  if (want !== 'read') {
    if (isMemberTimedOut(member.timeoutUntil)) return refuse(403, { error: 'You are timed out', until: parseMemberTimeoutUntil(member.timeoutUntil) });
    if (!hasPermission(perms, PERMS.SEND_MESSAGES)) return refuse(403, { error: 'Missing channel permission' });
    if (want === 'write' && await getChannelKeyPackage(channelId)) return refuse(409, { error: 'The messages of this channel are encrypted', code: 'CHANNEL_ENCRYPTED' });
  }
  return { userId, channelId, serverId, perms, roles: (member as { roles?: unknown }).roles, nickname: (member as { nickname?: unknown }).nickname };
}

/** What the person may do here, so that nothing is offered to them that would be refused. */
export async function mayOf(at: Place): Promise<{ write: boolean; moderate: boolean }> {
  const write = hasPermission(at.perms, PERMS.SEND_MESSAGES) && !await getChannelKeyPackage(at.channelId);
  return { write, moderate: hasPermission(at.perms, PERMS.MANAGE_MESSAGES) };
}

const ioOf = (req: Request): HandlerServer | null => (req.app.get('io') as HandlerServer | undefined) ?? null;
/** Says that something changed, not what: whoever hears it asks, and is asked for their rights again. */
const announce = (req: Request, at: Place, kind: 'page' | 'task', id: string): void => {
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${at.channelId}`).emit('channel:pages', { channelId: at.channelId, kind, id });
};
const nameOf = async (at: Place): Promise<string> => {
  const user = await Users.findById(at.userId).catch(() => null);
  return String(at.nickname || user?.displayName || user?.username || at.userId);
};

/** The rules for what is written in the channel. Answers the request itself when the words are refused. */
export async function wordsAllowed(req: Request, res: Response, at: Place, content: string, isNew: boolean): Promise<boolean> {
  const said = { userId: at.userId, serverId: at.serverId, channelId: at.channelId, content, memberRoles: at.roles };
  if (isNew) {
    const refusal = await checkMessageContent({ ...said, senderPerms: at.perms, displayName: await nameOf(at) }, ioOf(req));
    if (!refusal) return true;
    const { status, body } = contentRefusalHttp(refusal);
    res.status(status).json(body);
    return false;
  }
  if (!await checkEditedContent({ ...said, displayName: () => nameOf(at) }, ioOf(req))) return true;
  res.status(422).json({ error: 'Blocked by the rules of this server', code: 'AUTOMOD_BLOCKED' });
  return false;
}

function answer<T>(res: Response, written: Written<T>, status = 200): Response {
  if (written.ok) return res.status(status).json(written.value);
  if (written.why === 'changed') return res.status(409).json({ error: 'Somebody changed it in the meantime', code: 'CHANGED', current: written.value });
  if (written.why === 'title_taken') return res.status(409).json({ error: 'There is a page with this title', code: 'TITLE_TAKEN' });
  if (written.why === 'full') return res.status(409).json({ error: 'There is no room for more here', code: 'FULL' });
  return res.status(404).json({ error: 'Not found' });
}

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
/** One line of text, or null when it is none. */
const lineOf = (value: unknown, max: number): string | null => {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  return text && text.length <= max ? text : null;
};
const versionOf = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null);
const textsOf = (body: Record<string, unknown>): { title: string; text: string; tags: string[] | undefined; links: string[] } | null => {
  const title = lineOf(body.title, TITLE_MAX);
  if (!title || typeof body.body !== 'string' || body.body.length > BODY_MAX || body.body.includes('\u0000')) return null;
  // D10-12-06: tags from the list given; none given keeps them on a change.
  const tags = body.tags === undefined ? undefined : tagsOf(body.tags);
  if (tags === null) return null;
  return { title, text: body.body, tags, links: linksOf(body.body) };
};
const SEARCH_MAX = 50;
/** `q` and `tag` of a search, or null when either cannot be one. */
export function searchOf(query: Record<string, unknown>): { q: string | null; tag: string | null } | null {
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  if (query.q !== undefined && (typeof query.q !== 'string' || q.length > 100)) return null;
  let tag: string | null = null;
  if (query.tag !== undefined) {
    const t = tagsOf([query.tag]);
    if (!t || t.length !== 1) return null;
    tag = t[0] ?? null;
  }
  return { q: q || null, tag };
}

/**
 * @openapi
 * /channels/{cid}/pages:
 *   get:
 *     tags: [Pages]
 *     summary: Pages of a channel, without their texts
 *     responses:
 *       200: { description: 'The pages and what the caller may do' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *   post:
 *     tags: [Pages]
 *     summary: Write a new page
 *     responses:
 *       201: { description: 'The page' }
 *       400: { description: 'The title, the text or the version is missing or too long' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *       409: { description: 'The page was changed meanwhile, the title is taken, the channel is full, or its messages are encrypted' }
 *       422: { description: 'Refused by the rules of the server' }
 * /channels/{cid}/pages/{id}:
 *   get:
 *     tags: [Pages]
 *     summary: One page
 *     responses:
 *       200: { description: 'The page' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *   put:
 *     tags: [Pages]
 *     summary: Change a page made from a known version
 *     responses:
 *       200: { description: 'The page with its new version' }
 *       400: { description: 'The title, the text or the version is missing or too long' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *       409: { description: 'The page was changed meanwhile, the title is taken, the channel is full, or its messages are encrypted' }
 *       422: { description: 'Refused by the rules of the server' }
 *   delete:
 *     tags: [Pages]
 *     summary: Remove a page (somebody else's only with MANAGE_MESSAGES)
 *     responses:
 *       200: { description: 'Removed' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/pages/{id}/versions:
 *   get:
 *     tags: [Pages]
 *     summary: Versions of a page, without their texts
 *     responses:
 *       200: { description: 'The versions' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/pages/{id}/versions/{version}:
 *   get:
 *     tags: [Pages]
 *     summary: One earlier version of a page
 *     responses:
 *       200: { description: 'The version with its text' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 * /channels/{cid}/tasks:
 *   get:
 *     tags: [Pages]
 *     summary: Tasks of a channel
 *     responses:
 *       200: { description: 'The tasks and what the caller may do' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *   post:
 *     tags: [Pages]
 *     summary: Write a new task
 *     responses:
 *       201: { description: 'The task' }
 *       400: { description: 'The title, the person or the time cannot be used' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *       409: { description: 'The task was changed meanwhile, the channel is full, or its messages are encrypted' }
 *       422: { description: 'Refused by the rules of the server' }
 * /channels/{cid}/tasks/{id}:
 *   patch:
 *     tags: [Pages]
 *     summary: Change a task made from a known version
 *     responses:
 *       200: { description: 'The task with its new version' }
 *       400: { description: 'The title, the person or the time cannot be used' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 *       409: { description: 'The task was changed meanwhile, the channel is full, or its messages are encrypted' }
 *       422: { description: 'Refused by the rules of the server' }
 *   delete:
 *     tags: [Pages]
 *     summary: Remove a task (somebody else's only with MANAGE_MESSAGES)
 *     responses:
 *       200: { description: 'Removed' }
 *       401: { description: 'Not signed in' }
 *       403: { description: 'Not a member, timed out, or without the permission for it here' }
 *       404: { description: 'Not found' }
 */
router.get('/:cid/pages', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (at) res.json({ pages: await ChannelPages.listPages(at.channelId), may: await mayOf(at) });
});

/** D10-12-08: which pages link to which, and the links to titles nobody wrote yet. */
router.get('/:cid/pages/graph', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (at) res.json(graphOf(await ChannelPages.linkMap(at.channelId)));
});

/** D10-11-15, D10-12-13: pages of this channel by words and tag. */
router.get('/:cid/pages/search', authMiddleware, limits.search(), async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const asked = searchOf(req.query as Record<string, unknown>);
  if (!asked) return res.status(400).json({ error: 'q of up to 100 characters and one tag' });
  res.json({ pages: await ChannelPages.search([at.channelId], asked.q, asked.tag, SEARCH_MAX) });
});

router.post('/:cid/pages', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const written = textsOf(bodyOf(req));
  if (!written) return res.status(400).json({ error: `A title of up to ${TITLE_MAX} and a text of up to ${BODY_MAX} characters` });
  if (!await wordsAllowed(req, res, at, `${written.title}\n${written.text}`, true)) return;
  const made = await ChannelPages.createPage(at, at.userId, written.title, written.text, written.tags ?? [], written.links);
  if (made.ok) announce(req, at, 'page', made.value.id);
  return answer(res, made, 201);
});

router.get('/:cid/pages/:id', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const page = await ChannelPages.findPage(at.channelId, String(req.params.id));
  return page ? res.json(page) : res.status(404).json({ error: 'Not found' });
});

router.put('/:cid/pages/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const written = textsOf(bodyOf(req));
  const from = versionOf(bodyOf(req).version);
  if (!written || !from) return res.status(400).json({ error: 'title, body and the version it was made from required' });
  if (!await wordsAllowed(req, res, at, `${written.title}\n${written.text}`, false)) return;
  const changed = await ChannelPages.changePage(at.channelId, String(req.params.id), at.userId, from, written.title, written.text, written.tags, written.links);
  if (changed.ok) announce(req, at, 'page', changed.value.id);
  return answer(res, changed);
});

// ── D10-11-11, D10-12-11: typing together (lib/pageCrdt.ts, docs/ADR-0020-pages-typed-together.md) ────────────
// GET  /:cid/pages/:id/live              the shared text as of a number of changes
// GET  /:cid/pages/:id/changes?since=N   the changes after N; 409 RESYNC when they were compacted away
// POST /:cid/pages/:id/changes           { replica, since, ops, title?, tags? } — the rules of the channel hold for the text that comes out
// The room hears only that the page changed and its number, never what was written: whoever hears it asks, with their rights.
const REPLICA = /^[A-Za-z0-9_-]{4,32}$/;
const sinceOf = (value: unknown): number | null => {
  const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && (n as number) >= 0 ? n as number : null;
};

router.get('/:cid/pages/:id/live', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const live = await ChannelPages.liveOf(at.channelId, String(req.params.id));
  if (!live) return res.status(404).json({ error: 'Not found' });
  return res.json({ seq: live.seq, version: live.version, title: live.title, tags: live.tags, state: live.state, may: await mayOf(at) });
});

router.get('/:cid/pages/:id/changes', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const since = sinceOf(req.query.since);
  if (since === null) return res.status(400).json({ error: 'since: the number of changes the device has' });
  const found = await ChannelPages.changesSince(at.channelId, String(req.params.id), since);
  if (found === 'not_found') return res.status(404).json({ error: 'Not found' });
  if (!found) return res.status(409).json({ error: 'Load the page again', code: 'RESYNC' });
  return res.json(found);
});

router.post('/:cid/pages/:id/changes', authMiddleware, limits.pageChanges(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const body = bodyOf(req);
  const since = sinceOf(body.since);
  // A change of the title or the tags alone comes with no change of the text.
  const ops = Array.isArray(body.ops) && body.ops.length === 0 && (body.title !== undefined || body.tags !== undefined) ? [] : parseOps(body.ops);
  const replica = typeof body.replica === 'string' && REPLICA.test(body.replica) ? body.replica : null;
  const title = body.title === undefined ? undefined : lineOf(body.title, TITLE_MAX);
  const tags = body.tags === undefined ? undefined : tagsOf(body.tags);
  // Every change names its own session: a device cannot type in somebody else's name, nor in the server's.
  if (since === null || !ops || !replica || replica === SERVER_REPLICA || title === null || tags === null || ops.some((op) => op.t === 'ins' && op.r !== replica)) {
    return res.status(400).json({ error: 'replica, since and ops of that replica required' });
  }
  let refusedAs: { status: number; body: object } | null = null;
  const check = async (text: string, nextTitle: string): Promise<boolean> => {
    const said = { userId: at.userId, serverId: at.serverId, channelId: at.channelId, content: `${nextTitle}\n${text}`, memberRoles: at.roles };
    if (!await checkEditedContent({ ...said, displayName: () => nameOf(at) }, ioOf(req))) return true;
    refusedAs = { status: 422, body: { error: 'Blocked by the rules of this server', code: 'AUTOMOD_BLOCKED' } };
    return false;
  };
  const written = await ChannelPages.applyLive(at.channelId, String(req.params.id), at.userId, replica, since, ops, BODY_MAX, check, title, tags);
  if (!written.ok) {
    if (written.why === 'refused' && refusedAs) return res.status((refusedAs as { status: number }).status).json((refusedAs as { body: object }).body);
    if (written.why === 'resync') return res.status(409).json({ error: 'Load the page again', code: 'RESYNC' });
    if (written.why === 'too_long') return res.status(413).json({ error: `A text of up to ${BODY_MAX} characters`, code: 'TOO_LONG' });
    if (written.why === 'title_taken') return res.status(409).json({ error: 'There is a page with this title', code: 'TITLE_TAKEN' });
    return res.status(404).json({ error: 'Not found' });
  }
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${at.channelId}`).emit('channel:pages', { channelId: at.channelId, kind: 'page', id: written.page.id, seq: written.seq });
  return res.json({ seq: written.seq, version: written.page.version, title: written.page.title, tags: written.page.tags, missed: written.missed });
});

// POST /:cid/pages/:id/caret  { replica, at } or { replica, gone: true } — D10-04-05: where a writer's caret is.
// `at` names the letter the caret follows in the shared text ([replica, counter], as the changes name letters), or null at
// the start; it says where, never what is written there. Nothing is kept: the room hears it, with who it is, and a caret
// nobody hears of again fades on the devices.
const caretOf = (value: unknown): [string, number] | null | undefined => {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [r, c] = value as [unknown, unknown];
  return typeof r === 'string' && (REPLICA.test(r) || r === SERVER_REPLICA) && Number.isSafeInteger(c) && (c as number) >= 1 ? [r, c as number] : undefined;
};
router.post('/:cid/pages/:id/caret', authMiddleware, limits.pageCarets(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const body = bodyOf(req);
  const replica = typeof body.replica === 'string' && REPLICA.test(body.replica) ? body.replica : null;
  const gone = body.gone === true && Object.keys(body).length === 2;
  const caret = gone ? null : caretOf(body.at);
  if (!replica || replica === SERVER_REPLICA || (!gone && (caret === undefined || Object.keys(body).length !== 2))) {
    return res.status(400).json({ error: 'replica and at ([replica, counter] or null), or gone' });
  }
  const id = String(req.params.id);
  if (!await ChannelPages.findPage(at.channelId, id)) return res.status(404).json({ error: 'Not found' });
  const io = req.app.get('io') as { to(room: string): { emit(event: string, payload: unknown): void } } | undefined;
  io?.to(`channel:${at.channelId}`).emit('channel:page-caret', {
    channelId: at.channelId, id, userId: at.userId, name: await nameOf(at), replica, ...(gone ? { gone: true } : { at: caret }),
  });
  return res.status(204).end();
});

router.delete('/:cid/pages/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'remove');
  if (!at) return;
  const id = String(req.params.id);
  const page = await ChannelPages.findPage(at.channelId, id);
  if (!page) return res.status(404).json({ error: 'Not found' });
  if (page.createdBy !== at.userId && !hasPermission(at.perms, PERMS.MANAGE_MESSAGES)) return res.status(403).json({ error: 'No permission' });
  await ChannelPages.deletePage(at.channelId, id);
  announce(req, at, 'page', id);
  return res.json({ ok: true });
});

/** D10-12-07: the pages of the channel that link to this one. */
router.get('/:cid/pages/:id/backlinks', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const page = await ChannelPages.findPage(at.channelId, String(req.params.id));
  if (!page) return res.status(404).json({ error: 'Not found' });
  res.json({ pages: (await ChannelPages.backlinks(at.channelId, page.title)).filter((p) => p.id !== page.id) });
});

router.get('/:cid/pages/:id/versions', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (at) res.json({ versions: await ChannelPages.listVersions(at.channelId, String(req.params.id)) });
});

router.get('/:cid/pages/:id/versions/:version', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (!at) return;
  const version = /^\d{1,9}$/.test(String(req.params.version)) ? Number(req.params.version) : 0;
  const found = await ChannelPages.findVersion(at.channelId, String(req.params.id), version);
  return found ? res.json(found) : res.status(404).json({ error: 'Not found' });
});

/** What is said about a task, checked. `null`: something of it cannot be. */
async function taskOf(at: Place, body: Record<string, unknown>): Promise<TaskChange | null> {
  const change: TaskChange = {};
  if (body.title !== undefined) {
    const title = lineOf(body.title, TASK_MAX);
    if (!title) return null;
    change.title = title;
  }
  if (body.done !== undefined) {
    if (typeof body.done !== 'boolean') return null;
    change.done = body.done;
  }
  // D10-11-04: the column of the board.
  if (body.status !== undefined) {
    if (!(TASK_STATUSES as readonly unknown[]).includes(body.status)) return null;
    change.status = body.status as TaskStatus;
  }
  if (body.dueAt !== undefined) {
    if (body.dueAt !== null && !versionOf(body.dueAt)) return null;
    change.dueAt = body.dueAt as number | null;
  }
  if (body.assigneeId !== undefined) {
    if (body.assigneeId !== null) {
      if (typeof body.assigneeId !== 'string' || !await Members.findOne(body.assigneeId, at.serverId)) return null;
      // Somebody who cannot see the channel is not told of it by a task either.
      if (!await canViewChannel(body.assigneeId, at.serverId, at.channelId)) return null;
    }
    change.assigneeId = body.assigneeId as string | null;
  }
  return change;
}
const BAD_TASK = { error: `A title of up to ${TASK_MAX} characters, somebody who can see the channel, and a time` };

router.get('/:cid/tasks', authMiddleware, async (req, res) => {
  const at = await placeOf(req, res, 'read');
  if (at) res.json({ tasks: await ChannelPages.listTasks(at.channelId), may: await mayOf(at) });
});

router.post('/:cid/tasks', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const task = await taskOf(at, bodyOf(req));
  if (!task?.title) return res.status(400).json(BAD_TASK);
  if (!await wordsAllowed(req, res, at, task.title, true)) return;
  const made = await ChannelPages.createTask(at, at.userId, { title: task.title, assigneeId: task.assigneeId ?? null, dueAt: task.dueAt ?? null });
  if (made.ok) announce(req, at, 'task', made.value.id);
  return answer(res, made, 201);
});

router.patch('/:cid/tasks/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'write');
  if (!at) return;
  const change = await taskOf(at, bodyOf(req));
  const from = versionOf(bodyOf(req).version);
  if (!change || !from || !Object.keys(change).length) return res.status(400).json(BAD_TASK);
  if (change.title && !await wordsAllowed(req, res, at, change.title, false)) return;
  const changed = await ChannelPages.changeTask(at.channelId, String(req.params.id), from, change);
  if (changed.ok) announce(req, at, 'task', changed.value.id);
  return answer(res, changed);
});

router.delete('/:cid/tasks/:id', authMiddleware, limits.write(), async (req, res) => {
  const at = await placeOf(req, res, 'remove');
  if (!at) return;
  const id = String(req.params.id);
  const task = await ChannelPages.findTask(at.channelId, id);
  if (!task) return res.status(404).json({ error: 'Not found' });
  if (task.createdBy !== at.userId && !hasPermission(at.perms, PERMS.MANAGE_MESSAGES)) return res.status(403).json({ error: 'No permission' });
  await ChannelPages.deleteTask(at.channelId, id);
  announce(req, at, 'task', id);
  return res.json({ ok: true });
});

export default router;
