/**
 * @openapi
 * /account/data-requests:
 *   get: { tags: [Account], summary: List my personal-data access requests, responses: { '200': { description: Own requests } } }
 *   post: { tags: [Account], summary: Ask for personal data the portability export withholds, responses: { '201': { description: Request recorded }, '400': { description: Invalid categories }, '403': { description: 'STEP_UP_REQUIRED (sensitive-export)' }, '409': { description: A request is already open } } }
 * /admin/data-requests:
 *   get: { tags: [Admin], summary: List open personal-data access requests, responses: { '200': { description: Open requests by due time }, '403': { $ref: '#/components/responses/Forbidden' } } }
 * /admin/data-requests/{id}/close:
 *   post: { tags: [Admin], summary: Close a personal-data access request with a fixed resolution, responses: { '200': { description: Closed }, '404': { description: No open request with this id } } }
 */

// server/routes/personalDataRequests.ts
//
// P10 (2026-12-10): the separate personal-data access request. GET /api/account/export is a portability archive and
// withholds other people's data, network metadata and infrastructure details (it lists them in `withheld`). A person
// asks for those categories here; an operator answers outside the app within the due time and closes the request
// with a fixed resolution. Only fixed categories, statuses and resolutions are stored (no free text), at most one
// open request per person (migration 106, unique partial index). Erasure deletes a person's requests
// (lib/accountLifecycle.ts).

import express from 'express';
import type { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { requireStepUp } from '../lib/stepUp';
import { capabilityOnly } from '../lib/adminAuthority';
import db from '../db/loader';
import logger from '../lib/logger';

export const ACCESS_REQUEST_CATEGORIES = [
  'client_error_metadata', 'notification_actors', 'federation_received_content', 'moderation_records', 'other',
] as const;
export type AccessRequestCategory = typeof ACCESS_REQUEST_CATEGORIES[number];

export const ACCESS_REQUEST_RESOLUTIONS = {
  fulfilled: 'completed', no_data: 'completed', identity_not_verified: 'refused', manifestly_unfounded: 'refused',
} as const;

/** One month, the usual answer time for an access request. */
export const ACCESS_REQUEST_DUE_MS = 30 * 24 * 60 * 60 * 1000;

const OWN_COLUMNS = '_id, categories, status, resolution, "createdAt", "dueAt", "closedAt"';

type Pool = { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };
function pool(): Pool | null {
  const p = (db as unknown as { _pool?: Pool })._pool;
  return p && typeof p.query === 'function' ? p : null;
}

/** The requested categories, deduplicated, or null when the body is not a non-empty list of known categories. */
export function parseCategories(value: unknown): AccessRequestCategory[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > ACCESS_REQUEST_CATEGORIES.length) return null;
  const known = new Set<string>(ACCESS_REQUEST_CATEGORIES);
  if (!value.every(v => typeof v === 'string' && known.has(v))) return null;
  return [...new Set(value as AccessRequestCategory[])];
}

const isUniqueViolation = (err: unknown) => (err as { code?: unknown } | null)?.code === '23505';

const router = express.Router();

router.get('/', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Access requests require PostgreSQL' });
  try {
    const { rows } = await p.query(
      `SELECT ${OWN_COLUMNS} FROM personal_data_requests WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 100`, [userId]);
    return res.json({ requests: rows });
  } catch (err) {
    logger.error({ err, userId, event: 'account.data_request.list_failed' }, 'Access request list failed.');
    return res.status(500).json({ error: 'Access requests unavailable' });
  }
});

router.post('/', authMiddleware, limits.write(), requireStepUp('account.export'), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const categories = parseCategories((req.body as { categories?: unknown } | undefined)?.categories);
  if (!categories) {
    return res.status(400).json({ error: 'INVALID_CATEGORIES', allowed: ACCESS_REQUEST_CATEGORIES });
  }
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Access requests require PostgreSQL' });
  const now = Date.now();
  try {
    const { rows } = await p.query(
      `INSERT INTO personal_data_requests (_id, "userId", categories, status, "createdAt", "dueAt")
       VALUES ($1, $2, $3::text[], 'received', $4, $5) RETURNING ${OWN_COLUMNS}`,
      [randomUUID(), userId, categories, now, now + ACCESS_REQUEST_DUE_MS]);
    logger.info({ userId, categories, event: 'account.data_request.created' }, 'Personal-data access request recorded.');
    return res.status(201).json({ request: rows[0] });
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(409).json({ error: 'REQUEST_ALREADY_OPEN' });
    logger.error({ err, userId, event: 'account.data_request.create_failed' }, 'Access request failed.');
    return res.status(500).json({ error: 'Access request failed' });
  }
});

export const adminPersonalDataRequestsRouter = express.Router();

adminPersonalDataRequestsRouter.get('/', authMiddleware, capabilityOnly('data_requests.handle'), async (req: Request, res: Response) => {
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Access requests require PostgreSQL' });
  try {
    const { rows } = await p.query(
      `SELECT _id, "userId", categories, "createdAt", "dueAt" FROM personal_data_requests
        WHERE status = 'received' ORDER BY "dueAt" ASC LIMIT 500`);
    return res.json({ requests: rows });
  } catch (err) {
    logger.error({ err, event: 'admin.data_request.list_failed' }, 'Access request list failed.');
    return res.status(500).json({ error: 'Access requests unavailable' });
  }
});

adminPersonalDataRequestsRouter.post('/:id/close', authMiddleware, capabilityOnly('data_requests.handle'), async (req: Request, res: Response) => {
  const operatorId = castAuthed(req).user.id;
  const resolution = (req.body as { resolution?: unknown } | undefined)?.resolution;
  if (typeof resolution !== 'string' || !Object.prototype.hasOwnProperty.call(ACCESS_REQUEST_RESOLUTIONS, resolution)) {
    return res.status(400).json({ error: 'INVALID_RESOLUTION', allowed: Object.keys(ACCESS_REQUEST_RESOLUTIONS) });
  }
  const status = ACCESS_REQUEST_RESOLUTIONS[resolution as keyof typeof ACCESS_REQUEST_RESOLUTIONS];
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Access requests require PostgreSQL' });
  try {
    const { rows } = await p.query(
      `UPDATE personal_data_requests SET status = $2, resolution = $3, "closedAt" = $4, "closedBy" = $5
        WHERE _id = $1 AND status = 'received' RETURNING _id, status, resolution, "closedAt"`,
      [String(req.params.id), status, resolution, Date.now(), operatorId]);
    if (!rows[0]) return res.status(404).json({ error: 'No open request with this id' });
    logger.info({ requestId: rows[0]._id, operatorId, resolution, event: 'admin.data_request.closed' },
      'Personal-data access request closed.');
    return res.json({ request: rows[0] });
  } catch (err) {
    logger.error({ err, event: 'admin.data_request.close_failed' }, 'Access request close failed.');
    return res.status(500).json({ error: 'Access request close failed' });
  }
});

export default router;
