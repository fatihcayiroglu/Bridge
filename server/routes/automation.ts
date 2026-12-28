/**
 * @openapi
 * /servers/{sid}/automation/workflows:
 *   get:
 *     tags: [Automation]
 *     summary: The workflows of a community (manage community)
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: The workflows and the limits }
 *       403: { $ref: '#/components/responses/Forbidden' }
 *   post:
 *     tags: [Automation]
 *     summary: Make a workflow; it starts paused
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses:
 *       201: { description: Made }
 *       400: { description: Not a workflow this community can run }
 *       409: { description: Too many workflows }
 * /servers/{sid}/automation/templates:
 *   get:
 *     tags: [Automation]
 *     summary: Workflows to start from
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: The templates }
 * /servers/{sid}/automation/import:
 *   post:
 *     tags: [Automation]
 *     summary: Make a workflow from an exported document; it starts paused
 *     parameters: [{ in: path, name: sid, required: true, schema: { type: string } }]
 *     responses:
 *       201: { description: Made }
 *       400: { description: Not a document of this format, or not a workflow this community can run }
 * /servers/{sid}/automation/workflows/{wid}:
 *   get:
 *     tags: [Automation]
 *     summary: One workflow
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The workflow }
 *       404: { description: No such workflow here }
 *   put:
 *     tags: [Automation]
 *     summary: Save a new version
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Saved }
 *       400: { description: Not a workflow this community can run }
 *       409: { description: Saved by someone else meanwhile }
 *   delete:
 *     tags: [Automation]
 *     summary: Remove a workflow, its versions and its history
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 * /servers/{sid}/automation/workflows/{wid}/pause:
 *   post:
 *     tags: [Automation]
 *     summary: Pause or resume a workflow
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Paused or running }
 * /servers/{sid}/automation/workflows/{wid}/run:
 *   post:
 *     tags: [Automation]
 *     summary: Run now, or test (nothing is done; each action is described)
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The run }
 *       409: { description: Not a manual workflow (run for real) or refused by a limit }
 * /servers/{sid}/automation/workflows/{wid}/export:
 *   get:
 *     tags: [Automation]
 *     summary: The workflow as a document to import elsewhere
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The document }
 * /servers/{sid}/automation/workflows/{wid}/versions:
 *   get:
 *     tags: [Automation]
 *     summary: The saved versions, newest first
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The versions }
 * /servers/{sid}/automation/workflows/{wid}/restore:
 *   post:
 *     tags: [Automation]
 *     summary: Save an earlier version again as the newest
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Restored }
 *       404: { description: No such version }
 * /servers/{sid}/automation/workflows/{wid}/runs:
 *   get:
 *     tags: [Automation]
 *     summary: The history of runs, newest first
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The runs }
 * /servers/{sid}/automation/workflows/{wid}/runs/{rid}/cancel:
 *   post:
 *     tags: [Automation]
 *     summary: Cancel a run that waits
 *     parameters:
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *       - { in: path, name: wid, required: true, schema: { type: string } }
 *       - { in: path, name: rid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Cancelled }
 *       404: { description: No such waiting run }
 */
// server/routes/automation.ts — workflows of a community (directive D10-15; lib/automation).
//
// Only someone who may manage the community makes, changes, runs or removes workflows. What a workflow names
// (channels, roles) must belong to this community, and a role must be one the person saving could give: a
// workflow never does what its maker could not do (lib/automation/runtime.ts checks again at each run).

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { Channels, Roles } from '../db/repositories';
import { Automations, type Workflow } from '../db/repositories/AutomationRepository';
import { exportDocument, importDocument, nextScheduled, validate, type Definition, type Step } from '../lib/automation/engine';
import { MAX_WORKFLOWS, mayManage, start } from '../lib/automation/runtime';
import { canManageRole, logAudit } from '../lib/permissions';
import logger from '../lib/logger';

const router = express.Router();
const write = rateLimit(60, 60_000, 'automation', { mode: 'user' });

/** The person may manage this community; answers 403 and returns null otherwise. */
async function requireAutomationManager(req: Request, res: Response): Promise<{ userId: string; serverId: string } | null> {
  const { id } = castAuthed(req).user;
  const serverId = String(req.params.sid ?? '');
  if (!await mayManage(id, serverId)) { res.status(403).json({ error: 'NO_PERMISSION' }); return null; }
  return { userId: id, serverId };
}

