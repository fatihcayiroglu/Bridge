/**
 * @openapi
 * /labs:
 *   get: { tags: [Labs], summary: The Labs features and whether each is on for the caller, with why, responses: { '200': { description: 'Channel, choices and features' } } }
 * /labs/choice:
 *   put: { tags: [Labs], summary: Choose a Labs channel and the features to leave out or turn on, responses: { '200': { description: 'The features as they are now' }, '400': { description: 'Unknown channel or feature, or a warning not acknowledged' }, '409': { description: 'A locked feature' } } }
 * /admin/labs:
 *   get: { tags: [Admin], summary: The Labs switches with their history, responses: { '200': { description: Switches and history }, '403': { description: Admin only } } }
 * /admin/labs/{id}:
 *   put: { tags: [Admin], summary: Switch a Labs feature off for everybody, or on again, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: The switch }, '400': { description: Unknown or not killable feature }, '403': { description: Admin only } } }
 * /admin/labs/{id}/rollback:
 *   post: { tags: [Admin], summary: Put a Labs switch back as it was before its last change, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: The switch }, '404': { description: Nothing to roll back }, '403': { description: Admin only } } }
 */
// server/routes/labs.ts — Bridge Labs (D10-24) for people and for operators.
import express from 'express';
import type { Request, Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users } from '../db/repositories';
import { Labs } from '../db/repositories/LabsRepository';
import logger from '../lib/logger';
import { FEATURES, isChannel, type Channel } from '../lib/labs/catalogue';
import { normalizeChoice, type Choice, type State } from '../lib/labs/evaluate';
import { LabsError, rollbackSwitch, setSwitch, signatureHolds, statesFor } from '../lib/labs/switches';
import { requireCapability, logAction } from './admin/middleware';

const byId = new Map(FEATURES.map((f) => [f.id, f]));

function view(choice: Choice, states: Record<string, State>) {
  return {
    channel: choice.channel, optIns: choice.optIns, optOuts: choice.optOuts,
    features: FEATURES.map((f) => ({
      id: f.id, channel: f.channel, where: f.where, requires: f.requires, securitySensitive: Boolean(f.securitySensitive),
      on: states[f.id]?.on ?? false, reason: states[f.id]?.reason ?? 'killed', blockedBy: states[f.id]?.blockedBy,
    })),
  };
}

export const labsRouter = express.Router();

labsRouter.get('/', authMiddleware, async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  try {
    const user = await Users.findById(userId) as { labs?: unknown } | null;
    const choice = normalizeChoice(user?.labs);
    res.json(view(choice, await statesFor(choice)));
  } catch (err) {
    logger.error({ err, userId, event: 'labs.read_failed' }, 'Labs could not be read');
    res.status(503).json({ error: 'LABS_UNAVAILABLE' });
  }
});

labsRouter.put('/choice', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (!isChannel(b.channel)) return res.status(400).json({ error: 'UNKNOWN_CHANNEL' });
  const lists = [b.optIns ?? [], b.optOuts ?? []];
  if (!lists.every((l) => Array.isArray(l) && l.length <= 50 && l.every((i) => typeof i === 'string' && byId.has(i)))) {
    return res.status(400).json({ error: 'UNKNOWN_FEATURE' });
  }
  const optIns = [...new Set(lists[0] as string[])];
  const optOuts = [...new Set(lists[1] as string[])];
  // D10-24-11: Labs never turns on what is locked, whatever is asked.
  if (optIns.some((i) => byId.get(i)?.securitySensitive)) return res.status(409).json({ error: 'LOCKED' });
  // D10-24-10: the experimental channel and each experiment are taken only after the warning was shown and accepted.
  const user = await Users.findById(userId) as { labs?: unknown } | null;
  const before = normalizeChoice(user?.labs);
  const newExperiments = optIns.filter((i) => byId.get(i)?.channel === 'experimental' && !before.optIns.includes(i));
  const enteringExperimental = (b.channel as Channel) === 'experimental' && before.channel !== 'experimental';
  if ((newExperiments.length || enteringExperimental) && b.acknowledged !== true) {
    return res.status(400).json({ error: 'WARNING_NOT_ACKNOWLEDGED' });
  }
  const choice: Choice = { channel: b.channel as Channel, optIns, optOuts };
  try {
    await Users.update(userId, { labs: choice });
    (req.app.get('io') as IoServer | undefined)?.to(`user:${userId}`).emit('labs:changed', { scope: 'own' });
    res.json(view(choice, await statesFor(choice)));
  } catch (err) {
    logger.error({ err, userId, event: 'labs.choice_failed' }, 'A Labs choice could not be kept');
    res.status(503).json({ error: 'LABS_UNAVAILABLE' });
  }
});

