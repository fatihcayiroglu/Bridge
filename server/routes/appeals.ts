// server/routes/appeals.ts — appeals against bans, timeouts and kicks (lib/moderationAppeal.ts, migration 110).
//
// Whoever was banned is no member any more, so their side hangs on the account and not on the server. The reviewer's
// side needs the permission the measure itself needs, and is never open to who decided the first time or to the person
// concerned. What an owner decided goes to the operators of the installation. The appellant is not told who decided.

import express, { type Request, type Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { Appeals, Auth, Members } from '../db/repositories';
import type { AppealableAction, OpenAppeal, StoredAppeal } from '../db/repositories/AppealRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { APPEAL_SCHEMA_VERSION, openAppeal, transitionAppeal, type AppealEvent, type AppealRefusal } from '../lib/moderationAppeal';
import { invalidatePerms } from '../lib/permCache';
import { hasPermission, PERMS, resolvePermissions } from '../lib/permissions';
import { authMiddleware } from '../middleware/auth';
import { hasCapabilitySafe } from '../lib/adminAuthority';
import { limits } from '../middleware/rateLimit';

/** How long after a decision somebody may appeal, and how much either side may write. */
export const APPEAL_WINDOW_MS = 30 * 24 * 60 * 60_000;
export const MAX_STATEMENT = 2_000;
export const MAX_ANSWER = 1_000;
/** Why an appeal ended as it did. The words for it are the client's. */
export const APPEAL_REASONS = {
  upheld: ['decision_correct'],
  overturned: ['mistaken', 'disproportionate', 'new_information'],
} as const;

const NEEDED: Record<AppealableAction, number> = {
  ban: PERMS.BAN_MEMBERS, timeout: PERMS.TIMEOUT_MEMBERS, kick: PERMS.KICK_MEMBERS,
};
const STATUS: Partial<Record<AppealRefusal, number>> = {
  already_final: 409, invalid_transition: 409, reviewer_is_original_actor: 403, reviewer_is_appellant: 403, not_appellant: 404,
};
const refuse = (res: Response, status: number, code: string): void => { res.status(status).json({ error: code, code }); };
const words = (value: unknown, most: number): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= most ? value.trim() : null;
const bodyOf = (req: Request): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};

function record(appeal: StoredAppeal, actorId: string, action: string): Promise<unknown> {
  // Who, what and how it ended. What was written stays with the appeal.
  return Auth.insertAuditLog({
    serverId: appeal.serverId, actorId, action, targetId: appeal.appellantId, targetName: '', detail: appeal.reasonCode ?? '',
  });
}

/** One event through the rules; nothing is stored if they refuse it. */
function apply(appeal: StoredAppeal, event: AppealEvent): { ok: true; appeal: StoredAppeal } | { ok: false; refusal: AppealRefusal } {
  const result = transitionAppeal({ ...appeal, schemaVersion: APPEAL_SCHEMA_VERSION }, event);
  if (!result.ok) return result;
  const { state, reviewerId, resolvedAt, reasonCode } = result.appeal;
  return { ok: true, appeal: { ...appeal, state, reviewerId, resolvedAt, reasonCode } };
}

// ── The person concerned ─────────────────────────────────────────────────────
export const appealsRouter = express.Router();
appealsRouter.use(authMiddleware);

const mine = (appeal: StoredAppeal) => ({
  id: appeal.id, decisionId: appeal.decisionId, state: appeal.state === 'under_review' ? 'submitted' : appeal.state,
  statement: appeal.statement, submittedAt: appeal.submittedAt, resolvedAt: appeal.resolvedAt,
  reasonCode: appeal.reasonCode, answer: appeal.answer,
});

