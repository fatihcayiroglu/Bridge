// server/routes/reactionRoles.ts
// Reaction Roles: emoji reaksiyonuna tıklanınca otomatik rol alma/bırakma
//
// GET    /api/servers/:sid/reaction-roles            — sunucunun tüm rr kuralları
// POST   /api/servers/:sid/reaction-roles            — yeni kural ekle
// PATCH  /api/servers/:sid/reaction-roles/:rrId      — tek seçimlik yap / yapma
// DELETE /api/servers/:sid/reaction-roles/:rrId      — kural sil
// Kuralların anlamı: lib/reactionRoles.ts


import express from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
const router       = express.Router({ mergeParams: true });
import { Members, ReactionRoles, Roles } from '../db/repositories';
import { authMiddleware} from '../middleware/auth';
import { getMemberPerms, hasPermission, PERMS } from './roles';
import { canManageRole, canViewChannel } from '../lib/permissions';
import { noteRule, parseRule, refuseRule, ruleState } from '../lib/reactionRoles';
import { limits } from '../middleware/rateLimit';

// ── GET /api/servers/:sid/reaction-roles ─────────────────────
/**
 * @openapi
 * /reaction-roles:
 *   get:
 *     tags: [Roles]
 *     summary: Sunucunun reaction role listesi
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Reaction role listesi }
 *       401: { description: Kimlik doğrulaması gerekli }
 */
router.get('/', authMiddleware, async (req, res) => {
  const _u = castAuthed(req).user;
  const sid = String(req.params.sid ?? '');
  const membership = await Members.findOne(_u.id, sid);
  if (!membership) return res.status(403).json({ error: 'Not a member' });
  const rules = await ReactionRoles.findByServer(sid);
  // Whoever looks after the rules sees which of them rest, for example because their author has left.
  const manages = hasPermission(await getMemberPerms(_u.id, sid), PERMS.MANAGE_ROLES);
  const visible = [];
  for (const rule of rules) {
    if (await canViewChannel(_u.id, sid, String(rule.channelId ?? ''))) visible.push(manages ? { ...rule, ...await ruleState(rule) } : rule);
  }
  res.json(visible);
});

// ── POST /api/servers/:sid/reaction-roles ────────────────────
/**
 * @openapi
 * /reaction-roles:
 *   post:
 *     tags: [Roles]
 *     summary: Yeni reaction role oluştur
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [messageId, emoji, roleId]
 *             properties:
 *               messageId: { type: string }
 *               emoji:     { type: string }
 *               roleId:    { type: string }
 *               channelId: { type: string }
 *     responses:
 *       201: { description: Reaction role oluşturuldu }
 *       400: { description: Geçersiz istek }
 *       403: { description: Yetki yok }
 */
router.post('/', authMiddleware, limits.roles(), async (req, res) => {
  const _u = castAuthed(req).user;
  const sid = String(req.params.sid ?? '');
  const perms = await getMemberPerms(_u.id, sid);
  if (!hasPermission(perms, PERMS.MANAGE_ROLES)) {
    return res.status(403).json({ error: 'MANAGE_ROLES yetkisi gerekli' });
  }
  const input = parseRule(req.body);
  if (!input) return res.status(400).json({ error: 'channelId, messageId, emoji (en çok 32 karakter) ve roleId zorunlu' });
  const refused = await refuseRule(sid, input);
  if (refused) return res.status(refused.status).json({ error: refused.error });
  if (!await canViewChannel(_u.id, sid, input.channelId)) return res.status(403).json({ error: 'Channel is not visible' });
  if (!await canManageRole(_u.id, input.roleId, sid)) {
    return res.status(403).json({ error: 'Role hierarchy prevents managing this role' });
  }

  const created = await ReactionRoles.createIfAbsent({ serverId: sid, createdBy: _u.id, ...input });
  if (!created.created) return res.status(409).json({ error: 'Bu kural zaten mevcut' });
  await noteRule({ serverId: sid, ...input }, _u.id, 'REACTION_ROLE_RULE_CREATE', false);
  res.status(201).json(created.rule);
});

/** The rule, if this member may change it. */
async function ownRule(req: express.Request, res: express.Response) {
  const actor = castAuthed(req).user.id;
  const sid = String(req.params.sid ?? '');
  if (!hasPermission(await getMemberPerms(actor, sid), PERMS.MANAGE_ROLES)) {
    res.status(403).json({ error: 'MANAGE_ROLES yetkisi gerekli' });
    return null;
  }
  const rule = await ReactionRoles.findByIdAndServer(String(req.params.rrId ?? ''), sid);
  if (!rule) {
    res.status(404).json({ error: 'Kural bulunamadı' });
    return null;
  }
  const role = await Roles.findByIdAndServer(String(rule.roleId ?? ''), sid);
  if (role && !await canManageRole(actor, String(rule.roleId), sid)) {
    res.status(403).json({ error: 'Role hierarchy prevents managing this role' });
    return null;
  }
  return { rule, actor, sid };
}

// ── PATCH /api/servers/:sid/reaction-roles/:rrId ─────────────
/**
 * @openapi
 * /reaction-roles/{rrId}:
 *   patch:
 *     tags: [Roles]
 *     summary: Mesajdaki tek seçimlik rollerden biri yap ya da bunu kaldır
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: rrId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Kural değişti }
 *       400: { description: exclusive boolean olmalıdır }
 *       403: { description: Yetki yok }
 *       404: { description: Bulunamadı }
 */
router.patch('/:rrId', authMiddleware, limits.roles(), async (req, res) => {
  const exclusive = (req.body as Record<string, unknown> | undefined)?.exclusive;
  if (typeof exclusive !== 'boolean') return res.status(400).json({ error: 'exclusive must be boolean' });
  const own = await ownRule(req, res);
  if (!own) return;
  await ReactionRoles.setExclusive(own.rule._id, own.sid, exclusive);
  await noteRule({ ...own.rule, exclusive }, own.actor, 'REACTION_ROLE_RULE_CHANGE', false);
  res.json({ ...own.rule, exclusive });
});

// ── DELETE /api/servers/:sid/reaction-roles/:rrId ────────────
/**
 * @openapi
 * /reaction-roles/{rrId}:
 *   delete:
 *     tags: [Roles]
 *     summary: Reaction role sil
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: rrId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204: { description: Silindi }
 *       403: { description: Yetki yok }
 *       404: { description: Bulunamadı }
 */
router.delete('/:rrId', authMiddleware, limits.roles(), async (req, res) => {
  const own = await ownRule(req, res);
  if (!own) return;
  await ReactionRoles.delete(own.rule._id);
  await noteRule(own.rule, own.actor, 'REACTION_ROLE_RULE_DELETE', false);
  res.json({ ok: true });
});

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
