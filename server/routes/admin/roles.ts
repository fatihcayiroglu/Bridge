// server/routes/admin/roles.ts
// Who may do what on the whole installation. Rules: lib/platformRoles.ts. Every change needs a fresh proof of identity.

import express, { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { PlatformRoles } from '../../db/repositories';
import type { RoleOutcome } from '../../db/repositories/PlatformRoleRepository';
import { authorityOf } from '../../lib/adminAuthority';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
import { BUILT_IN_ROLES, CAPABILITIES, isBuiltInRole, isCapability, type Capability } from '../../lib/platformRoles';
import { requireStepUp } from '../../lib/stepUp';
import { authMiddleware } from '../../middleware/auth';
import { limits } from '../../middleware/rateLimit';
import { logAction, requireCapability } from './middleware';

export const rolesRouter = express.Router();
const YEAR = 366 * 24 * 60 * 60_000;
const manage = [authMiddleware, limits.moderation(), requireCapability('roles.manage'), requireStepUp('admin.role.change')];

const STATUS: Record<string, number> = { user_not_found: 404, role_not_found: 404, role_in_use: 409, name_taken: 409, last_owner: 409 };
export async function answer(res: Response, outcome: RoleOutcome, done: () => Promise<unknown>): Promise<void> {
  if (!outcome.ok) return void res.status(STATUS[outcome.refusal] ?? 403).json({ error: outcome.refusal });
  await done();
  res.json({ ok: true });
}

/**
 * @openapi
 * /admin/me:
 *   get:
 *     tags: [Admin]
 *     summary: Oturum sahibinin platform yetkileri
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Yetkiler; yetkisi olmayan için boş }
 */
rolesRouter.get('/me', authMiddleware, async (req: Request, res: Response) => {
  const authority = await authorityOf(castAuthed(req).user.id);
  res.json({
    owner: authority?.owner === true,
    roles: authority?.roles ?? [],
    capabilities: authority?.owner ? CAPABILITIES : [...(authority?.capabilities ?? [])],
  });
});

rolesRouter.get('/roles', authMiddleware, requireCapability('roles.read'), async (_req: Request, res: Response) => {
  const [custom, grants] = await Promise.all([PlatformRoles.customRoles(), PlatformRoles.grants()]);
  res.json({
    capabilities: CAPABILITIES,
    roles: [
      ...Object.entries(BUILT_IN_ROLES).map(([id, capabilities]) => ({ id, name: id, builtIn: true, capabilities })),
      ...custom.map(({ id, name, capabilities }) => ({ id, name, builtIn: false, capabilities })),
    ],
    grants,
  });
});

function parseRole(body: unknown): { name: string; capabilities: Capability[] } | null {
  const { name, capabilities } = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 || isBuiltInRole(name.trim().toLowerCase())) return null;
  if (!Array.isArray(capabilities) || !capabilities.length || !capabilities.every(isCapability)) return null;
  return { name: name.trim(), capabilities: [...new Set(capabilities)] };
}

rolesRouter.post('/roles', ...manage, async (req: Request, res: Response) => {
  const role = parseRole(req.body);
  if (!role) return void res.status(400).json({ error: 'name and known capabilities are required' });
  const actor = castAuthed(req).user.id;
  const id = uuidv4();
  const outcome = await PlatformRoles.saveRole(actor, id, role.name, role.capabilities, true);
  if (!outcome.ok) return answer(res, outcome, async () => undefined);
  await logAction(actor, 'role_create', id, role);
  res.status(201).json({ id, ...role });
});

rolesRouter.put('/roles/:roleId', ...manage, async (req: Request, res: Response) => {
  const role = parseRole(req.body);
  if (!role) return void res.status(400).json({ error: 'name and known capabilities are required' });
  const actor = castAuthed(req).user.id;
  const id = String(req.params.roleId);
  await answer(res, await PlatformRoles.saveRole(actor, id, role.name, role.capabilities, false), () => logAction(actor, 'role_change', id, role));
});

rolesRouter.delete('/roles/:roleId', ...manage, async (req: Request, res: Response) => {
  const actor = castAuthed(req).user.id;
  const id = String(req.params.roleId);
  await answer(res, await PlatformRoles.removeRole(actor, id), () => logAction(actor, 'role_remove', id));
});

rolesRouter.put('/users/:userId/roles/:roleId', ...manage, async (req: Request, res: Response) => {
  const until: unknown = (req.body as Record<string, unknown> | undefined)?.expiresAt ?? null;
  const now = Date.now();
  if (until !== null && (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= now || until > now + YEAR)) {
    return void res.status(400).json({ error: 'expiresAt must be null or a time within the next year' });
  }
  const actor = castAuthed(req).user.id;
  const { userId, roleId } = req.params as Record<string, string>;
  await answer(res, await PlatformRoles.grant(actor, String(userId), String(roleId), until), () =>
    logAction(actor, 'role_grant', String(userId), { role: roleId, expiresAt: until }));
});

rolesRouter.delete('/users/:userId/roles/:roleId', ...manage, async (req: Request, res: Response) => {
  const actor = castAuthed(req).user.id;
  const { userId, roleId } = req.params as Record<string, string>;
  await answer(res, await PlatformRoles.revoke(actor, String(userId), String(roleId)), () =>
    logAction(actor, 'role_revoke', String(userId), { role: roleId }));
});