appealsRouter.get('/', async (req, res) => {
  const { user } = castAuthed(req);
  const [decisions, appeals] = await Promise.all([
    Appeals.decisionsAbout(user.id, Date.now() - APPEAL_WINDOW_MS), Appeals.listMine(user.id),
  ]);
  const known = new Set(decisions.map((one) => one.id));
  const of = new Map(appeals.map((one) => [one.decisionId, one]));
  res.json({
    decisions: [
      ...decisions.map(({ id, serverId, serverName, action, reason, at }) => {
        const appeal = of.get(id);
        return { id, serverId, serverName, action, reason, at, until: at + APPEAL_WINDOW_MS, appeal: appeal ? mine(appeal) : null };
      }),
      // Older than the time for a new appeal, but there was one and it has an end to read.
      ...appeals.filter((one) => !known.has(one.decisionId)).map((one) => ({
        id: one.decisionId, serverId: one.serverId, serverName: one.serverName, action: one.action, reason: '', at: one.decidedAt,
        until: one.decidedAt + APPEAL_WINDOW_MS, appeal: mine(one),
      })),
    ],
  });
});

appealsRouter.post('/', limits.moderation(), async (req, res) => {
  const { user } = castAuthed(req);
  const { decisionId, statement: written } = bodyOf(req);
  const statement = words(written, MAX_STATEMENT);
  if (typeof decisionId !== 'string' || !decisionId || decisionId.length > 64 || !statement) return refuse(res, 400, 'INVALID_APPEAL');
  const decision = await Appeals.findDecision(decisionId, user.id);
  if (!decision) return refuse(res, 404, 'DECISION_NOT_FOUND');
  const opened = openAppeal({
    id: uuidv4(), decisionId, appellantId: user.id, originalActorId: decision.actorId,
    decidedAt: decision.at, windowMs: APPEAL_WINDOW_MS, now: Date.now(),
  });
  if (!opened.ok) return refuse(res, 409, opened.refusal === 'window_closed' ? 'APPEAL_WINDOW_CLOSED' : 'INVALID_APPEAL');
  const appeal: StoredAppeal = {
    ...opened.appeal, serverId: decision.serverId, action: decision.action, decidedAt: decision.at, statement, answer: null,
  };
  if (!await Appeals.insert(appeal)) return refuse(res, 409, 'ALREADY_APPEALED');
  await record(appeal, user.id, 'APPEAL_SUBMITTED');
  res.status(201).json(mine(appeal));
});

appealsRouter.post('/:id/withdraw', limits.moderation(), async (req, res) => {
  const { user } = castAuthed(req);
  const result = await Appeals.change(String(req.params.id), async (appeal) => {
    // Somebody else's appeal is as good as none.
    const next = appeal ? apply(appeal, { type: 'withdraw', actorId: user.id, at: Date.now() }) : { ok: false as const, refusal: 'not_appellant' as const };
    return { store: next.ok ? next.appeal : null, answer: next };
  });
  if (!result.ok) return refuse(res, STATUS[result.refusal] ?? 400, result.refusal === 'not_appellant' ? 'APPEAL_NOT_FOUND' : 'APPEAL_ENDED');
  await record(result.appeal, user.id, 'APPEAL_WITHDRAWN');
  res.json(mine(result.appeal));
});

/** For the operators: appeals against owners, whom nobody in their server can overrule. */
appealsRouter.get('/against-owners', async (req, res) => {
  const { user } = castAuthed(req);
  if (!await hasCapabilitySafe(user.id, 'appeals.review')) return refuse(res, 403, 'ADMIN_REQUIRED');
  res.json({ appeals: (await Appeals.listAgainstOwners()).filter((one) => mayDecide(one, user.id)).map(shown) });
});

// ── Those who review ─────────────────────────────────────────────────────────
export const serverAppealsRouter = express.Router({ mergeParams: true });
serverAppealsRouter.use(authMiddleware);

const mayDecide = (appeal: StoredAppeal, userId: string): boolean => appeal.originalActorId !== userId && appeal.appellantId !== userId;
const shown = ({ id, serverId, serverName, action, reason, statement, appellantId, appellantName, decidedAt, submittedAt }: OpenAppeal) =>
  ({ id, serverId, serverName, action, reason, statement, appellantId, appellantName, decidedAt, submittedAt });

/** Which measures this person may review here. An operator may review all of them. */
async function reviews(userId: string, serverId: string): Promise<(action: AppealableAction) => boolean> {
  const [perms, staff] = await Promise.all([resolvePermissions(userId, serverId), hasCapabilitySafe(userId, 'appeals.review')]);
  return (action) => staff || hasPermission(perms, NEEDED[action]) || hasPermission(perms, PERMS.ADMIN);
}

