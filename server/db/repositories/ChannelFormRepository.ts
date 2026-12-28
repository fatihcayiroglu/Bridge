// server/db/repositories/ChannelFormRepository.ts — forms of a channel and their answers (migration 135, lib/channelForms.ts).
// SQL only. One answer per person and form, changed in place; the count of a channel's forms is held in one statement.
import { randomUUID } from 'node:crypto';
import db from '../loader';
import { FORMS_PER_CHANNEL, type Answers, type Question, type ResponseRow } from '../../lib/channelForms';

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
   */
  async update(id: string, channelId: string, change: Partial<Pick<ChannelForm, 'title' | 'description' | 'questions' | 'anonymous' | 'closed'>>, now = Date.now()):
    Promise<ChannelForm | 'answered' | null> {
    const sets: string[] = []; const params: unknown[] = [id, channelId, now];
    const put = (column: string, value: unknown, cast = '') => { params.push(value); sets.push(`${column} = $${params.length}${cast}`); };
    if (change.title !== undefined) put('title', change.title);
    if (change.description !== undefined) put('description', change.description);
    if (change.questions !== undefined) put('questions', JSON.stringify(change.questions), '::jsonb');
    if (change.anonymous !== undefined) put('anonymous', change.anonymous);
    if (change.closed !== undefined) put('closed', change.closed);
    // Who answered is shown only if the form says so: once anyone answered, an anonymous form stays anonymous.
    const guard = change.questions !== undefined || change.anonymous === false
      ? 'AND NOT EXISTS (SELECT 1 FROM channel_form_responses r WHERE r."formId" = channel_forms._id)' : '';
    const { rows } = await pool().query(
      `UPDATE channel_forms SET ${[...sets, '"updatedAt" = $3'].join(', ')} WHERE _id = $1 AND "channelId" = $2 ${guard} RETURNING ${FORM}`, params);
    if (rows[0]) return formOf(rows[0]);
    return guard && await this.get(id, channelId) ? 'answered' : null;
  },

  async remove(id: string, channelId: string): Promise<boolean> {
    const { rowCount } = await pool().query('DELETE FROM channel_forms WHERE _id = $1 AND "channelId" = $2', [id, channelId]);
    return (rowCount ?? 0) > 0;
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