function name(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return v && v.length <= 80 ? v : null;
}

function walk(steps: Step[], visit: (s: Step) => void): void {
  for (const s of steps) { visit(s); if (s.type === 'condition') { walk(s.then, visit); walk(s.else, visit); } }
}

/** Everything a definition names is of this community, and every role is one this person could give. */
async function refuseReferences(definition: Definition, serverId: string, userId: string): Promise<{ error: string; at?: string } | null> {
  const channels = new Set(definition.trigger.channelIds ?? []);
  const roles = new Map<string, string>();
  const sends: Array<{ channelId: string; at: string }> = [];
  walk(definition.steps, (s) => {
    if (s.type === 'action' && s.channelId) sends.push({ channelId: s.channelId, at: s.id });
    if (s.type === 'action' && s.roleId) roles.set(s.roleId, s.id);
  });
  for (const id of channels) if (!await Channels.findByIdAndServer(id, serverId)) return { error: 'CHANNEL_NOT_FOUND' };
  for (const s of sends) if (!await Channels.findByIdAndServer(s.channelId, serverId)) return { error: 'CHANNEL_NOT_FOUND', at: s.at };
  for (const [roleId, at] of roles) {
    if (!await Roles.findByIdAndServer(roleId, serverId)) return { error: 'ROLE_NOT_FOUND', at };
    if (!await canManageRole(userId, roleId, serverId)) return { error: 'ROLE_ABOVE_YOU', at };
  }
  return null;
}

function view(w: Workflow) {
  return {
    id: w._id, name: w.name, version: w.version, definition: w.definition, paused: w.paused, pauseReason: w.pauseReason,
    failures: w.failures, nextRunAt: w.nextRunAt, createdBy: w.createdBy, createdAt: w.createdAt, updatedAt: w.updatedAt,
  };
}

/** Workflows to start from. A blank channel or role is for the person to choose before saving. */
export const TEMPLATES: Array<{ key: string; name: string; definition: Definition }> = [
  { key: 'welcome', name: 'Welcome new members', definition: {
    trigger: { type: 'member.joined' }, variables: {},
    steps: [{ id: 'w1', type: 'action', action: 'send_message', channelId: '', text: 'Welcome, {{member.name}}!' }] } },
  { key: 'keyword-reply', name: 'Answer a question', definition: {
    trigger: { type: 'message.created' }, variables: {},
    steps: [{ id: 'k1', type: 'condition', left: '{{message.content}}', op: 'contains_any', right: 'rules, how do i join', then: [
      { id: 'k2', type: 'action', action: 'send_message', channelId: '', text: 'The rules are pinned in this channel.' }], else: [] }] } },
  // A bot made visually (D10-20-01): it answers a command where it was asked, under the workflow's name.
  { key: 'command-bot', name: 'Answer a command', definition: {
    trigger: { type: 'message.created' }, variables: {},
    steps: [{ id: 'c1', type: 'condition', left: '{{message.content}}', op: 'starts_with', right: '!help', then: [
      { id: 'c2', type: 'action', action: 'send_message', channelId: 'here', text: 'Hi {{member.name}}! Ask a moderator, or read the pinned rules.' }], else: [] }] } },
  { key: 'role-on-join', name: 'Give a role on joining', definition: {
    trigger: { type: 'member.joined' }, variables: {},
    steps: [{ id: 'r1', type: 'delay', ms: 10 * 60_000 }, { id: 'r2', type: 'action', action: 'add_role', roleId: '' }] } },
  { key: 'daily-reminder', name: 'Daily reminder', definition: {
    trigger: { type: 'schedule', dailyAt: '09:00' }, variables: {},
    steps: [{ id: 'd1', type: 'action', action: 'send_message', channelId: '', text: 'Good morning! What are you working on today?' }] } },
  { key: 'react-to-announcements', name: 'React to announcements', definition: {
    trigger: { type: 'message.created', channelIds: [] }, variables: {},
    steps: [{ id: 'a1', type: 'action', action: 'react', emoji: '👀' }] } },
];

router.get('/:sid/automation/templates', authMiddleware, async (req: Request, res: Response) => {
  const who = await requireAutomationManager(req, res);
  if (!who) return;
  res.json({ templates: TEMPLATES });
});

router.get('/:sid/automation/workflows', authMiddleware, async (req: Request, res: Response) => {
  const who = await requireAutomationManager(req, res);
  if (!who) return;
  const list = await Automations.list(who.serverId);
  res.json({ workflows: list.map(view), limit: MAX_WORKFLOWS });
});

