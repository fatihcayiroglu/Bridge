// server/routes/admin/middleware.ts
// Sprint 105: admin/core.ts'den ayrıştırıldı — yetki denetimi + logAction yardımcıları

import { Request, Response, NextFunction } from 'express';
import { Auth } from '../../db/repositories';
import { authorityOf } from '../../lib/adminAuthority';
import type { AuthedRequest } from '../../middleware/auth';
import { may, type Authority, type Capability } from '../../lib/platformRoles';

export type StaffRequest = AuthedRequest & { authority?: Authority };

/** After authMiddleware: the account must have this capability NOW, by being an owner or by a role (lib/platformRoles.ts). */
const requireCapability = (capability: Capability) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const staff = req as unknown as StaffRequest;
  let authority: Authority | null = null;
  // What cannot be read is no permission.
  try { authority = await authorityOf(staff.user?.id); } catch { /* refused below */ }
  if (!authority || !may(authority, capability)) {
    res.status(403).json({ error: 'Admin only', capability });
    return;
  }
  staff.authority = authority;
  next();
};

async function logAction(adminId: string, action: string, target: string | null = null, detail: Record<string, unknown> | null = null): Promise<void> {
  await Auth.insertAdminLog({
    adminId, action, target,
    detail: detail ? JSON.stringify(detail) : null,
  });
}

/**
 * @openapi
 * /admin/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Sistem istatistikleri
 *     description: Kullanıcı, sunucu, mesaj sayıları ve sistem bilgisi. Sadece isAdmin kullanıcılar.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: İstatistikler
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 users:    { type: integer }
 *                 servers:  { type: integer }
 *                 messages: { type: integer }
 *                 uptime:   { type: number }
 *                 version:  { type: string }
 *       403: { $ref: '#/components/responses/Forbidden' }
 *
 * /admin/users:
 *   get:
 *     tags: [Admin]
 *     summary: Tüm kullanıcıları listele
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: q
 *         schema: { type: string, description: 'Kullanıcı adı araması' }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *     responses:
 *       200:
 *         description: Kullanıcı listesi
 *       403: { $ref: '#/components/responses/Forbidden' }
 *
 * /admin/users/{id}:
 *   patch:
 *     tags: [Admin]
 *     summary: Kullanıcı güncelle (ban, isAdmin, vb.)
 *     security: [{ bearerAuth: [] }]
 */

export { requireCapability, logAction };
