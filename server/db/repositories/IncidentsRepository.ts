// server/db/repositories/IncidentsRepository.ts — incidents and who wants to hear of them (migration 137).
// Raw parameterized SQL only. An update is added in one statement that also checks how many there are, so two staff
// members writing at once cannot pass the limit or lose each other's words.
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import {
  SHOWN_FOR_MS, UPDATES_MAX, type Incident, type IncidentUpdate, type Part, type Severity, type Stage,
} from '../../lib/incidents';

const toIncident = (r: Record<string, unknown>): Incident => ({
  id: String(r._id),
  title: String(r.title),
  severity: r.severity as Severity,
  stage: r.stage as Stage,
  parts: (Array.isArray(r.parts) ? r.parts : []) as Part[],
  maintenance: r.maintenance === true,
  updates: (Array.isArray(r.updates) ? r.updates : []) as IncidentUpdate[],
  postmortem: typeof r.postmortem === 'string' ? r.postmortem : null,
  startedAt: Number(r.startedAt),
  resolvedAt: r.resolvedAt === null || r.resolvedAt === undefined ? null : Number(r.resolvedAt),
  updatedAt: Number(r.updatedAt),
});

export interface Opened { title: string; severity: Severity; parts: Part[]; maintenance: boolean; stage: Stage; text: string }

export type Changed = { ok: true; value: Incident } | { ok: false; why: 'missing' | 'full' | 'resolved' };

export const Incidents = {
  async open(by: string, o: Opened, now = Date.now()): Promise<Incident> {
    const updates = [{ at: now, stage: o.stage, text: o.text }];
    const { rows } = await pool.query(
      `INSERT INTO incidents (_id, title, severity, stage, parts, maintenance, updates, "createdBy", "startedAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, $9) RETURNING *`,
      [uuidv4(), o.title, o.severity, o.stage, JSON.stringify(o.parts), o.maintenance, JSON.stringify(updates), by, now]);
    return toIncident(rows[0]!);
  },

  async get(id: string): Promise<Incident | null> {
    const { rows } = await pool.query('SELECT * FROM incidents WHERE _id = $1', [id]);
    return rows[0] ? toIncident(rows[0]) : null;
  },

  /** Every open incident and those resolved within the shown window, newest change first. */
  async shown(now = Date.now()): Promise<Incident[]> {
    const { rows } = await pool.query(
      `SELECT * FROM incidents WHERE stage <> 'resolved' OR "resolvedAt" >= $1 ORDER BY "updatedAt" DESC LIMIT 100`,
      [now - SHOWN_FOR_MS]);
    return rows.map(toIncident);
  },

  /** For staff: everything, newest first, page by page. */
  async list(limit = 50, before?: number): Promise<Incident[]> {
    const { rows } = before
      ? await pool.query('SELECT * FROM incidents WHERE "startedAt" < $1 ORDER BY "startedAt" DESC LIMIT $2', [before, limit])
      : await pool.query('SELECT * FROM incidents ORDER BY "startedAt" DESC LIMIT $1', [limit]);
    return rows.map(toIncident);
  },

  /** A new update; `resolved` closes the incident. A resolved incident takes no more updates, only its postmortem. */
  async addUpdate(id: string, stage: Stage, text: string, now = Date.now()): Promise<Changed> {
    const update = JSON.stringify([{ at: now, stage, text }]);
    const { rows } = await pool.query(
      `UPDATE incidents SET updates = updates || $2::jsonb, stage = $3::text, "updatedAt" = $4::bigint,
              "resolvedAt" = CASE WHEN $3::text = 'resolved' THEN $4::bigint ELSE NULL END
        WHERE _id = $1 AND stage <> 'resolved' AND jsonb_array_length(updates) < $5::int
        RETURNING *`, [id, update, stage, now, UPDATES_MAX]);
    if (rows[0]) return { ok: true, value: toIncident(rows[0]) };
    const current = await this.get(id);
    if (!current) return { ok: false, why: 'missing' };
    return { ok: false, why: current.stage === 'resolved' ? 'resolved' : 'full' };
  },

  /** Write or replace the postmortem; `null` takes it away. Only for a resolved incident. */
  async setPostmortem(id: string, text: string | null, now = Date.now()): Promise<Changed> {
    const { rows } = await pool.query(
      `UPDATE incidents SET postmortem = $2, "updatedAt" = $3 WHERE _id = $1 AND stage = 'resolved' RETURNING *`,
      [id, text, now]);
    if (rows[0]) return { ok: true, value: toIncident(rows[0]) };
    return { ok: false, why: (await this.get(id)) ? 'resolved' : 'missing' };
  },

  async subscribed(userId: string): Promise<boolean> {
    const { rows } = await pool.query('SELECT 1 FROM incident_subscriptions WHERE "userId" = $1', [userId]);
    return rows.length > 0;
  },

  async subscribe(userId: string, now = Date.now()): Promise<void> {
    await pool.query(
      'INSERT INTO incident_subscriptions ("userId", "createdAt") VALUES ($1, $2) ON CONFLICT ("userId") DO NOTHING',
      [userId, now]);
  },

  async unsubscribe(userId: string): Promise<void> {
    await pool.query('DELETE FROM incident_subscriptions WHERE "userId" = $1', [userId]);
  },

  /** Everybody who wants to hear, a page at a time (the realtime fan-out walks them). */
  async subscribers(after = '', limit = 1000): Promise<string[]> {
    const { rows } = await pool.query(
      'SELECT "userId" FROM incident_subscriptions WHERE "userId" > $1 ORDER BY "userId" LIMIT $2', [after, limit]);
    return rows.map((r) => String(r.userId));
  },
};
