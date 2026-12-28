// server/db/repositories/AutomationRepository.ts — workflows, their versions and runs (migration 127; lib/automation).
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';
import type { Definition, LogEntry, RunState } from '../../lib/automation/engine';

export interface Workflow {
  _id: string;
  serverId: string;
  name: string;
  createdBy: string | null;
  version: number;
  definition: Definition;
  triggerType: string;
  paused: boolean;
  pauseReason: string | null;
  failures: number;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowVersion { version: number; name: string; definition: Definition; savedBy: string | null; savedAt: number }

export type RunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';

export interface Run {
  _id: string;
  workflowId: string;
  serverId: string;
  version: number;
  triggerType: string;
  test: boolean;
  status: RunStatus;
  state: RunState;
  context: { trigger: Record<string, string>; roles: string[]; memberId: string | null; messageId: string | null; channelId: string | null };
  log: LogEntry[];
  code: string | null;
  resumeAt: number | null;
  startedBy: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const W = `_id, "serverId", name, "createdBy", version, definition, "triggerType", paused, "pauseReason", failures, "nextRunAt", "createdAt", "updatedAt"`;
const R = `_id, "workflowId", "serverId", version, "triggerType", test, status, state, context, log, code, "resumeAt", "startedBy", "startedAt", "finishedAt"`;
const num = (v: unknown): number | null => (v == null ? null : Number(v));

function workflow(r: Record<string, unknown>): Workflow {
  return {
    _id: String(r._id), serverId: String(r.serverId), name: String(r.name), createdBy: r.createdBy == null ? null : String(r.createdBy),
    version: Number(r.version), definition: r.definition as Definition, triggerType: String(r.triggerType), paused: r.paused === true,
    pauseReason: r.pauseReason == null ? null : String(r.pauseReason), failures: Number(r.failures), nextRunAt: num(r.nextRunAt),
    createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
  };
}

function run(r: Record<string, unknown>): Run {
  return {
    _id: String(r._id), workflowId: String(r.workflowId), serverId: String(r.serverId), version: Number(r.version),
    triggerType: String(r.triggerType), test: r.test === true, status: r.status as RunStatus, state: r.state as RunState,
    context: r.context as Run['context'], log: (r.log as LogEntry[]) ?? [], code: r.code == null ? null : String(r.code),
    resumeAt: num(r.resumeAt), startedBy: r.startedBy == null ? null : String(r.startedBy), startedAt: Number(r.startedAt),
    finishedAt: num(r.finishedAt),
  };
}

/** How many runs of one workflow stay in its history. */
export const KEEP_RUNS = 50;

export class AutomationRepository {
  async list(serverId: string): Promise<Workflow[]> {
    const { rows } = await pool.query(`SELECT ${W} FROM automation_workflows WHERE "serverId" = $1 ORDER BY "createdAt"`, [serverId]);
    return rows.map(workflow);
  }

