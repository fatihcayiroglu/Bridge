// server/db/repositories/FeedbackRepository.ts — feedback to the operators (migration 125; routes/feedback.ts).
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';

export type FeedbackKind = 'problem' | 'idea' | 'praise';

export interface FeedbackRow {
  _id: string;
  userId: string | null;
  kind: FeedbackKind;
  area: string | null;
  body: string;
  diagnostics: Record<string, string> | null;
  createdAt: number;
  closedAt: number | null;
  answeredAt?: number | null;
  seenAt?: number | null;
}

export interface FeedbackReply {
  _id: string;
  feedbackId: string;
  fromSupport: boolean;
  authorId: string | null;
  body: string;
  createdAt: number;
}

const COLUMNS = `_id, "userId", kind, area, body, diagnostics, "createdAt", "closedAt", "answeredAt", "seenAt"`;
const REPLY_COLUMNS = `_id, "feedbackId", "fromSupport", "authorId", body, "createdAt"`;

function reply(raw: Record<string, unknown>): FeedbackReply {
  return {
    _id: String(raw._id), feedbackId: String(raw.feedbackId), fromSupport: raw.fromSupport === true,
    authorId: raw.authorId == null ? null : String(raw.authorId), body: String(raw.body), createdAt: Number(raw.createdAt),
  };
}

function row(raw: Record<string, unknown>): FeedbackRow {
  return {
    _id: String(raw._id), userId: raw.userId == null ? null : String(raw.userId), kind: raw.kind as FeedbackKind,
    area: raw.area == null ? null : String(raw.area), body: String(raw.body),
    diagnostics: (raw.diagnostics as Record<string, string> | null) ?? null,
    createdAt: Number(raw.createdAt), closedAt: raw.closedAt == null ? null : Number(raw.closedAt),
    answeredAt: raw.answeredAt == null ? null : Number(raw.answeredAt), seenAt: raw.seenAt == null ? null : Number(raw.seenAt),
  };
}

export class FeedbackRepository {
  async add(entry: Omit<FeedbackRow, '_id' | 'createdAt' | 'closedAt'>, now = Date.now()): Promise<FeedbackRow> {
    const { rows } = await pool.query(
      `INSERT INTO feedback (_id, "userId", kind, area, body, diagnostics, "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [uuidv4(), entry.userId, entry.kind, entry.area, entry.body, entry.diagnostics ? JSON.stringify(entry.diagnostics) : null, now]);
    return row(rows[0]);
  }

  /** The newest first; open ones only unless asked. */
  async list(options: { includeClosed?: boolean; before?: number; limit?: number } = {}): Promise<FeedbackRow[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM feedback
        WHERE ($1::boolean OR "closedAt" IS NULL) AND ($2::bigint IS NULL OR "createdAt" < $2)
        ORDER BY "createdAt" DESC, _id DESC LIMIT $3`,
      [options.includeClosed === true, options.before ?? null, limit]);
    return rows.map(row);
  }

  async find(id: string): Promise<FeedbackRow | null> {
    const { rows } = await pool.query(`SELECT ${COLUMNS} FROM feedback WHERE _id = $1`, [id]);
    return rows[0] ? row(rows[0]) : null;
  }

  /** What the person sent and allowed to be answered about, newest first. */
  async mine(userId: string, limit = 20): Promise<FeedbackRow[]> {
    const { rows } = await pool.query(`SELECT ${COLUMNS} FROM feedback WHERE "userId" = $1 ORDER BY "createdAt" DESC, _id DESC LIMIT $2`,
      [userId, Math.min(Math.max(limit, 1), 50)]);
    return rows.map(row);
  }

  async replies(feedbackId: string): Promise<FeedbackReply[]> {
    const { rows } = await pool.query(`SELECT ${REPLY_COLUMNS} FROM feedback_replies WHERE "feedbackId" = $1 ORDER BY "createdAt", _id`, [feedbackId]);
    return rows.map(reply);
  }

  /**
   * An answer. One from support marks the feedback answered; one from the person reopens it if it was closed,
   * since they are saying it is not settled.
   */
  async addReply(entry: Omit<FeedbackReply, '_id' | 'createdAt'>, now = Date.now()): Promise<FeedbackReply> {
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO feedback_replies (_id, "feedbackId", "fromSupport", "authorId", body, "createdAt") VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${REPLY_COLUMNS}`,
        [uuidv4(), entry.feedbackId, entry.fromSupport, entry.authorId, entry.body, now]);
      await client.query(entry.fromSupport
        ? `UPDATE feedback SET "answeredAt" = $2 WHERE _id = $1`
        : `UPDATE feedback SET "closedAt" = NULL, "seenAt" = $2 WHERE _id = $1`, [entry.feedbackId, now]);
      return reply(rows[0]);
    });
  }

  async markSeen(id: string, userId: string, now = Date.now()): Promise<void> {
    await pool.query(`UPDATE feedback SET "seenAt" = $3 WHERE _id = $1 AND "userId" = $2`, [id, userId, now]);
  }

  async close(id: string, now = Date.now()): Promise<boolean> {
    const { rowCount } = await pool.query(`UPDATE feedback SET "closedAt" = $2 WHERE _id = $1 AND "closedAt" IS NULL`, [id, now]);
    return (rowCount ?? 0) === 1;
  }
}

export const Feedback = new FeedbackRepository();
