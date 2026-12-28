// server/db/repositories/ChannelPageRepository.ts
// Pages (notes and a wiki) and tasks of a channel (migration 119). Who may do what is decided in routes/channelPages.ts.
//
// Two people changing the same thing: a change names the version it was made from, and one made from an older version is
// refused with what is there now. Nobody writes over what they have not seen.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { likePattern } from '../../lib/pageLinks';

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
        await client.query('DELETE FROM channel_page_versions WHERE "pageId" = $1 AND version <= $2', [id, before.version - VERSIONS_KEPT]);
        const { rows } = await client.query(
          `UPDATE channel_pages SET title = $2, body = $3, "updatedBy" = $4, "updatedAt" = $5, version = version + 1, tags = $6::jsonb, links = $7::jsonb
           WHERE _id = $1 RETURNING *`,
          [id, title, body, by, Date.now(), JSON.stringify(nextTags), JSON.stringify(links)]);
        return { ok: true, value: pageOf(rows[0]) };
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

  async deleteTask(channelId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM channel_tasks WHERE _id = $1 AND "channelId" = $2', [id, channelId])).rowCount ?? 0) > 0;
  }
}

export default new ChannelPageRepository();
