// server/db/repositories/FeedbackRepository.ts — feedback to the operators (migration 125; routes/feedback.ts).
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';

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
}

const COLUMNS = `_id, "userId", kind, area, body, diagnostics, "createdAt", "closedAt"`;

function row(raw: Record<string, unknown>): FeedbackRow {
  return {
    _id: String(raw._id), userId: raw.userId == null ? null : String(raw.userId), kind: raw.kind as FeedbackKind,
    area: raw.area == null ? null : String(raw.area), body: String(raw.body),
    diagnostics: (raw.diagnostics as Record<string, string> | null) ?? null,
    createdAt: Number(raw.createdAt), closedAt: raw.closedAt == null ? null : Number(raw.closedAt),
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

  async close(id: string, now = Date.now()): Promise<boolean> {
    const { rowCount } = await pool.query(`UPDATE feedback SET "closedAt" = $2 WHERE _id = $1 AND "closedAt" IS NULL`, [id, now]);
    return (rowCount ?? 0) === 1;
  }
}

export const Feedback = new FeedbackRepository();
