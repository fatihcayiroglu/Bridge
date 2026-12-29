// server/db/repositories/ChannelPageRepository.ts
// Pages (notes and a wiki) and tasks of a channel (migration 119). Who may do what is decided in routes/channelPages.ts.
//
// Two people changing the same thing: a change names the version it was made from, and one made from an older version is
// refused with what is there now. Nobody writes over what they have not seen.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { likePattern, linksOf } from '../../lib/pageLinks';
import { CrdtError, applyOp, compact, decodeDoc, docFromText, encodeDoc, opsToText, textOf, type CrdtDoc, type CrdtOp } from '../../lib/pageCrdt';

export const PAGES_MAX = 500;
export const TASKS_MAX = 1000;
/** How many earlier versions of a page are kept. */
export const VERSIONS_KEPT = 50;

export interface PageHead { id: string; title: string; version: number; updatedBy: string | null; updatedAt: number; tags: string[] }
export interface Page extends PageHead { channelId: string; body: string; createdBy: string | null; createdAt: number; links: string[] }
export interface PageVersion { version: number; title: string; savedBy: string | null; savedAt: number }
export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;
export type TaskStatus = typeof TASK_STATUSES[number];
export interface Task {
  id: string; channelId: string; title: string; done: boolean; status: TaskStatus; assigneeId: string | null; dueAt: number | null;
  version: number; createdBy: string | null; createdAt: number; updatedAt: number;
}
export interface TaskChange { title?: string; done?: boolean; status?: TaskStatus; assigneeId?: string | null; dueAt?: number | null }
export interface PageHit extends PageHead { snippet: string }

// ── Typing together (D10-11-11, D10-12-11; migration 140, lib/pageCrdt.ts) ──
/** The editing session of the server, for changes it makes itself (a whole page saved the old way). */
export const SERVER_REPLICA = 'bridge-server';
/** Changes kept for devices that catch up; older ones are compacted into the shared text. */
export const OPS_KEPT = 400;
/** How often a page typed together keeps an earlier version, at most. */
export const LIVE_HISTORY_EVERY_MS = 10 * 60_000;
export interface LiveState { seq: number; compactedSeq: number; state: string; version: number; title: string; tags: string[] }
export interface LiveChange { seq: number; replica: string; ops: CrdtOp[] }
export interface LiveChanges { seq: number; changes: LiveChange[]; version: number; title: string; tags: string[] }
export type LiveWritten =
  | { ok: true; page: Page; seq: number; missed: LiveChange[] }
  | { ok: false; why: 'not_found' | 'resync' | 'too_long' | 'refused' | 'title_taken' };
export type Written<T> = { ok: true; value: T } | { ok: false; why: 'not_found' | 'full' | 'title_taken' } | { ok: false; why: 'changed'; value: T };

type Row = Record<string, unknown>;
const maybe = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
const headOf = (row: Row): PageHead => ({
  id: String(row._id), title: String(row.title), version: Number(row.version), updatedBy: maybe(row.updatedBy), updatedAt: Number(row.updatedAt),
  tags: list(row.tags),
});
const pageOf = (row: Row): Page => ({
  ...headOf(row), channelId: String(row.channelId), body: String(row.body), createdBy: maybe(row.createdBy), createdAt: Number(row.createdAt),
  links: list(row.links),
});
const taskOf = (row: Row): Task => ({
  id: String(row._id), channelId: String(row.channelId), title: String(row.title), done: row.done === true,
  status: (TASK_STATUSES as readonly string[]).includes(String(row.status)) ? row.status as TaskStatus : row.done === true ? 'done' : 'todo',
  assigneeId: maybe(row.assigneeId),
  dueAt: row.dueAt === null ? null : Number(row.dueAt), version: Number(row.version), createdBy: maybe(row.createdBy),
  createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
});
const isTaken = (err: unknown): boolean => (err as { code?: string }).code === '23505';

type Client = { query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount?: number | null }> };
interface LiveRow { seq: number; compactedSeq: number; state: string; historyAt: number }