async function requireManagerToCreate(req: Request, res: Response, input: { name: string | null; definition: unknown }, manager?: { userId: string; serverId: string }): Promise<void> {
  const who = manager ?? await requireAutomationManager(req, res);
  if (!who) return;
  if (!input.name) { res.status(400).json({ error: 'NAME_INVALID' }); return; }
  const valid = validate(input.definition);
  if (!valid.ok) { res.status(400).json({ error: valid.error, at: valid.at }); return; }
  const refused = await refuseReferences(valid.definition, who.serverId, who.userId);
  if (refused) { res.status(400).json(refused); return; }
  if (await Automations.count(who.serverId) >= MAX_WORKFLOWS) { res.status(409).json({ error: 'TOO_MANY_WORKFLOWS' }); return; }
  const made = await Automations.create({ serverId: who.serverId, name: input.name, createdBy: who.userId, definition: valid.definition });
  await logAudit(who.serverId, who.userId, 'automation_create', made._id, { name: made.name });
  res.status(201).json({ workflow: view(made) });
}

router.post('/:sid/automation/workflows', authMiddleware, write, async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  await requireManagerToCreate(req, res, { name: name(b.name), definition: b.definition });
});

router.post('/:sid/automation/import', authMiddleware, write, async (req: Request, res: Response) => {
  // Who may is asked first: someone who may not manage workflows here learns nothing about what they sent.
  const who = await requireAutomationManager(req, res);
  if (!who) return;
  const doc = importDocument((req.body ?? {}) as Record<string, unknown>);
  if (!doc.ok) { res.status(400).json({ error: doc.error, at: doc.at }); return; }
  await requireManagerToCreate(req, res, { name: doc.name, definition: doc.definition }, who);
});

async function requireWorkflow(req: Request, res: Response): Promise<{ who: { userId: string; serverId: string }; workflow: Workflow } | null> {
  const who = await requireAutomationManager(req, res);
  if (!who) return null;
  const workflow = await Automations.get(String(req.params.wid ?? ''), who.serverId);
  if (!workflow) { res.status(404).json({ error: 'WORKFLOW_NOT_FOUND' }); return null; }
  return { who, workflow };
}

router.get('/:sid/automation/workflows/:wid', authMiddleware, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (f) res.json({ workflow: view(f.workflow) });
});

router.put('/:sid/automation/workflows/:wid', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const n = name(b.name);
  if (!n) return res.status(400).json({ error: 'NAME_INVALID' });
  const valid = validate(b.definition);
  if (!valid.ok) return res.status(400).json({ error: valid.error, at: valid.at });
  const refused = await refuseReferences(valid.definition, f.who.serverId, f.who.userId);
  if (refused) return res.status(400).json(refused);
  const expectedVersion = b.version == null ? undefined : Number(b.version);
  const saved = await Automations.save(f.workflow._id, f.who.serverId, { name: n, definition: valid.definition, savedBy: f.who.userId, expectedVersion });
  if (saved === 'conflict') return res.status(409).json({ error: 'VERSION_CONFLICT' });
  if (!saved) return res.status(404).json({ error: 'WORKFLOW_NOT_FOUND' });
  // A schedule that changed starts counting again from now.
  if (!saved.paused && saved.triggerType === 'schedule') {
    await Automations.setPaused(saved._id, saved.serverId, false, null, nextScheduled(valid.definition.trigger, Date.now()));
  }
  await logAudit(f.who.serverId, f.who.userId, 'automation_save', saved._id, { version: saved.version });
  return res.json({ workflow: view((await Automations.get(saved._id, saved.serverId)) ?? saved) });
});

router.delete('/:sid/automation/workflows/:wid', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  await Automations.remove(f.workflow._id, f.who.serverId);
  await logAudit(f.who.serverId, f.who.userId, 'automation_delete', f.workflow._id, { name: f.workflow.name });
  res.json({ ok: true });
});

