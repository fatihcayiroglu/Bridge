// server/routes/admin/users.ts
// Sprint 105: admin/core.ts'den ayrıştırıldı — Kullanıcı & Sunucu yönetimi
// GET  /api/admin/users
// PATCH /api/admin/users/:id
// DELETE /api/admin/users/:id
// GET  /api/admin/servers
// DELETE /api/admin/servers/:id

/**
 * @openapi
 * /admin/users:
 *   get:
 *     tags: [Admin]
 *     summary: Kullanıcıları listele (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: q, in: query, schema: { type: string }, description: Arama sorgusu }
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: limit, in: query, schema: { type: integer, default: 50, maximum: 100 } }
 *     responses:
 *       200: { description: Kullanıcı listesi }
 *       403: { description: Admin yetkisi gerekli }
 * /admin/users/{id}:
 *   patch:
 *     tags: [Admin]
 *     summary: Kullanıcıyı güncelle (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Kullanıcı güncellendi }
 *   delete:
 *     tags: [Admin]
 *     summary: Kullanıcıyı sil (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Kullanıcı silindi (kanonik hesap silme politikası) }
 *       409: { description: Başka üyeleri olan sunucu/grup DM sahipliği önce devredilmeli ya da silinmeli }
 *       503: { description: PostgreSQL gerekli }
 * /admin/servers:
 *   get:
 *     tags: [Admin]
 *     summary: Sunucuları listele (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Sunucu listesi }
 * /admin/servers/{id}:
 *   delete:
 *     tags: [Admin]
 *     summary: Sunucuyu sil (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Sunucu silindi }
 */

import express, { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
export const usersRouter = express.Router();
import { Users, Servers, Members, Auth, Channels, PlatformRoles } from '../../db/repositories';
import db from '../../db/loader';
import logger from '../../lib/logger';
import {
  eraseAccountData, ownershipBlockers, releaseAfterErasure,
  type Queryable, type TransactionRunner,
} from '../../lib/accountDeletion';
import { authMiddleware, _invalidateTokenCache } from '../../middleware/auth';
import { limits } from '../../middleware/rateLimit';
import { requireCapability, logAction, type StaffRequest } from './middleware';
import { answer } from './roles';
import { authorityOf } from '../../lib/adminAuthority';
import { may } from '../../lib/platformRoles';
import { CreatorDiscovery } from '../../db/repositories/CreatorDiscoveryRepository';
import { requireStepUp } from '../../lib/stepUp';
import { disconnectLiveUserSessions } from '../../lib/sessionRevocation';
import { recheckLiveAccess } from '../../lib/liveAccessRecheck';
import { parseBoundedPositiveIntQuery } from '../../lib/queryNumbers';

// ── GET /api/admin/users ───────────────────────────────────────
usersRouter.get('/users', authMiddleware, requireCapability('users.read'), async (req: Request, res: Response) => {
  const q      = String(req.query.q      ?? '');
  const pageNum = parseBoundedPositiveIntQuery(req.query.page, 1, 1_000_000);
  const limitNum = parseBoundedPositiveIntQuery(req.query.limit, 50, 100);
  if (pageNum === null || limitNum === null) {
    return res.status(400).json({ error: 'page/limit must be positive safe integers' });
  }
  const offset = (pageNum - 1) * limitNum;

  // Addresses are shown, and searched, only for those whose role is for that.
  const withEmail = may((req as unknown as StaffRequest).authority!, 'users.email');
  let query: Record<string, unknown> = {};
  if (q.trim()) {
    query = { $or: [
      { username:    { $regex: q.trim() } },
      { displayName: { $regex: q.trim() } },
      ...(withEmail ? [{ email: { $regex: q.trim() } }] : []),
    ]};
  }

  const total = await Users.count(query);
  const users = (await Users.searchPaginated(query, { skip: offset, limit: limitNum }))
    .map(u => ({
      _id: u._id, username: u.username, displayName: u.displayName,
      email: withEmail ? u.email || null : null, emailVerified: u.emailVerified || false,
      isAdmin: u.isAdmin || false, twoFactorEnabled: u.twoFactorEnabled || false,
      status: u.status, createdAt: u.createdAt,
    }));

  res.json({ users, total, page: pageNum, pages: Math.ceil(total / limitNum) });
});

// ── PATCH /api/admin/users/:id ─────────────────────────────────
usersRouter.patch('/users/:id', authMiddleware, limits.moderation(), requireCapability('roles.manage'), requireStepUp('admin.role.change'), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
  const isAdmin = body.isAdmin;
  const targetId = String(req.params.id ?? '');
  if (typeof isAdmin !== 'boolean') return void res.status(400).json({ error: 'isAdmin must be boolean' });
  // isAdmin is the owner of the installation: only an owner makes or ends one, and one always stays.
  await answer(res, await PlatformRoles.setOwner(_u.id, targetId, isAdmin), () => logAction(_u.id, 'update_user', targetId, { updates: { isAdmin } }));
});