const changeOf = (row: Row): LiveChange => ({ seq: Number(row.seq), replica: String(row.replica), ops: JSON.parse(String(row.ops)) as CrdtOp[] });

/** The live row of a page (the page is locked by the caller), made from its text when there is none yet. */
async function liveRow(client: Client, id: string, body: string): Promise<LiveRow> {
  const { rows: [found] } = await client.query('SELECT seq, "compactedSeq", state, "historyAt" FROM channel_page_live WHERE "pageId" = $1 FOR UPDATE', [id]);
  if (found) return { seq: Number(found.seq), compactedSeq: Number(found.compactedSeq), state: String(found.state), historyAt: Number(found.historyAt) };
  const state = encodeDoc(docFromText(body, SERVER_REPLICA));
  const now = Date.now();
  // No version kept yet: the first change typed together keeps the text as it was before (historyAt 0).
  await client.query('INSERT INTO channel_page_live ("pageId", seq, "compactedSeq", state, "historyAt", "updatedAt") VALUES ($1, 0, 0, $2, 0, $3)', [id, state, now]);
  return { seq: 0, compactedSeq: 0, state, historyAt: 0 };
}

/**
 * Keeps the newest VERSIONS_KEPT earlier versions. Counted by rows, not by number: typed together, the number of a page
 * grows with every batch of keys, and a limit by number would throw away the versions kept a few minutes before.
 */
async function pruneVersions(client: Client, id: string): Promise<void> {
  await client.query(
    `DELETE FROM channel_page_versions WHERE "pageId" = $1 AND version NOT IN
       (SELECT version FROM channel_page_versions WHERE "pageId" = $1 ORDER BY version DESC LIMIT $2)`, [id, VERSIONS_KEPT]);
}

/** Keeps the shared text; past OPS_KEPT changes, the oldest are dropped and the text is compacted to that point. */
async function saveLive(client: Client, id: string, doc: CrdtDoc, seq: number, compactedSeq: number, historyAt: number, now: number): Promise<void> {
  let state = doc;
  let compactedTo = compactedSeq;
  if (seq - compactedSeq > OPS_KEPT) {
    compactedTo = seq;
    state = compact(doc);
    await client.query('DELETE FROM channel_page_ops WHERE "pageId" = $1 AND seq <= $2', [id, compactedTo]);
  }
  await client.query('UPDATE channel_page_live SET seq = $2, "compactedSeq" = $3, state = $4, "historyAt" = $5, "updatedAt" = $6 WHERE "pageId" = $1',
    [id, seq, compactedTo, encodeDoc(state), historyAt, now]);
}

/** A page saved whole: if it is being typed together, its shared text becomes the saved text by a change of the server's. */
async function followLive(client: Client, id: string, body: string): Promise<void> {
  const { rows: [found] } = await client.query('SELECT seq, "compactedSeq", state, "historyAt" FROM channel_page_live WHERE "pageId" = $1 FOR UPDATE', [id]);
  if (!found) return;
  const doc = decodeDoc(String(found.state)) ?? docFromText('', SERVER_REPLICA);
  const ops = opsToText(doc, SERVER_REPLICA, body);
  if (!ops.length) return;
  const seq = Number(found.seq) + 1;
  const now = Date.now();
  await client.query('INSERT INTO channel_page_ops ("pageId", seq, replica, ops, "createdAt") VALUES ($1, $2, $3, $4, $5)', [id, seq, SERVER_REPLICA, JSON.stringify(ops), now]);
  await saveLive(client, id, doc, seq, Number(found.compactedSeq), Number(found.historyAt), now);
}

/** One at a time for a channel, so that the limits hold for people who write at once. */
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 119))';

class ChannelPageRepository {
  async listPages(channelId: string): Promise<PageHead[]> {
    const { rows } = await pool.query(
      'SELECT _id, title, version, "updatedBy", "updatedAt", tags FROM channel_pages WHERE "channelId" = $1 ORDER BY lower(title), _id', [channelId]);
    return rows.map(headOf);
  }

