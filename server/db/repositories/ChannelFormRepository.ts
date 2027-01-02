// server/db/repositories/ChannelFormRepository.ts — forms of a channel and their answers (migration 135, lib/channelForms.ts).
// SQL only. One answer per person and form, changed in place; the count of a channel's forms is held in one statement.
import { randomUUID } from 'node:crypto';
import db from '../loader';
import { FORMS_PER_CHANNEL, FORM_VERSIONS_KEPT, type Answers, type Question, type ResponseRow } from '../../lib/channelForms';

type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> };
const pool = (): Pool => (db as unknown as { _pool: Pool })._pool;

export interface ChannelForm {
  id: string;
  serverId: string;
  channelId: string;
  title: string;
  description: string;
  questions: Question[];
  anonymous: boolean;
  closed: boolean;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

const FORM = `_id, "serverId", "channelId", title, description, questions, anonymous, closed, "createdBy", "createdAt", "updatedAt"`;
const formOf = (r: Record<string, unknown>): ChannelForm => ({
  id: String(r._id), serverId: String(r.serverId), channelId: String(r.channelId), title: String(r.title),
  description: String(r.description ?? ''), questions: (r.questions as Question[]) ?? [], anonymous: r.anonymous === true,
  closed: r.closed === true, createdBy: (r.createdBy as string | null) ?? null, createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
});

export const ChannelForms = {
  /** Null when the channel has as many forms as it may. */
  async create(f: Omit<ChannelForm, 'id' | 'closed' | 'createdAt' | 'updatedAt'>, now = Date.now()): Promise<ChannelForm | null> {
    const { rows } = await pool().query(
      `INSERT INTO channel_forms (_id, "serverId", "channelId", title, description, questions, anonymous, closed, "createdBy", "createdAt", "updatedAt")
       SELECT $1, $2, $3, $4, $5, $6::jsonb, $7, FALSE, $8, $9, $9
       WHERE (SELECT count(*) FROM channel_forms WHERE "channelId" = $3) < $10
       RETURNING ${FORM}`,
      [randomUUID(), f.serverId, f.channelId, f.title, f.description, JSON.stringify(f.questions), f.anonymous, f.createdBy, now, FORMS_PER_CHANNEL]);
    return rows[0] ? formOf(rows[0]) : null;
  },

  /** The forms of a channel, newest first, with how many answered and whether `userId` did. */
  async list(channelId: string, userId: string): Promise<Array<ChannelForm & { responses: number; answered: boolean }>> {
    const { rows } = await pool().query(
      `SELECT ${FORM.split(', ').map((c) => `f.${c}`).join(', ')},
              (SELECT count(*)::int FROM channel_form_responses r WHERE r."formId" = f._id) AS responses,
              EXISTS (SELECT 1 FROM channel_form_responses r WHERE r."formId" = f._id AND r."userId" = $2) AS answered
       FROM channel_forms f WHERE f."channelId" = $1 ORDER BY f."createdAt" DESC`, [channelId, userId]);
    return rows.map((r) => ({ ...formOf(r), responses: Number(r.responses), answered: r.answered === true }));
  },

  async get(id: string, channelId: string): Promise<ChannelForm | null> {
    const { rows } = await pool().query(`SELECT ${FORM} FROM channel_forms WHERE _id = $1 AND "channelId" = $2`, [id, channelId]);
    return rows[0] ? formOf(rows[0]) : null;
  },

  /**
   * Changes what is given. Questions change only while nobody has answered, in the same statement that checks it, so
   * that no answer is kept to a question that is no longer asked. 'answered' says that was why nothing changed.
   * When what is asked or how changes, the form as it was is kept among its earlier versions (migration 148), in the
   * same statement and only when the change is made; the newest FORM_VERSIONS_KEPT of them stay. Opening or closing it
   * keeps none.
   */
  async update(id: string, channelId: string, change: Partial<Pick<ChannelForm, 'title' | 'description' | 'questions' | 'anonymous' | 'closed'>>, now = Date.now()):
    Promise<ChannelForm | 'answered' | null> {
    const sets: string[] = []; const params: unknown[] = [id, channelId, now];
    const differs: string[] = [];
    const put = (column: string, value: unknown, cast = '', kept = true) => {
      params.push(value); sets.push(`${column} = $${params.length}${cast}`);
      if (kept) differs.push(`b.${column} IS DISTINCT FROM $${params.length}${cast}`);
    };
    if (change.title !== undefined) put('title', change.title);
    if (change.description !== undefined) put('description', change.description);
    if (change.questions !== undefined) put('questions', JSON.stringify(change.questions), '::jsonb');
    if (change.anonymous !== undefined) put('anonymous', change.anonymous);
    if (change.closed !== undefined) put('closed', change.closed, '', false);
    // Who answered is shown only if the form says so: once anyone answered, an anonymous form stays anonymous.
    const guarded = change.questions !== undefined || change.anonymous === false;
    const guard = guarded ? 'AND NOT EXISTS (SELECT 1 FROM channel_form_responses r WHERE r."formId" = channel_forms._id)' : '';
    const update = `UPDATE channel_forms SET ${[...sets, '"updatedAt" = $3'].join(', ')} WHERE _id = $1 AND "channelId" = $2 ${guard} RETURNING ${FORM}`;
    // The form as it was is read in the statement's own snapshot (a lock there would skip the row the statement itself
    // changes). Two changes of one form at the same moment may number the same version; the first is kept, the other not.
    const sql = differs.length
      ? `WITH b AS (SELECT * FROM channel_forms WHERE _id = $1 AND "channelId" = $2),
         n AS (SELECT COALESCE(max(version), 0) + 1 AS version FROM channel_form_versions WHERE "formId" = $1),
         kept AS (INSERT INTO channel_form_versions ("channelId", "formId", version, title, description, questions, anonymous, "savedAt")
           SELECT b."channelId", b._id, n.version, b.title, b.description, b.questions, b.anonymous, b."updatedAt" FROM b, n
           WHERE (${differs.join(' OR ')})
           ${guarded ? 'AND NOT EXISTS (SELECT 1 FROM channel_form_responses r WHERE r."formId" = b._id)' : ''}
           ON CONFLICT ("formId", version) DO NOTHING RETURNING version),
         pruned AS (DELETE FROM channel_form_versions WHERE "formId" = $1 AND version <= (SELECT version FROM kept) - ${FORM_VERSIONS_KEPT})
         ${update}`
      : update;
    const { rows } = await pool().query(sql, params);
    if (rows[0]) return formOf(rows[0]);
    return guard && await this.get(id, channelId) ? 'answered' : null;
  },

  /** The earlier versions of a form of this channel, the newest first; null when there is no such form. */
  async versions(id: string, channelId: string): Promise<Array<{ version: number; title: string; questions: number; savedAt: number }> | null> {
    const { rows } = await pool().query(
      `SELECT f._id, v.version, v.title, jsonb_array_length(v.questions) AS questions, v."savedAt"
       FROM channel_forms f LEFT JOIN channel_form_versions v ON v."formId" = f._id AND v."channelId" = f."channelId"
       WHERE f._id = $1 AND f."channelId" = $2 ORDER BY v.version DESC NULLS LAST LIMIT $3`, [id, channelId, FORM_VERSIONS_KEPT]);
    if (!rows.length) return null;
    return rows.filter((r) => r.version != null)
      .map((r) => ({ version: Number(r.version), title: String(r.title), questions: Number(r.questions), savedAt: Number(r.savedAt) }));
  },

  /** One earlier version of a form of this channel, as it was; null when there is none. */
  async version(id: string, channelId: string, version: number):
    Promise<{ version: number; title: string; description: string; questions: Question[]; anonymous: boolean; savedAt: number } | null> {
    const { rows: [row] } = await pool().query(
      `SELECT v.version, v.title, v.description, v.questions, v.anonymous, v."savedAt" FROM channel_form_versions v
       JOIN channel_forms f ON f._id = v."formId" WHERE v."formId" = $1 AND v."channelId" = $2 AND f."channelId" = $2 AND v.version = $3`, [id, channelId, version]);
    return row ? {
      version: Number(row.version), title: String(row.title), description: String(row.description ?? ''),
      questions: (row.questions as Question[]) ?? [], anonymous: row.anonymous === true, savedAt: Number(row.savedAt),
    } : null;
  },

  /** Removes a form of this channel with its answers (by FK CASCADE) and its earlier versions, in one statement. */
  async remove(id: string, channelId: string): Promise<boolean> {
    const { rows } = await pool().query(
      `WITH gone AS (DELETE FROM channel_forms WHERE _id = $1 AND "channelId" = $2 RETURNING _id),
       earlier AS (DELETE FROM channel_form_versions WHERE "formId" IN (SELECT _id FROM gone) AND "channelId" = $2)
       SELECT count(*)::int AS n FROM gone`, [id, channelId]);
    return Number(rows[0]?.n ?? 0) > 0;
  },

  async answersOf(formId: string, userId: string): Promise<{ answers: Answers; updatedAt: number } | null> {
    const { rows } = await pool().query('SELECT answers, "updatedAt" FROM channel_form_responses WHERE "formId" = $1 AND "userId" = $2', [formId, userId]);
    return rows[0] ? { answers: rows[0].answers as Answers, updatedAt: Number(rows[0].updatedAt) } : null;
  },

  /** Keeps the person's answer, only while the form is open; false when it was closed meanwhile. */
  async answer(formId: string, userId: string, answers: Answers, now = Date.now()): Promise<boolean> {
    const { rowCount } = await pool().query(
      `INSERT INTO channel_form_responses ("formId", "userId", answers, "createdAt", "updatedAt")
       SELECT $1, $2, $3::jsonb, $4, $4 WHERE EXISTS (SELECT 1 FROM channel_forms WHERE _id = $1 AND NOT closed)
       ON CONFLICT ("formId", "userId") DO UPDATE SET answers = EXCLUDED.answers, "updatedAt" = EXCLUDED."updatedAt"
       WHERE EXISTS (SELECT 1 FROM channel_forms WHERE _id = $1 AND NOT closed)`,
      [formId, userId, JSON.stringify(answers), now]);
    return (rowCount ?? 0) > 0;
  },

  async withdraw(formId: string, userId: string): Promise<boolean> {
    const { rowCount } = await pool().query('DELETE FROM channel_form_responses WHERE "formId" = $1 AND "userId" = $2', [formId, userId]);
    return (rowCount ?? 0) > 0;
  },

  /** Every answer, oldest first, with the name the person has now. */
  async responses(formId: string): Promise<ResponseRow[]> {
    const { rows } = await pool().query(
      `SELECT r."userId", COALESCE(NULLIF(u."displayName", ''), u.username) AS name, r.answers, r."updatedAt"
       FROM channel_form_responses r LEFT JOIN users u ON u._id = r."userId" WHERE r."formId" = $1 ORDER BY r."createdAt"`, [formId]);
    return rows.map((r) => ({ userId: String(r.userId), name: (r.name as string | null) ?? null, answers: r.answers as Answers, updatedAt: Number(r.updatedAt) }));
  },
};