  async count(serverId: string): Promise<number> {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM automation_workflows WHERE "serverId" = $1`, [serverId]);
    return Number(rows[0]?.n ?? 0);
  }

  async get(id: string, serverId: string): Promise<Workflow | null> {
    const { rows } = await pool.query(`SELECT ${W} FROM automation_workflows WHERE _id = $1 AND "serverId" = $2`, [id, serverId]);
    return rows[0] ? workflow(rows[0]) : null;
  }

  /** The active workflows of a community with this trigger. */
  async active(serverId: string, triggerType: string): Promise<Workflow[]> {
    const { rows } = await pool.query(
      `SELECT ${W} FROM automation_workflows WHERE "serverId" = $1 AND "triggerType" = $2 AND paused = FALSE`, [serverId, triggerType]);
    return rows.map(workflow);
  }

  /** A new workflow is paused: someone turns it on after looking at it (and after a test, if they like). */
  async create(input: { serverId: string; name: string; createdBy: string; definition: Definition }, now = Date.now()): Promise<Workflow> {
    return withTransaction(async (client) => {
      const id = uuidv4();
      const { rows } = await client.query(
        `INSERT INTO automation_workflows (_id, "serverId", name, "createdBy", version, definition, "triggerType", paused, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 1, $5, $6, TRUE, $7, $7) RETURNING ${W}`,
        [id, input.serverId, input.name, input.createdBy, JSON.stringify(input.definition), input.definition.trigger.type, now]);
      await client.query(
        `INSERT INTO automation_versions ("workflowId", version, name, definition, "savedBy", "savedAt") VALUES ($1, 1, $2, $3, $4, $5)`,
        [id, input.name, JSON.stringify(input.definition), input.createdBy, now]);
      return workflow(rows[0]);
    });
  }

  /** A save is a new version; the one before stays, for runs that wait and for going back. */
  async save(id: string, serverId: string, input: { name: string; definition: Definition; savedBy: string; expectedVersion?: number },
    now = Date.now()): Promise<Workflow | 'conflict' | null> {
    return withTransaction(async (client) => {
      const { rows: cur } = await client.query(
        `SELECT version FROM automation_workflows WHERE _id = $1 AND "serverId" = $2 FOR UPDATE`, [id, serverId]);
      if (!cur[0]) return null;
      const version = Number(cur[0].version);
      if (input.expectedVersion != null && input.expectedVersion !== version) return 'conflict';
      const next = version + 1;
      const { rows } = await client.query(
        `UPDATE automation_workflows SET name = $3, definition = $4, "triggerType" = $5, version = $6, "updatedAt" = $7,
           "nextRunAt" = CASE WHEN $5 = 'schedule' AND paused = FALSE THEN "nextRunAt" ELSE NULL END
         WHERE _id = $1 AND "serverId" = $2 RETURNING ${W}`,
        [id, serverId, input.name, JSON.stringify(input.definition), input.definition.trigger.type, next, now]);
      await client.query(
        `INSERT INTO automation_versions ("workflowId", version, name, definition, "savedBy", "savedAt") VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, next, input.name, JSON.stringify(input.definition), input.savedBy, now]);
      return workflow(rows[0]);
    });
  }

  async setPaused(id: string, serverId: string, paused: boolean, reason: string | null, nextRunAt: number | null, now = Date.now()): Promise<Workflow | null> {
    const { rows } = await pool.query(
      `UPDATE automation_workflows SET paused = $3, "pauseReason" = $4, "nextRunAt" = $5, "updatedAt" = $6,
         failures = CASE WHEN $3 THEN failures ELSE 0 END
       WHERE _id = $1 AND "serverId" = $2 RETURNING ${W}`, [id, serverId, paused, paused ? reason : null, paused ? null : nextRunAt, now]);
    return rows[0] ? workflow(rows[0]) : null;
  }

  async remove(id: string, serverId: string): Promise<boolean> {
    const { rowCount } = await pool.query(`DELETE FROM automation_workflows WHERE _id = $1 AND "serverId" = $2`, [id, serverId]);
    return (rowCount ?? 0) > 0;
  }

  async versions(id: string): Promise<WorkflowVersion[]> {
    const { rows } = await pool.query(
      `SELECT version, name, definition, "savedBy", "savedAt" FROM automation_versions WHERE "workflowId" = $1 ORDER BY version DESC LIMIT 100`, [id]);
    return rows.map((r) => ({ version: Number(r.version), name: String(r.name), definition: r.definition as Definition, savedBy: r.savedBy == null ? null : String(r.savedBy), savedAt: Number(r.savedAt) }));
  }

  async version(id: string, version: number): Promise<WorkflowVersion | null> {
    const { rows } = await pool.query(
      `SELECT version, name, definition, "savedBy", "savedAt" FROM automation_versions WHERE "workflowId" = $1 AND version = $2`, [id, version]);
    const r = rows[0];
    return r ? { version: Number(r.version), name: String(r.name), definition: r.definition as Definition, savedBy: r.savedBy == null ? null : String(r.savedBy), savedAt: Number(r.savedAt) } : null;
  }

  /** A failed run counts; FAILURES_TO_PAUSE in a row pause the workflow, with that reason. */
  async recordOutcome(id: string, failed: boolean, pauseAfter: number, now = Date.now()): Promise<{ paused: boolean }> {
    const { rows } = await pool.query(
      `UPDATE automation_workflows SET failures = CASE WHEN $2 THEN failures + 1 ELSE 0 END,
         paused = CASE WHEN $2 AND failures + 1 >= $3 THEN TRUE ELSE paused END,
         "pauseReason" = CASE WHEN $2 AND failures + 1 >= $3 THEN 'FAILURES' ELSE "pauseReason" END,
         "nextRunAt" = CASE WHEN $2 AND failures + 1 >= $3 THEN NULL ELSE "nextRunAt" END,
         "updatedAt" = $4
       WHERE _id = $1 RETURNING paused, "pauseReason"`, [id, failed, pauseAfter, now]);
    return { paused: rows[0]?.paused === true && rows[0]?.pauseReason === 'FAILURES' && failed };
  }

  /** Pauses every active workflow made by someone who can no longer run them (left, or lost the right). */
  async pauseOf(serverId: string, createdBy: string, reason: string, now = Date.now()): Promise<number> {
    const { rowCount } = await pool.query(
      `UPDATE automation_workflows SET paused = TRUE, "pauseReason" = $3, "nextRunAt" = NULL, "updatedAt" = $4
       WHERE "serverId" = $1 AND "createdBy" = $2 AND paused = FALSE`, [serverId, createdBy, reason, now]);
    return rowCount ?? 0;
  }

  // ── Runs ────────────────────────────────────────────────────────────────────

  async startRun(input: Omit<Run, '_id' | 'log' | 'code' | 'resumeAt' | 'finishedAt' | 'status'>): Promise<Run> {
    const { rows } = await pool.query(
      `INSERT INTO automation_runs (_id, "workflowId", "serverId", version, "triggerType", test, status, state, context, "startedBy", "startedAt")
       VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8, $9, $10) RETURNING ${R}`,
      [uuidv4(), input.workflowId, input.serverId, input.version, input.triggerType, input.test, JSON.stringify(input.state),
        JSON.stringify(input.context), input.startedBy, input.startedAt]);
    return run(rows[0]);
  }

  /** Writes where a run stands. Only the worker that holds the run (or nobody, for a new one) may. */
  async updateRun(id: string, change: { status: RunStatus; state: RunState; log: LogEntry[]; code?: string | null; resumeAt?: number | null; finishedAt?: number | null },
    claimOwner: string | null = null): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE automation_runs SET status = $2, state = $3, log = log || $4::jsonb, code = $5, "resumeAt" = $6, "finishedAt" = $7,
         "claimOwner" = NULL, "claimUntil" = NULL
       WHERE _id = $1 AND status IN ('running', 'waiting') AND ("claimOwner" IS NOT DISTINCT FROM $8)`,
      [id, change.status, JSON.stringify(change.state), JSON.stringify(change.log), change.code ?? null, change.resumeAt ?? null,
        change.finishedAt ?? null, claimOwner]);
    return (rowCount ?? 0) > 0;
  }

  async runs(workflowId: string, limit = KEEP_RUNS): Promise<Run[]> {
    const { rows } = await pool.query(
      `SELECT ${R} FROM automation_runs WHERE "workflowId" = $1 ORDER BY "startedAt" DESC LIMIT $2`, [workflowId, Math.min(Math.max(limit, 1), KEEP_RUNS)]);
    return rows.map(run);
  }

  async getRun(id: string, workflowId: string): Promise<Run | null> {
    const { rows } = await pool.query(`SELECT ${R} FROM automation_runs WHERE _id = $1 AND "workflowId" = $2`, [id, workflowId]);
    return rows[0] ? run(rows[0]) : null;
  }

  /** Cancels a run that waits; a run being worked on is left to its worker. */
  async cancelRun(id: string, workflowId: string, now = Date.now()): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE automation_runs SET status = 'cancelled', "finishedAt" = $3, "resumeAt" = NULL
       WHERE _id = $1 AND "workflowId" = $2 AND status = 'waiting' AND ("claimUntil" IS NULL OR "claimUntil" < $3)`, [id, workflowId, now]);
    return (rowCount ?? 0) > 0;
  }

  async prune(workflowId: string, keep = KEEP_RUNS): Promise<void> {
    await pool.query(
      `DELETE FROM automation_runs WHERE "workflowId" = $1 AND status IN ('done', 'failed', 'cancelled') AND _id NOT IN (
         SELECT _id FROM automation_runs WHERE "workflowId" = $1 ORDER BY "startedAt" DESC LIMIT $2)`, [workflowId, keep]);
  }

  /** Runs whose wait is over, each taken by one worker for `leaseMs`. */
  async claimWaiting(now: number, owner: string, leaseMs: number, batch: number): Promise<Run[]> {
    const { rows } = await pool.query(
      `UPDATE automation_runs SET "claimOwner" = $2, "claimUntil" = $3
       WHERE _id IN (SELECT _id FROM automation_runs WHERE status = 'waiting' AND "resumeAt" <= $1
                       AND ("claimUntil" IS NULL OR "claimUntil" < $1) ORDER BY "resumeAt" LIMIT $4 FOR UPDATE SKIP LOCKED)
       RETURNING ${R}`, [now, owner, now + leaseMs, batch]);
    return rows.map(run);
  }

  /** Scheduled workflows that are due; each is moved to its next time in the same statement, so it runs once. */
  async claimSchedule(id: string, dueAt: number, nextAt: number | null): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE automation_workflows SET "nextRunAt" = $3 WHERE _id = $1 AND "nextRunAt" = $2 AND paused = FALSE`, [id, dueAt, nextAt]);
    return (rowCount ?? 0) > 0;
  }

  async dueSchedules(now: number, batch = 50): Promise<Workflow[]> {
    const { rows } = await pool.query(
      `SELECT ${W} FROM automation_workflows WHERE paused = FALSE AND "nextRunAt" IS NOT NULL AND "nextRunAt" <= $1 ORDER BY "nextRunAt" LIMIT $2`, [now, batch]);
    return rows.map(workflow);
  }
}

export const Automations = new AutomationRepository();
