// server/routes/status.ts — the public status of the installation and its incidents (D10-39-01, -07, -08, -09).
//
/**
 * @openapi
 * /status:
 *   get: { tags: [Health], summary: The state of each part of the service and the incidents of the last 30 days, security: [], responses: { '200': { description: Parts, overall state and incidents } } }
 * /status/incidents.atom:
 *   get: { tags: [Health], summary: The incidents as an Atom feed, security: [], responses: { '200': { description: Atom feed } } }
 * /status/subscription:
 *   get: { tags: [Account], summary: Whether the caller is told of incidents, responses: { '200': { description: The setting } } }
 *   put: { tags: [Account], summary: Be told of incidents in the app, responses: { '200': { description: The setting } } }
 *   delete: { tags: [Account], summary: Stop being told of incidents, responses: { '200': { description: The setting } } }
 * /admin/incidents:
 *   get: { tags: [Admin], summary: All incidents for staff, newest first, responses: { '200': { description: Incidents }, '403': { description: No right to read infrastructure } } }
 *   post: { tags: [Admin], summary: Open an incident, responses: { '201': { description: The incident }, '400': { description: A part that cannot be }, '403': { description: No right to manage incidents } } }
 * /admin/incidents/{id}/updates:
 *   post: { tags: [Admin], summary: Add an update; the stage resolved closes the incident, responses: { '200': { description: The incident }, '404': { description: Not found }, '409': { description: Resolved or full } } }
 * /admin/incidents/{id}/postmortem:
 *   put: { tags: [Admin], summary: Write the postmortem of a resolved incident, or take it away with null, responses: { '200': { description: The incident }, '404': { description: Not found }, '409': { description: Not resolved yet } } }
 */
// The status page lives apart from the service (scripts/status-page): it reads GET /api/status from outside and keeps
// its own copy, so it still says something when this server says nothing. What this route returns is meant for
// anybody: one of four states per part, and what staff wrote for the public. No figure, host, address or error text.
import express, { type Request, type Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import logger from '../lib/logger';
import { Incidents } from '../db/repositories/IncidentsRepository';
import {
  POSTMORTEM_MAX, TEXT_MAX, atomFeed, openingOf, overall, partStates, publicIncident, stageOf, stillShown, textOf,
  type Incident, type Part,
} from '../lib/incidents';
import { isNodeDraining } from '../lib/nodeDraining';
import { pingDb, pingStorage } from './health';
import { requireCapability, logAction } from './admin/middleware';

const bodyOf = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});

const CHECK_FOR_MS = 15_000;
let checked: { at: number; found: Partial<Record<Part, boolean>> } | null = null;

const holds = async (probe: () => Promise<unknown>): Promise<boolean> => {
  try { await probe(); return true; } catch { return false; }
};

/** What this node finds of each part, at most every 15 s, so the public route costs the service nothing. */
async function findParts(now = Date.now()): Promise<Partial<Record<Part, boolean>>> {
  if (checked && now - checked.at < CHECK_FOR_MS) return checked.found;
  const database = !isNodeDraining() && await holds(pingDb);
  const found: Partial<Record<Part, boolean>> = { messaging: database, 'sign-in': database, media: await holds(pingStorage) };
  try {
    const sfu = await import('../socket/handlers/mediasoup/workers');
    const stats = await sfu.getWorkerStats();
    // A node with no media workers talks peer to peer: that is how it was set up, not a fault.
    if (stats.workers > 0 || process.env.REQUIRE_SFU === 'true') found.voice = stats.healthy > 0;
  } catch { /* no media server here */ }
  checked = { at: now, found };
  return found;
}

/** For tests: forget the last check. */
export const _forgetCheck = (): void => { checked = null; };

export const statusRouter = express.Router();

statusRouter.get('/', limits.api(), async (_req: Request, res: Response) => {
  const now = Date.now();
  const found = await findParts(now);
  let incidents: Incident[] = [];
  let incidentsKnown = true;
  try { incidents = (await Incidents.shown(now)).filter((i) => stillShown(i, now)); } catch { incidentsKnown = false; }
  const parts = partStates(found, incidents);
  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    status: overall(parts),
    parts,
    incidents: incidents.map(publicIncident),
    // When the incidents cannot be read the page says so rather than showing none.
    incidentsKnown,
    checkedAt: checked?.at ?? now,
  });
});

statusRouter.get('/incidents.atom', limits.api(), async (_req: Request, res: Response) => {
  try {
    const incidents = await Incidents.shown();
    res.set('Content-Type', 'application/atom+xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=60');
    res.send(atomFeed(incidents, process.env.INSTANCE_URL?.trim() ?? ''));
  } catch {
    res.status(503).json({ error: 'Incidents cannot be read now', code: 'UNAVAILABLE' });
  }
});