serverAppealsRouter.get('/', async (req: Request<{ serverId: string }>, res) => {
  const { user } = castAuthed(req);
  const can = await reviews(user.id, req.params.serverId);
  if (!(['ban', 'timeout', 'kick'] as const).some(can)) return refuse(res, 403, 'MISSING_PERMISSION');
  const open = await Appeals.listOpen(req.params.serverId);
  // What this person decided or appealed themselves is said to exist, but not shown to them as something to decide.
  const theirs = open.filter((one) => can(one.action));
  res.json({ appeals: theirs.filter((one) => mayDecide(one, user.id)).map(shown), forOthers: theirs.filter((one) => !mayDecide(one, user.id)).length });
});

/** What a wrong decision did is undone, unless the same was decided again later. Someone kicked may simply return. */
async function undo(appeal: StoredAppeal): Promise<boolean> {
  if (appeal.action === 'kick' || await Appeals.isSuperseded(appeal)) return false;
  if (appeal.action === 'ban') return (await Members.unbanMember(appeal.serverId, appeal.appellantId))?.deleted === 1;
  return (await Members.setTimeout(appeal.serverId, appeal.appellantId, null))?.updated === 1;
}

type Outcome = keyof typeof APPEAL_REASONS;
type Verdict = { outcome: Outcome; reasonCode: string; answer: string | null };
function parseVerdict(body: Record<string, unknown>): Verdict | null {
  const { outcome, reasonCode, answer = null } = body;
  if (outcome !== 'upheld' && outcome !== 'overturned') return null;
  if (typeof reasonCode !== 'string' || !(APPEAL_REASONS[outcome] as readonly string[]).includes(reasonCode)) return null;
  const said = answer === null || answer === '' ? null : words(answer, MAX_ANSWER);
  return answer !== null && answer !== '' && said === null ? null : { outcome, reasonCode, answer: said };
}

type Decided = { ok: true; appeal: StoredAppeal; undone: boolean } | { ok: false; status: number; code: string };
async function decide(appeal: StoredAppeal | null, reviewerId: string, serverId: string, verdict: Verdict): Promise<Decided> {
  if (!appeal || appeal.serverId !== serverId) return { ok: false, status: 404, code: 'APPEAL_NOT_FOUND' };
  if (!(await reviews(reviewerId, serverId))(appeal.action)) return { ok: false, status: 403, code: 'MISSING_PERMISSION' };
  const at = Date.now();
  let next = apply(appeal, { type: 'assign', reviewerId, at });
  if (next.ok) next = apply(next.appeal, { type: 'decide', reviewerId, outcome: verdict.outcome, reasonCode: verdict.reasonCode, at });
  if (!next.ok) {
    const status = STATUS[next.refusal] ?? 400;
    return { ok: false, status, code: status === 403 ? 'NOT_THIS_REVIEWER' : 'APPEAL_ENDED' };
  }
  return { ok: true, appeal: { ...next.appeal, answer: verdict.answer }, undone: verdict.outcome === 'overturned' && await undo(appeal) };
}

serverAppealsRouter.post('/:id/decision', limits.moderation(), async (req: Request<{ serverId: string; id: string }>, res) => {
  const { user } = castAuthed(req);
  const verdict = parseVerdict(bodyOf(req));
  if (!verdict) return refuse(res, 400, 'INVALID_DECISION');
  const { serverId, id } = req.params;
  const decided = await Appeals.change(id, async (appeal) => {
    const answer = await decide(appeal, user.id, serverId, verdict);
    return { store: answer.ok ? answer.appeal : null, answer };
  });
  if (!decided.ok) return refuse(res, decided.status, decided.code);
  const { appeal, undone } = decided;
  await record(appeal, user.id, verdict.outcome === 'upheld' ? 'APPEAL_UPHELD' : 'APPEAL_OVERTURNED');
  if (undone) invalidatePerms(serverId, appeal.appellantId);
  (req.app.get('io') as IoServer | undefined)?.to(`user:${appeal.appellantId}`).emit('appeal:decided', { decisionId: appeal.decisionId });
  res.json({ ok: true, undone });
});