// ── PUT /api/admin/users/:id/creator-hold ─────────────────────
// D10-14-03: take a person's creator listing out of Discover, or put it back. Their own choice is kept, so that
// lifting the hold shows them again only if they still want to be listed.
/**
 * @openapi
 * /admin/users/{id}/creator-hold:
 *   put:
 *     tags: [Admin]
 *     summary: Take a creator listing out of Discover, or put it back
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [held], properties: { held: { type: boolean }, reason: { type: string, maxLength: 500 } } }
 *     responses:
 *       200: { description: '{ held }' }
 *       400: { description: 'held is not a boolean, or the reason is too long' }
 *       403: { description: The caller may not remove content }
 *       404: { description: No such account }
 */
usersRouter.put('/users/:id/creator-hold', authMiddleware, limits.moderation(), requireCapability('content.remove'), async (req: Request, res: Response) => {
  const staff = castAuthed(req).user.id;
  const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
  const held = body.held;
  const reason = body.reason === undefined ? '' : body.reason;
  if (typeof held !== 'boolean') return void res.status(400).json({ error: 'held must be a boolean' });
  if (typeof reason !== 'string' || reason.length > 500) return void res.status(400).json({ error: 'reason is too long' });
  const target = String(req.params.id ?? '');
  if (!await CreatorDiscovery.hold(target, held)) return void res.status(404).json({ error: 'User not found' });
  await logAction(staff, held ? 'creator_hold' : 'creator_release', target, reason ? { reason } : {});
  res.json({ held });
});

