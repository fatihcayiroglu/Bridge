// server/routes/admin/marketplace.ts
// What staff does for the marketplace (docs/MARKETPLACE.md): look at new versions, stop packages and publishers, answer reports,
// and look after the catalogue of bots. Everything is in the administration log.

import express, { type Request, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { Bots } from '../../db/repositories';
import { BotMarketplace } from '../../db/repositories/BotMarketplaceRepository';
import { Marketplace } from '../../db/repositories/MarketplaceRepository';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
import { isVersion } from '../../lib/marketplace/package';
import { parseBoundedPositiveIntQuery, parseNonNegativeSafeIntQuery } from '../../lib/queryNumbers';
import { authMiddleware } from '../../middleware/auth';
import { limits } from '../../middleware/rateLimit';
import { syncInstalledPlugins } from '../../plugins/installedPlugins';
import { logAction, requireCapability } from './middleware';

export const adminMarketplaceRouter = express.Router();
const look = [authMiddleware, requireCapability('marketplace.moderate')];
const change = [authMiddleware, limits.moderation(), requireCapability('marketplace.moderate')];
const me = (req: Request): string => String(castAuthed(req).user.id);
const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {});
const reasonOf = (req: Request): string | null => { const { reason } = bodyOf(req); return typeof reason === 'string' && reason.trim() && reason.length <= 500 ? reason.trim() : null; };
function page(req: Request, res: Response): [number, number] | null {
  const limit = parseBoundedPositiveIntQuery(req.query.limit, 50, 200);
  const offset = parseNonNegativeSafeIntQuery(req.query.offset, 0);
  if (limit !== null && offset !== null) return [limit, offset];
  res.status(400).json({ error: 'limit/offset must be safe non-negative integers' });
  return null;
}
const missing = (res: Response): void => void res.status(404).json({ error: 'not_found' });
const needsReason = (res: Response): void => void res.status(400).json({ error: 'reason_required' });

adminMarketplaceRouter.get('/marketplace/waiting', ...look, async (req: Request, res: Response) => {
  const at = page(req, res);
  if (at) res.json({ versions: await Marketplace.waiting(...at) });
});
adminMarketplaceRouter.get('/marketplace/packages', ...look, async (req: Request, res: Response) => {
  const at = page(req, res);
  if (at) res.json({ packages: await Marketplace.forStaff(typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '', ...at) });
});
adminMarketplaceRouter.get('/marketplace/publishers', ...look, async (req: Request, res: Response) => {
  const at = page(req, res);
  if (at) res.json({ publishers: await Marketplace.publishers(...at) });
});
adminMarketplaceRouter.get('/marketplace/reports', ...look, async (req: Request, res: Response) => {
  const at = page(req, res);
  if (at) res.json({ reports: await Marketplace.reports(...at) });
});

const REVIEW = { not_found: 404, not_waiting: 409, something_else: 409, own_package: 403 } as const;
adminMarketplaceRouter.post('/marketplace/versions/:versionId/review', ...change, async (req: Request, res: Response) => {
  const { decision, digest } = bodyOf(req);
  if ((decision !== 'approve' && decision !== 'reject') || typeof digest !== 'string') return void res.status(400).json({ error: 'decision and digest are required' });
  const reason = reasonOf(req);
  if (decision === 'reject' && !reason) return needsReason(res);
  const done = await Marketplace.review(String(req.params.versionId), digest, me(req), decision === 'approve' ? 'approved' : 'rejected', reason);
  if (typeof done === 'string') return void res.status(REVIEW[done]).json({ error: done });
  await logAction(me(req), `marketplace_${decision}`, done.packageId, { version: done.version, digest, reason });
  res.json({ ok: true });
});