  async findPage(channelId: string, id: string): Promise<Page | null> {
    const { rows } = await pool.query('SELECT * FROM channel_pages WHERE _id = $1 AND "channelId" = $2', [id, channelId]);
    return rows[0] ? pageOf(rows[0]) : null;
  }

  async createPage(at: { serverId: string; channelId: string }, by: string, title: string, body: string, tags: string[] = [], links: string[] = []): Promise<Written<Page>> {
    const now = Date.now();
    try {
      return await withTransaction(async (client) => {
        await client.query(LOCK, [at.channelId]);
        const { rows: [count] } = await client.query('SELECT count(*)::int AS n FROM channel_pages WHERE "channelId" = $1', [at.channelId]);
        if (count.n >= PAGES_MAX) return { ok: false, why: 'full' };
        const { rows } = await client.query(
          `INSERT INTO channel_pages (_id, "serverId", "channelId", title, body, "createdBy", "updatedBy", "createdAt", "updatedAt", tags, links)
           VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $7, $8::jsonb, $9::jsonb) RETURNING *`,
          [uuidv4(), at.serverId, at.channelId, title, body, by, now, JSON.stringify(tags), JSON.stringify(links)]);
        return { ok: true, value: pageOf(rows[0]) };
      });
    } catch (err) {
      if (!isTaken(err)) throw err;
      // The same words of the same person once more: the answer to the first try was lost on its way.
      const same = await withTransaction(async (client) => (await client.query(
        'SELECT * FROM channel_pages WHERE "channelId" = $1 AND title = $2 AND body = $3 AND "createdBy" = $4 AND version = 1', [at.channelId, title, body, by])).rows[0]);
      return same ? { ok: true, value: pageOf(same) } : { ok: false, why: 'title_taken' };
    }
  }