export const adminLabsRouter = express.Router();

adminLabsRouter.get('/labs', authMiddleware, requireCapability('infrastructure.read'), async (_req: Request, res: Response) => {
  try {
    const [switches, history] = await Promise.all([Labs.switches(), Labs.history(null, 50)]);
    const stored = new Map(switches.map((s) => [s.id, s]));
    res.json({
      features: FEATURES.map((f) => {
        const s = stored.get(f.id);
        return {
          id: f.id, channel: f.channel, killable: f.killable, securitySensitive: Boolean(f.securitySensitive),
          operatorSwitch: f.operatorSwitch ?? null, operatorOn: f.operatorSwitch ? process.env[f.operatorSwitch] === 'true' : null,
          killed: s ? (s.killed || !signatureHolds(s)) : false, signatureHolds: s ? signatureHolds(s) : true,
          note: s?.note ?? '', updatedAt: s?.updatedAt ?? null,
        };
      }),
      history: history.map((h) => ({ id: h._id, featureId: h.featureId, killed: h.killed, note: h.note, changedAt: h.changedAt, byStaff: Boolean(h.changedBy) })),
    });
  } catch (err) {
    logger.error({ err, event: 'labs.admin_read_failed' }, 'Labs switches could not be read');
    res.status(503).json({ error: 'LABS_UNAVAILABLE' });
  }
});

const changed = (req: Request, id: string) =>
  (req.app.get('io') as IoServer | undefined)?.emit('labs:changed', { scope: 'all', featureId: id });

function refused(res: Response, err: unknown) {
  if (err instanceof LabsError) {
    return res.status(err.code === 'NOTHING_TO_ROLL_BACK' ? 404 : 400).json({ error: err.code });
  }
  logger.error({ err, event: 'labs.switch_failed' }, 'A Labs switch could not be changed');
  return res.status(503).json({ error: 'LABS_UNAVAILABLE' });
}

adminLabsRouter.put('/labs/:id', authMiddleware, requireCapability('labs.manage'), limits.write(), async (req: Request, res: Response) => {
  const adminId = castAuthed(req).user.id;
  const id = String(req.params.id ?? '');
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (typeof b.killed !== 'boolean') return res.status(400).json({ error: 'KILLED_REQUIRED' });
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  try {
    const row = await setSwitch(id, b.killed, note, adminId);
    await logAction(adminId, b.killed ? 'labs_kill' : 'labs_restore', id, { note: row.note });
    changed(req, id);
    res.json({ id: row.id, killed: row.killed, note: row.note, updatedAt: row.updatedAt });
  } catch (err) { refused(res, err); }
});

adminLabsRouter.post('/labs/:id/rollback', authMiddleware, requireCapability('labs.manage'), limits.write(), async (req: Request, res: Response) => {
  const adminId = castAuthed(req).user.id;
  const id = String(req.params.id ?? '');
  try {
    const row = await rollbackSwitch(id, adminId);
    await logAction(adminId, 'labs_rollback', id, { killed: row.killed });
    changed(req, id);
    res.json({ id: row.id, killed: row.killed, note: row.note, updatedAt: row.updatedAt });
  } catch (err) { refused(res, err); }
});