router.post('/:sid/automation/workflows/:wid/pause', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const paused = (req.body as { paused?: unknown } | undefined)?.paused !== false;
  // Resuming checks the workflow again against the community as it is now: a channel or role may be gone.
  if (!paused) {
    const refused = await refuseReferences(f.workflow.definition, f.who.serverId, f.who.userId);
    if (refused) return res.status(400).json(refused);
  }
  const next = paused ? null : nextScheduled(f.workflow.definition.trigger, Date.now());
  const w = await Automations.setPaused(f.workflow._id, f.who.serverId, paused, paused ? 'BY_PERSON' : null, next);
  await logAudit(f.who.serverId, f.who.userId, paused ? 'automation_pause' : 'automation_resume', f.workflow._id, {});
  return res.json({ workflow: w ? view(w) : null });
});

/** In a test, the person may give what a trigger would carry: a message's text and a member's name. */
function sample(raw: unknown, userId: string): Record<string, string> {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = (k: string, max = 2_000) => (typeof b[k] === 'string' ? (b[k] as string).slice(0, max) : '');
  return {
    'message.content': text('message.content'), 'member.name': text('member.name', 80) || 'Test member', 'member.id': userId,
    'reaction.emoji': text('reaction.emoji', 32), 'server.name': text('server.name', 100), 'channel.id': '', 'message.id': '',
    now: new Date().toISOString(),
  };
}

router.post('/:sid/automation/workflows/:wid/run', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const test = b.test === true;
  // Run for real by hand only a manual workflow; any workflow can be tested.
  if (!test && f.workflow.triggerType !== 'manual') return res.status(409).json({ error: 'NOT_MANUAL' });
  if (!test && f.workflow.paused) return res.status(409).json({ error: 'PAUSED' });
  const trigger = sample(b.sample, f.who.userId);
  try {
    const result = await start({
      workflow: f.workflow, triggerType: f.workflow.definition.trigger.type, trigger,
      memberId: f.who.userId, test, startedBy: f.who.userId,
    });
    if ('refused' in result) return res.status(409).json({ error: result.refused });
    if (!test) await logAudit(f.who.serverId, f.who.userId, 'automation_run', f.workflow._id, { runId: result._id });
    return res.json({ run: { id: result._id, status: result.status, code: result.code, log: result.log, test: result.test, resumeAt: result.resumeAt } });
  } catch (err) {
    logger.warn({ event: 'automation.manual_failed', workflowId: f.workflow._id, err: (err as Error).message }, 'Workflow could not run');
    return res.status(503).json({ error: 'AUTOMATION_UNAVAILABLE' });
  }
});

router.get('/:sid/automation/workflows/:wid/export', authMiddleware, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (f) res.json(exportDocument(f.workflow.name, f.workflow.definition));
});

router.get('/:sid/automation/workflows/:wid/versions', authMiddleware, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (f) res.json({ versions: await Automations.versions(f.workflow._id) });
});

router.post('/:sid/automation/workflows/:wid/restore', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const v = await Automations.version(f.workflow._id, Number((req.body as { version?: unknown } | undefined)?.version));
  if (!v) return res.status(404).json({ error: 'VERSION_NOT_FOUND' });
  // An old version is checked against the community as it is now before it becomes the newest.
  const valid = validate(v.definition);
  if (!valid.ok) return res.status(400).json({ error: valid.error, at: valid.at });
  const refused = await refuseReferences(valid.definition, f.who.serverId, f.who.userId);
  if (refused) return res.status(400).json(refused);
  const saved = await Automations.save(f.workflow._id, f.who.serverId, { name: v.name, definition: valid.definition, savedBy: f.who.userId });
  if (!saved || saved === 'conflict') return res.status(409).json({ error: 'VERSION_CONFLICT' });
  await logAudit(f.who.serverId, f.who.userId, 'automation_restore', saved._id, { from: v.version, version: saved.version });
  return res.json({ workflow: view(saved) });
});

router.get('/:sid/automation/workflows/:wid/runs', authMiddleware, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const runs = await Automations.runs(f.workflow._id);
  res.json({ runs: runs.map((r) => ({
    id: r._id, version: r.version, trigger: r.triggerType, test: r.test, status: r.status, code: r.code,
    log: r.log, startedAt: r.startedAt, finishedAt: r.finishedAt, resumeAt: r.resumeAt,
  })) });
});

router.post('/:sid/automation/workflows/:wid/runs/:rid/cancel', authMiddleware, write, async (req: Request, res: Response) => {
  const f = await requireWorkflow(req, res);
  if (!f) return;
  const ok = await Automations.cancelRun(String(req.params.rid ?? ''), f.workflow._id);
  if (!ok) return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  return res.json({ ok: true });
});

export default router;