statusRouter.get('/subscription', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  res.json({ subscribed: await Incidents.subscribed(castAuthed(req).user.id) });
});

statusRouter.put('/subscription', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  await Incidents.subscribe(castAuthed(req).user.id);
  res.json({ subscribed: true });
});

statusRouter.delete('/subscription', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  await Incidents.unsubscribe(castAuthed(req).user.id);
  res.json({ subscribed: false });
});

/** Tell every account that asked, in the app, that an incident opened or changed. Words only staff wrote for the public. */
export async function tellSubscribers(io: Pick<IoServer, 'to'> | undefined, incident: Incident): Promise<number> {
  if (!io) return 0;
  const payload = {
    id: incident.id, title: incident.title, severity: incident.severity, stage: incident.stage,
    parts: incident.parts, maintenance: incident.maintenance, at: incident.updatedAt,
  };
  let told = 0;
  let after = '';
  for (;;) {
    const page = await Incidents.subscribers(after);
    if (!page.length) break;
    io.to(page.map((id) => `user:${id}`)).emit('status:incident', payload);
    told += page.length;
    after = page[page.length - 1]!;
  }
  return told;
}

const tell = (req: Request, incident: Incident): void => {
  void tellSubscribers(req.app.get('io') as IoServer | undefined, incident).catch((err: unknown) => {
    logger.warn({ event: 'incidents.tell_failed', err: err instanceof Error ? err.message : String(err) },
      '[Status] Subscribers could not be told of an incident');
  });
};

export const adminIncidentsRouter = express.Router();

adminIncidentsRouter.get('/incidents', authMiddleware, requireCapability('infrastructure.read'), limits.api(), async (req: Request, res: Response) => {
  const before = Number(req.query.before);
  res.json({ incidents: (await Incidents.list(50, Number.isSafeInteger(before) && before > 0 ? before : undefined)).map(publicIncident) });
});

adminIncidentsRouter.post('/incidents', authMiddleware, requireCapability('incidents.manage'), limits.write(), async (req: Request, res: Response) => {
  const opening = openingOf(bodyOf(req));
  if (!opening.ok) return res.status(400).json({ error: `Invalid ${opening.field}`, code: 'INVALID', field: opening.field });
  const by = castAuthed(req).user.id;
  const incident = await Incidents.open(by, opening);
  await logAction(by, 'incident_open', incident.id, { severity: incident.severity, parts: incident.parts });
  tell(req, incident);
  return res.status(201).json(publicIncident(incident));
});

adminIncidentsRouter.post('/incidents/:id/updates', authMiddleware, requireCapability('incidents.manage'), limits.write(), async (req: Request, res: Response) => {
  const body = bodyOf(req);
  const stage = stageOf(body.stage);
  const text = textOf(body.text, TEXT_MAX);
  if (!stage || !text) return res.status(400).json({ error: 'A stage and a text of up to 2000 characters', code: 'INVALID' });
  const changed = await Incidents.addUpdate(String(req.params.id), stage, text);
  if (!changed.ok) {
    if (changed.why === 'missing') return res.status(404).json({ error: 'No such incident', code: 'NOT_FOUND' });
    return res.status(409).json({ error: changed.why === 'resolved' ? 'The incident is resolved' : 'Too many updates', code: changed.why === 'resolved' ? 'RESOLVED' : 'FULL' });
  }
  await logAction(castAuthed(req).user.id, stage === 'resolved' ? 'incident_resolve' : 'incident_update', changed.value.id, { stage });
  tell(req, changed.value);
  return res.json(publicIncident(changed.value));
});

adminIncidentsRouter.put('/incidents/:id/postmortem', authMiddleware, requireCapability('incidents.manage'), limits.write(), async (req: Request, res: Response) => {
  const raw = bodyOf(req).text;
  const text = raw === null ? null : textOf(raw, POSTMORTEM_MAX);
  if (raw !== null && !text) return res.status(400).json({ error: 'A text of up to 20000 characters, or null', code: 'INVALID' });
  const changed = await Incidents.setPostmortem(String(req.params.id), text);
  if (!changed.ok) {
    if (changed.why === 'missing') return res.status(404).json({ error: 'No such incident', code: 'NOT_FOUND' });
    return res.status(409).json({ error: 'Only a resolved incident has a postmortem', code: 'NOT_RESOLVED' });
  }
  await logAction(castAuthed(req).user.id, 'incident_postmortem', changed.value.id, { removed: text === null });
  return res.json(publicIncident(changed.value));
});