// ── DELETE /api/admin/users/:id ────────────────────────────────
usersRouter.delete('/users/:id', authMiddleware, limits.moderation(), requireCapability('users.delete'), requireStepUp('admin.user.delete'), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const target = await Users.findById(String(req.params.id ?? ''));
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target._id === _u.id) return res.status(400).json({ error: 'Cannot delete yourself' });
  // Deleting somebody who may do more than oneself would be a way around the roles.
  const theirs = await authorityOf(target._id);
  const mine = (req as unknown as StaffRequest).authority!;
  if (!mine.owner && (!theirs || theirs.owner || [...theirs.capabilities].some((one) => !may(mine, one)))) {
    return res.status(403).json({ error: 'target_has_more' });
  }

  // ── Final21 Faz 19: KANONİK POLİTİKA ──────────────────────────────────────
  // Bu uç eskiden yalnızca kanal mesajlarını ve üyelikleri silip `users` satırını
  // kaldırıyordu (işlemsiz `Promise.all`): WebAuthn/OAuth/push kayıtları, arkadaşlıklar,
  // DM/konu/sesli mesajlardaki ad ve avatar, profil görselleri geride kalıyor; kişinin
  // sahibi olduğu sunucular SAHİPSİZ kalıyordu. Artık kişinin kendi silmesiyle AYNI
  // uygulayıcı çalışır (lib/accountDeletion.ts). Tek fark moderasyon niyetidir: kişinin
  // KANAL mesajları anonimleştirilmek yerine silinir (bu ucun önceki davranışı).
  const p = (db as unknown as { _pool?: Queryable })._pool;
  if (!p || typeof p.query !== 'function') return res.status(503).json({ error: 'Requires PostgreSQL' });

  try {
    const blockers = await ownershipBlockers(p, target._id);
    if (blockers.length > 0) {
      // SESSİZ DEVİR YOK, SAHİPSİZ SUNUCU YOK — yönetici için de.
      return res.status(409).json({
        error: 'Ownership transfer required before deletion',
        blockers,
        remedy: 'Delete these servers/group DMs (DELETE /api/admin/servers/:id) or have ownership transferred, then retry.',
      });
    }

    const transaction = (db as unknown as { _transaction: TransactionRunner })._transaction;
    const { applied, plan } = await eraseAccountData(p, transaction, target._id, { purgeChannelMessages: true });

    // Silinen hesabın jetonu süreç içi sürüm önbelleğinden de düşer (bkz.
    // routes/account.ts): aksi halde tek düğümde 30 sn geçerli kalırdı.
    _invalidateTokenCache(target._id);
    await Auth.revokeAllForUser(target._id).catch(() => { /* satırlar zaten silindi */ });
    await disconnectLiveUserSessions(target._id, 'account_deleted_by_admin');
    const assets = await releaseAfterErasure(p, plan, (url, err) => {
      logger.error({ err, userId: target._id, url, event: 'admin.user_delete.asset_release_failed' },
        'Kullanıcı silindi ama bir profil görseli silinemedi.');
    });
    await logAction(_u.id, 'delete_user', target._id, { username: target.username });
    return res.json({ ok: true, applied, profileAssets: assets });
  } catch (err) {
    logger.error({ err, userId: target._id, event: 'admin.user_delete.failed' }, 'Yönetici kullanıcı silmesi başarısız.');
    return res.status(500).json({ error: 'Deletion failed' });
  }
});

// ── GET /api/admin/servers ─────────────────────────────────────
usersRouter.get('/servers', authMiddleware, requireCapability('servers.read'), async (req: Request, res: Response) => {
  const allServers = await Servers.findRecentSorted(100);
  const serverIds  = allServers.map(s => s._id);
  const allMembers = await Members.findByServerIds(serverIds, { fields: { serverId: 1 } });
  const countMap: Record<string, number> = {};
  for (const m of allMembers) countMap[m.serverId] = (countMap[m.serverId] || 0) + 1;
  const result = allServers
    .map(s => ({ _id: s._id, name: s.name, icon: s.icon, discoverable: s.discoverable, createdAt: s.createdAt, memberCount: countMap[s._id] || 0 }))
    .sort((a, b) => b.memberCount - a.memberCount);
  res.json(result);
});

// ── DELETE /api/admin/servers/:id ──────────────────────────────
usersRouter.delete('/servers/:id', authMiddleware, limits.moderation(), requireCapability('servers.delete'), requireStepUp('admin.server.delete'), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const server = await Servers.findById(String(req.params.id ?? ''));
  if (!server) return res.status(404).json({ error: 'Server not found' });

  // Admin ve owner delete aynı graph/durability sahibini kullanır; iki ayrı
  // eksik cascade listesi zamanla birbirinden sapmamalı.
  const deletedChannelIds = await Channels.findIdsByServer(server._id);
  const result = await Servers.deleteGraphAtomic(server._id);
  if (result === 'not_found') return res.status(404).json({ error: 'Server not found' });
  recheckLiveAccess(server._id, { deletedChannelIds });
  await logAction(_u.id, 'delete_server', server._id, { name: server.name });
  res.json({ ok: true });
});

