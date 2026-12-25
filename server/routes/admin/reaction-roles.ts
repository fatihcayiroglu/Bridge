// server/routes/admin/reaction-roles.ts
// Rules for roles by reaction (lib/reactionRoles.ts) in every community, for the staff of the installation. They cannot do
// more than the community itself could: the role must be one without rights over others. Each change is in the
// administration log and in the community's own record, where its owner sees it.

import express, { Request, Response } from 'express';
import { ReactionRoles } from '../../db/repositories';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
import { parseBoundedPositiveIntQuery } from '../../lib/queryNumbers';
import { noteRule, parseRule, refuseRule, ruleState } from '../../lib/reactionRoles';
import { authMiddleware } from '../../middleware/auth';
import { limits } from '../../middleware/rateLimit';
import { logAction, requireCapability } from './middleware';

export const adminReactionRolesRouter = express.Router();
const manage = [authMiddleware, limits.moderation(), requireCapability('reaction_roles.manage')];

adminReactionRolesRouter.get('/reaction-roles', authMiddleware, requireCapability('servers.read'), async (req: Request, res: Response) => {
  const page = parseBoundedPositiveIntQuery(req.query.page, 1, 1_000_000);
  const limit = parseBoundedPositiveIntQuery(req.query.limit, 50, 100);
  const q = req.query.q ?? '';
  if (page === null || limit === null || typeof q !== 'string') return void res.status(400).json({ error: 'page, limit or q is invalid' });
  const { rules, total } = await ReactionRoles.findPage(q.trim().slice(0, 100), limit, (page - 1) * limit);
  res.json({
    rules: await Promise.all(rules.map(async (rule) => ({ ...rule, ...await ruleState(rule) }))),
    total, page, pages: Math.max(1, Math.ceil(total / limit)),
  });
});

adminReactionRolesRouter.post('/reaction-roles', ...manage, async (req: Request, res: Response) => {
  const serverId = (req.body as Record<string, unknown> | undefined)?.serverId;
  const input = parseRule(req.body);
  if (!input || typeof serverId !== 'string' || !serverId) return void res.status(400).json({ error: 'serverId, channelId, messageId, emoji and roleId are required' });
  const refused = await refuseRule(serverId, input);
  if (refused) return void res.status(refused.status).json({ error: refused.error });
  const actor = castAuthed(req).user.id;
  const { created, rule } = await ReactionRoles.createIfAbsent({ serverId, createdBy: actor, byPlatform: true, ...input });
  if (!created) return void res.status(409).json({ error: 'rule_exists' });
  await noteRule({ serverId, ...input }, actor, 'REACTION_ROLE_RULE_CREATE', true);
  await logAction(actor, 'reaction_role_create', String(rule._id), { serverId, ...input });
  res.status(201).json(rule);
});

adminReactionRolesRouter.delete('/reaction-roles/:ruleId', ...manage, async (req: Request, res: Response) => {
  const rule = await ReactionRoles.findOne({ _id: String(req.params.ruleId) });
  if (!rule) return void res.status(404).json({ error: 'rule_not_found' });
  const actor = castAuthed(req).user.id;
  await ReactionRoles.delete(rule._id);
  await noteRule(rule, actor, 'REACTION_ROLE_RULE_DELETE', true);
  await logAction(actor, 'reaction_role_delete', rule._id, { serverId: rule.serverId, messageId: rule.messageId, emoji: rule.emoji, roleId: rule.roleId });
  res.status(204).end();
});
