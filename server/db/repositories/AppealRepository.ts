// server/db/repositories/AppealRepository.ts
// Appeals against bans, timeouts and kicks (migration 110). The decisions themselves are rows of audit_logs.

import type { PoolClient } from 'pg';
import type { Appeal, AppealState } from '../../lib/moderationAppeal';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';

export const APPEALABLE = ['ban', 'timeout', 'kick'] as const;
export type AppealableAction = typeof APPEALABLE[number];

export interface Decision {
  id: string; serverId: string; serverName: string; action: AppealableAction; actorId: string; reason: string; at: number;
}
/** An appeal with what the pure rules do not need: the server, the words of both sides and what was decided. */
export interface StoredAppeal extends Omit<Appeal, 'schemaVersion'> {
  serverId: string; action: AppealableAction; decidedAt: number; statement: string; answer: string | null;
}
export interface OpenAppeal extends StoredAppeal { reason: string; appellantName: string | null; serverName: string }

type Row = Record<string, unknown>;
const time = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const appealOf = (row: Row): StoredAppeal => ({
  id: String(row._id), serverId: String(row.serverId), decisionId: String(row.decisionId), action: row.action as AppealableAction,
  appellantId: String(row.appellantId), originalActorId: row.originalActorId as string | null, state: row.appealState as AppealState,
  statement: String(row.statement), decidedAt: Number(row.decidedAt), submittedAt: Number(row.submittedAt),
  reviewerId: row.reviewerId as string | null, resolvedAt: time(row.resolvedAt), reasonCode: row.reasonCode as string | null,
  answer: row.answer as string | null,
});
const openOf = (row: Row): OpenAppeal => ({
  ...appealOf(row), reason: String(row.reason ?? ''), appellantName: row.appellantName as string | null, serverName: String(row.serverName ?? ''),
});
const decisionOf = (row: Row): Decision => ({
  id: String(row._id), serverId: String(row.serverId), serverName: String(row.serverName), action: row.action as AppealableAction,
  actorId: String(row.actorId), reason: String(row.detail ?? ''), at: Number(row.createdAt),
});

class AppealRepository {
  /** What was decided about this person since then, the newest first. */
  async decisionsAbout(userId: string, since: number): Promise<Decision[]> {
    const { rows } = await pool.query(
      `SELECT l._id, l."serverId", s.name AS "serverName", l.action, l."actorId", l.detail, l."createdAt"
       FROM audit_logs l JOIN servers s ON s._id = l."serverId"
       WHERE l."targetId" = $1 AND l."createdAt" >= $2 AND l.action = ANY($3::text[])
       ORDER BY l."createdAt" DESC LIMIT 50`, [userId, since, [...APPEALABLE]]);
    return rows.map(decisionOf);
  }

  async findDecision(decisionId: string, userId: string): Promise<Decision | null> {
    const { rows } = await pool.query(
      `SELECT l._id, l."serverId", s.name AS "serverName", l.action, l."actorId", l.detail, l."createdAt"
       FROM audit_logs l JOIN servers s ON s._id = l."serverId"
       WHERE l._id = $1 AND l."targetId" = $2 AND l.action = ANY($3::text[])`, [decisionId, userId, [...APPEALABLE]]);
    return rows[0] ? decisionOf(rows[0]) : null;
  }

  /** Whether the same measure was taken against this person again later; then this decision is not what holds. */
  async isSuperseded(appeal: StoredAppeal): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT 1 FROM audit_logs WHERE "serverId" = $1 AND "targetId" = $2 AND action = $3 AND "createdAt" > $4 LIMIT 1`,
      [appeal.serverId, appeal.appellantId, appeal.action, appeal.decidedAt]);
    return rows.length > 0;
  }

  async listMine(userId: string): Promise<Array<StoredAppeal & { serverName: string }>> {
    const { rows } = await pool.query(
      `SELECT a.*, s.name AS "serverName" FROM moderation_appeals a JOIN servers s ON s._id = a."serverId"
       WHERE a."appellantId" = $1 ORDER BY a."submittedAt" DESC LIMIT 100`, [userId]);
    return rows.map((row) => ({ ...appealOf(row), serverName: String(row.serverName) }));
  }

  /** Appeals of one server that wait, the oldest first. */
  async listOpen(serverId: string): Promise<OpenAppeal[]> {
    const { rows } = await pool.query(
      `SELECT a.*, s.name AS "serverName", l.detail AS reason, COALESCE(u."displayName", u.username) AS "appellantName"
       FROM moderation_appeals a JOIN servers s ON s._id = a."serverId"
         LEFT JOIN audit_logs l ON l._id = a."decisionId" LEFT JOIN users u ON u._id = a."appellantId"
       WHERE a."serverId" = $1 AND a."appealState" = 'submitted' ORDER BY a."submittedAt" LIMIT 200`, [serverId]);
    return rows.map(openOf);
  }

  /** Appeals against what an owner decided: in their server nobody stands above them, so the operators decide. */
  async listAgainstOwners(): Promise<OpenAppeal[]> {
    const { rows } = await pool.query(
      `SELECT a.*, s.name AS "serverName", l.detail AS reason, COALESCE(u."displayName", u.username) AS "appellantName"
       FROM moderation_appeals a JOIN servers s ON s._id = a."serverId" AND s."ownerId" = a."originalActorId"
         LEFT JOIN audit_logs l ON l._id = a."decisionId" LEFT JOIN users u ON u._id = a."appellantId"
       WHERE a."appealState" = 'submitted' ORDER BY a."submittedAt" LIMIT 200`);
    return rows.map(openOf);
  }

  /** False if this decision was appealed against before. */
  async insert(appeal: StoredAppeal): Promise<boolean> {
    const result = await pool.query(
      `INSERT INTO moderation_appeals (_id, "serverId", "decisionId", action, "appellantId", "originalActorId", statement, "appealState",
         "decidedAt", "submittedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT ("decisionId") DO NOTHING`,
      [appeal.id, appeal.serverId, appeal.decisionId, appeal.action, appeal.appellantId, appeal.originalActorId, appeal.statement,
        appeal.state, appeal.decidedAt, appeal.submittedAt]);
    return result.rowCount === 1;
  }

  /**
   * One change at a time: `next` sees the appeal as it is while nobody else can end it, and what it returns is stored.
   * If it throws, nothing is.
   */
  async change<T>(id: string, next: (appeal: StoredAppeal | null) => Promise<{ store: StoredAppeal | null; answer: T }>): Promise<T> {
    return withTransaction(async (client: PoolClient) => {
      const { rows } = await client.query('SELECT * FROM moderation_appeals WHERE _id = $1 FOR UPDATE', [id]);
      const { store, answer } = await next(rows[0] ? appealOf(rows[0]) : null);
      if (store) {
        await client.query(
          `UPDATE moderation_appeals SET "appealState" = $2, "reviewerId" = $3, "resolvedAt" = $4, "reasonCode" = $5, answer = $6 WHERE _id = $1`,
          [id, store.state, store.reviewerId, store.resolvedAt, store.reasonCode, store.answer]);
      }
      return answer;
    });
  }

  /** Clears the words of appeals that ended before then. That there was one, and how it ended, stays. */
  async forgetWordsBefore(cutoff: number): Promise<number> {
    const result = await pool.query(
      `UPDATE moderation_appeals SET statement = '', answer = NULL
       WHERE "resolvedAt" < $1 AND (statement <> '' OR answer IS NOT NULL)`, [cutoff]);
    return result.rowCount ?? 0;
  }
}

export default new AppealRepository();