  /** What was there goes to the earlier versions. */
  /** `tags` undefined keeps the tags as they are. */
  async changePage(channelId: string, id: string, by: string, from: number, title: string, body: string, tags?: string[], links: string[] = []): Promise<Written<Page>> {
    try {
      return await withTransaction(async (client) => {
        const { rows: [now] } = await client.query('SELECT * FROM channel_pages WHERE _id = $1 AND "channelId" = $2 FOR UPDATE', [id, channelId]);
        if (!now) return { ok: false, why: 'not_found' };
        const before = pageOf(now);
        if (before.version !== from) return { ok: false, why: 'changed', value: before };
        const nextTags = tags ?? before.tags;
        if (before.title === title && before.body === body && JSON.stringify(before.tags) === JSON.stringify(nextTags)) return { ok: true, value: before };
        await client.query(
          'INSERT INTO channel_page_versions ("pageId", version, title, body, "savedBy", "savedAt") VALUES ($1, $2, $3, $4, $5, $6)',
          [id, before.version, before.title, before.body, before.updatedBy, before.updatedAt]);
        await pruneVersions(client, id);
        const { rows } = await client.query(
          `UPDATE channel_pages SET title = $2, body = $3, "updatedBy" = $4, "updatedAt" = $5, version = version + 1, tags = $6::jsonb, links = $7::jsonb
           WHERE _id = $1 RETURNING *`,
          [id, title, body, by, Date.now(), JSON.stringify(nextTags), JSON.stringify(links)]);
        // A page saved whole (an older client, a device that was offline) while others type in it: the shared text
        // follows, as a change of the server's own, so that nobody typing loses it or writes it over.
        await followLive(client, id, body);
        return { ok: true, value: pageOf(rows[0]) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'title_taken' };
      throw err;
    }
  }

  /** The shared text of a page, started from its text the first time anybody types in it together. */
  async liveOf(channelId: string, id: string): Promise<LiveState | null> {
    return withTransaction(async (client) => {
      const { rows: [row] } = await client.query('SELECT * FROM channel_pages WHERE _id = $1 AND "channelId" = $2 FOR UPDATE', [id, channelId]);
      if (!row) return null;
      const page = pageOf(row);
      const live = await liveRow(client, id, page.body);
      return { seq: live.seq, compactedSeq: live.compactedSeq, state: live.state, version: page.version, title: page.title, tags: page.tags };
    });
  }

  /** The changes after `since`, or null when they were compacted away (the device loads the shared text again). */
  async changesSince(channelId: string, id: string, since: number): Promise<LiveChanges | null | 'not_found'> {
    const { rows: [live] } = await pool.query(
      `SELECT l.seq, l."compactedSeq", p.version, p.title, p.tags FROM channel_pages p LEFT JOIN channel_page_live l ON l."pageId" = p._id
       WHERE p._id = $1 AND p."channelId" = $2`, [id, channelId]);
    if (!live) return 'not_found';
    // The title and the tags as they are now come along: they are not changes of the text.
    const now = { version: Number(live.version), title: String(live.title), tags: list(live.tags) };
    if (live.seq === null || live.seq === undefined) return { seq: 0, changes: [], ...now };
    if (since < Number(live.compactedSeq) || since > Number(live.seq)) return null;
    const { rows } = await pool.query('SELECT seq, replica, ops FROM channel_page_ops WHERE "pageId" = $1 AND seq > $2 ORDER BY seq', [id, since]);
    return { seq: Number(live.seq), changes: rows.map(changeOf), ...now };
  }

  /**
   * Takes in changes typed on a device that had the shared text as of `since`. One at a time for a page: the server's
   * order is everybody's. The text that comes out passes `check` (the rules of the channel) before anything is kept;
   * a title, when given, changes with it. Answers with what the device missed meanwhile.
   */
  async applyLive(channelId: string, id: string, by: string, replica: string, since: number, ops: CrdtOp[], limit: number,
    check: (text: string, title: string) => Promise<boolean>, title?: string, tags?: string[]): Promise<LiveWritten> {
    try {
      return await withTransaction(async (client) => {
        const { rows: [row] } = await client.query('SELECT * FROM channel_pages WHERE _id = $1 AND "channelId" = $2 FOR UPDATE', [id, channelId]);
        if (!row) return { ok: false, why: 'not_found' };
        const before = pageOf(row);
        const live = await liveRow(client, id, before.body);
        if (since < live.compactedSeq || since > live.seq) return { ok: false, why: 'resync' };
        const doc = decodeDoc(live.state) ?? docFromText(before.body, SERVER_REPLICA);
        try { for (const op of ops) applyOp(doc, op); } catch (err) {
          if (err instanceof CrdtError) return { ok: false, why: err.code === 'too_big' ? 'too_long' : 'resync' };
          throw err;
        }
        const text = textOf(doc);
        if (text.length > limit) return { ok: false, why: 'too_long' };
        const nextTitle = title ?? before.title;
        const nextTags = tags ?? before.tags;
        if (!await check(text, nextTitle)) return { ok: false, why: 'refused' };
        const now = Date.now();
        const seq = live.seq + 1;
        await client.query('INSERT INTO channel_page_ops ("pageId", seq, replica, ops, "createdAt") VALUES ($1, $2, $3, $4, $5)', [id, seq, replica, JSON.stringify(ops), now]);
        let historyAt = live.historyAt;
        // Typed together, a page keeps an earlier version every few minutes instead of at every key, and whenever
        // somebody else begins to change it: what one person wrote is never lost in another's typing.
        const another = before.updatedBy !== null && before.updatedBy !== by;
        if ((another || now - live.historyAt >= LIVE_HISTORY_EVERY_MS) && (text !== before.body || nextTitle !== before.title)) {
          await client.query(
            'INSERT INTO channel_page_versions ("pageId", version, title, body, "savedBy", "savedAt") VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING',
            [id, before.version, before.title, before.body, before.updatedBy, before.updatedAt]);
          await pruneVersions(client, id);
          historyAt = now;
        }
        const { rows: [page] } = await client.query(
          `UPDATE channel_pages SET title = $2, body = $3, "updatedBy" = $4, "updatedAt" = $5, version = version + 1, links = $6::jsonb, tags = $7::jsonb
           WHERE _id = $1 RETURNING *`, [id, nextTitle, text, by, now, JSON.stringify(linksOf(text)), JSON.stringify(nextTags)]);
        await saveLive(client, id, doc, seq, live.compactedSeq, historyAt, now);
        const { rows } = await client.query('SELECT seq, replica, ops FROM channel_page_ops WHERE "pageId" = $1 AND seq > $2 AND seq < $3 ORDER BY seq', [id, since, seq]);
        return { ok: true, page: pageOf(page), seq, missed: rows.map(changeOf) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'title_taken' };
      throw err;
    }
  }

  async deletePage(channelId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM channel_pages WHERE _id = $1 AND "channelId" = $2', [id, channelId])).rowCount ?? 0) > 0;
  }

  /** Earlier ones, the newest first. */
  async listVersions(channelId: string, id: string): Promise<PageVersion[]> {
    const { rows } = await pool.query(
      `SELECT v.version, v.title, v."savedBy", v."savedAt" FROM channel_page_versions v JOIN channel_pages p ON p._id = v."pageId"
       WHERE p._id = $1 AND p."channelId" = $2 ORDER BY v.version DESC`, [id, channelId]);
    return rows.map((row) => ({ version: Number(row.version), title: String(row.title), savedBy: maybe(row.savedBy), savedAt: Number(row.savedAt) }));
  }

  async findVersion(channelId: string, id: string, version: number): Promise<{ title: string; body: string } | null> {
    const { rows } = await pool.query(
      `SELECT v.title, v.body FROM channel_page_versions v JOIN channel_pages p ON p._id = v."pageId"
       WHERE p._id = $1 AND p."channelId" = $2 AND v.version = $3`, [id, channelId, version]);
    return rows[0] ? { title: String(rows[0].title), body: String(rows[0].body) } : null;
  }

  /** What is open first, by when it is due; then what was done last. */
  async listTasks(channelId: string): Promise<Task[]> {
    const { rows } = await pool.query(
      `SELECT * FROM channel_tasks WHERE "channelId" = $1
       ORDER BY done, CASE WHEN done THEN -"updatedAt" END, "dueAt" NULLS LAST, "createdAt", _id`, [channelId]);
    return rows.map(taskOf);
  }

  async findTask(channelId: string, id: string): Promise<Task | null> {
    const { rows } = await pool.query('SELECT * FROM channel_tasks WHERE _id = $1 AND "channelId" = $2', [id, channelId]);
    return rows[0] ? taskOf(rows[0]) : null;
  }

  async createTask(at: { serverId: string; channelId: string }, by: string, task: { title: string; assigneeId: string | null; dueAt: number | null }): Promise<Written<Task>> {
    const now = Date.now();
    return withTransaction(async (client) => {
      await client.query(LOCK, [at.channelId]);
      const { rows: [count] } = await client.query('SELECT count(*)::int AS n FROM channel_tasks WHERE "channelId" = $1', [at.channelId]);
      if (count.n >= TASKS_MAX) return { ok: false, why: 'full' };
      const { rows } = await client.query(
        `INSERT INTO channel_tasks (_id, "serverId", "channelId", title, "assigneeId", "dueAt", "createdBy", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *`,
        [uuidv4(), at.serverId, at.channelId, task.title, task.assigneeId, task.dueAt, by, now]);
      return { ok: true, value: taskOf(rows[0]) };
    });
  }

  async changeTask(channelId: string, id: string, from: number, change: TaskChange): Promise<Written<Task>> {
    return withTransaction(async (client) => {
      const { rows: [now] } = await client.query('SELECT * FROM channel_tasks WHERE _id = $1 AND "channelId" = $2 FOR UPDATE', [id, channelId]);
      if (!now) return { ok: false, why: 'not_found' };
      const before = taskOf(now);
      if (before.version !== from) return { ok: false, why: 'changed', value: before };
      const next = { ...before, ...change };
      // Done and the column of the board say the same: a task moved to Done is done, one taken out of it is not.
      if (change.status !== undefined) next.done = change.status === 'done';
      else if (change.done !== undefined) next.status = change.done ? 'done' : before.status === 'done' ? 'todo' : before.status;
      const { rows } = await client.query(
        `UPDATE channel_tasks SET title = $2, done = $3, "assigneeId" = $4, "dueAt" = $5, "updatedAt" = $6, version = version + 1, status = $7
         WHERE _id = $1 RETURNING *`, [id, next.title, next.done, next.assigneeId, next.dueAt, Date.now(), next.status]);
      return { ok: true, value: taskOf(rows[0]) };
    });
  }

  /** Pages of the channel that link to `title`. */
  async backlinks(channelId: string, title: string): Promise<PageHead[]> {
    const { rows } = await pool.query(
      `SELECT _id, title, version, "updatedBy", "updatedAt", tags FROM channel_pages
       WHERE "channelId" = $1 AND links ? $2 ORDER BY lower(title), _id`, [channelId, title.toLowerCase()]);
    return rows.map(headOf);
  }

  /** Titles, tags and links of every page of the channel, without the texts. */
  async linkMap(channelId: string): Promise<Array<{ id: string; title: string; tags: string[]; links: string[] }>> {
    const { rows } = await pool.query('SELECT _id, title, tags, links FROM channel_pages WHERE "channelId" = $1 ORDER BY lower(title), _id', [channelId]);
    return rows.map((row) => ({ id: String(row._id), title: String(row.title), tags: list(row.tags), links: list(row.links) }));
  }

  /** Pages of these channels whose title or text holds `q` and that carry `tag`, each given or not; the newest first. */
  async search(channelIds: string[], q: string | null, tag: string | null, limit: number): Promise<Array<PageHit & { channelId: string }>> {
    if (!channelIds.length) return [];
    const { rows } = await pool.query(
      `SELECT _id, "channelId", title, version, "updatedBy", "updatedAt", tags,
              substr(body, greatest(1, CASE WHEN $5::text IS NULL THEN 1 ELSE strpos(lower(body), lower($5)) - 60 END), 160) AS snippet
       FROM channel_pages
       WHERE "channelId" = ANY($1) AND ($2::text IS NULL OR title ILIKE $2 OR body ILIKE $2) AND ($3::text IS NULL OR tags ? $3)
       ORDER BY "updatedAt" DESC, _id LIMIT $4`, [channelIds, q ? likePattern(q) : null, tag, limit, q || null]);
    return rows.map((row) => ({ ...headOf(row), channelId: String(row.channelId), snippet: String(row.snippet ?? '') }));
  }

  /**
   * The pages of these channels that fit the words of a question best (D10-13-12): a word in the title counts three
   * times, in the body once; the newest page wins a tie. With the beginning of each page, at most `chars` long.
   */
  async forQuestion(channelIds: string[], words: string[], limit: number, chars: number): Promise<Array<{ id: string; channelId: string; title: string; text: string }>> {
    if (!channelIds.length || !words.length) return [];
    const patterns = words.map((w) => likePattern(w));
    const { rows } = await pool.query(
      `SELECT p._id, p."channelId", p.title, substr(p.body, 1, $4) AS text,
              (SELECT sum(CASE WHEN p.title ILIKE w THEN 3 ELSE 0 END + CASE WHEN p.body ILIKE w THEN 1 ELSE 0 END)
                 FROM unnest($2::text[]) AS w) AS score
       FROM channel_pages p
       WHERE p."channelId" = ANY($1) AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS w WHERE p.title ILIKE w OR p.body ILIKE w)
       ORDER BY score DESC, p."updatedAt" DESC, p._id LIMIT $3`, [channelIds, patterns, limit, chars]);
    return rows.map((row) => ({ id: String(row._id), channelId: String(row.channelId), title: String(row.title), text: String(row.text ?? '') }));
  }

  async deleteTask(channelId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM channel_tasks WHERE _id = $1 AND "channelId" = $2', [id, channelId])).rowCount ?? 0) > 0;
  }
}

export default new ChannelPageRepository();