adminMarketplaceRouter.post('/marketplace/packages/:id/revoke', ...change, async (req: Request, res: Response) => {
  const reason = reasonOf(req);
  if (!reason) return needsReason(res);
  const id = String(req.params.id);
  const { version } = bodyOf(req);
  if (version !== undefined && !isVersion(version)) return void res.status(400).json({ error: 'version is not valid' });
  // Of games the grants go as well: a token they were given would work on.
  const done = version === undefined ? await Marketplace.setState(id, ['listed', 'withdrawn'], 'revoked', reason) : await Marketplace.revokeVersion(id, version, me(req), reason);
  if (!done) return missing(res);
  const grants = version === undefined && (await Marketplace.owner(id))?.kind === 'game' ? await Marketplace.endGameGrants(id, null) : 0;
  await syncInstalledPlugins();
  await logAction(me(req), 'marketplace_revoke', id, { version: version ?? null, reason, ...(grants ? { grants } : {}) });
  res.json({ ok: true });
});
adminMarketplaceRouter.post('/marketplace/packages/:id/restore', ...change, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!await Marketplace.setState(id, ['revoked'], 'listed', null)) return missing(res);
  await syncInstalledPlugins();
  await logAction(me(req), 'marketplace_restore', id);
  res.json({ ok: true });
});
adminMarketplaceRouter.put('/marketplace/packages/:id/featured', ...change, async (req: Request, res: Response) => {
  const { featured } = bodyOf(req);
  if (typeof featured !== 'boolean') return void res.status(400).json({ error: 'featured must be true or false' });
  if (!await Marketplace.feature(String(req.params.id), featured)) return missing(res);
  await logAction(me(req), 'marketplace_feature', String(req.params.id), { featured });
  res.json({ ok: true });
});
adminMarketplaceRouter.put('/marketplace/publishers/:id/suspended', ...change, async (req: Request, res: Response) => {
  const { suspended } = bodyOf(req);
  const reason = reasonOf(req);
  if (typeof suspended !== 'boolean') return void res.status(400).json({ error: 'suspended must be true or false' });
  if (suspended && !reason) return needsReason(res);
  const id = String(req.params.id);
  if (!await Marketplace.suspend(id, suspended ? reason : null)) return missing(res);
  if (suspended) await Marketplace.endGrantsOfPublisher(id);
  await syncInstalledPlugins();
  await logAction(me(req), suspended ? 'marketplace_suspend' : 'marketplace_unsuspend', id, { reason });
  res.json({ ok: true });
});
adminMarketplaceRouter.post('/marketplace/reports/:id/close', ...change, async (req: Request, res: Response) => {
  const outcome = reasonOf(req);
  if (!outcome) return needsReason(res);
  const packageId = await Marketplace.closeReport(String(req.params.id), outcome);
  if (!packageId) return missing(res);
  await logAction(me(req), 'marketplace_report_close', packageId, { report: String(req.params.id), outcome });
  res.json({ ok: true });
});

// ── Bots ────────────────────────────────────────────────────────────────────
adminMarketplaceRouter.get('/marketplace/bots', ...look, async (req: Request, res: Response) => {
  const at = page(req, res);
  if (at) res.json({ bots: await BotMarketplace.listForStaff(typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '', ...at) });
});
adminMarketplaceRouter.patch('/marketplace/bots/:botId', ...change, async (req: Request, res: Response) => {
  const id = String(req.params.botId);
  const { approved, featured, verified, executableBotId } = bodyOf(req);
  const fields = { approved, featured, verified };
  if (Object.values(fields).some((one) => one !== undefined && typeof one !== 'boolean')) return void res.status(400).json({ error: 'approved, featured and verified must be true or false' });
  const bot = executableBotId === undefined || executableBotId === null ? null : await Bots.findById(String(executableBotId)) as { active?: boolean; isPublic?: boolean } | null;
  if (executableBotId !== undefined && executableBotId !== null && !(bot?.active === true && bot.isPublic === true)) return void res.status(400).json({ error: 'executable_bot_unavailable' });
  const given = Object.fromEntries(Object.entries({ ...fields, executableBotId }).filter(([, one]) => one !== undefined));
  if (!Object.keys(given).length) return void res.status(400).json({ error: 'nothing_to_change' });
  if (!await BotMarketplace.findById(id) || !await BotMarketplace.update(id, given)) return missing(res);
  const note = reasonOf(req) ?? '';
  if (typeof approved === 'boolean') await BotMarketplace.addReview({ id: uuidv4(), botId: id, reviewerId: me(req), action: approved ? 'approve' : 'reject', note, createdAt: Date.now() });
  await logAction(me(req), 'marketplace_bot_change', id, { ...given, note });
  res.json({ ok: true });
});
adminMarketplaceRouter.delete('/marketplace/bots/:botId', ...change, async (req: Request, res: Response) => {
  const id = String(req.params.botId);
  const found = await BotMarketplace.findById(id);
  if (!found) return missing(res);
  await BotMarketplace.deleteBot(id);
  await logAction(me(req), 'marketplace_bot_delete', id, { name: found.name });
  res.json({ ok: true });
});
