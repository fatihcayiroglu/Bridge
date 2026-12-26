// server/routes/marketplace.ts
//
// The marketplace: themes, plugins, games and templates of communities (docs/MARKETPLACE.md). Bots have their own
// catalogue (routes/bot-marketplace.ts). There is nothing to pay for here.

import express, { type Request, type Response } from 'express';
import { Auth, Members } from '../db/repositories';
import { Marketplace, type InstallRow, type ListedRow, type PublisherRow } from '../db/repositories/MarketplaceRepository';
import { authorityOf } from '../lib/adminAuthority';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { fetchT } from '../lib/fetch';
import { gameSdkEnabled } from '../lib/gameSdk';
import logger from '../lib/logger';
import {
  CATEGORIES, HANDLE_PATTERN, KINDS, MAX_PACKAGE_BYTES, PACKAGE_ID_PATTERN, compareVersions, digestOf, incompatibilities, isPublicKey, isVersion, packageMessage,
  publisherMessage, readPackage, signedBy, type Kind,
} from '../lib/marketplace/package';
import { hasPermission, PERMS, resolvePermissions } from '../lib/permissions';
import { may } from '../lib/platformRoles';
import { parseBoundedPositiveIntQuery, parseNonNegativeSafeIntQuery } from '../lib/queryNumbers';
import { createServerFromTemplate } from '../lib/serverTemplate';
import { requireStepUp } from '../lib/stepUp';
import { previewOf } from '../lib/marketplace/preview';
import { BRIDGE_VERSION } from '../lib/version';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { syncInstalledPlugins } from '../plugins/installedPlugins';
import { wasmPluginsEnabled } from '../plugins/wasmPluginHost';

const router = express.Router();
export const LIMITS = { packages: 50, pending: 10, installs: 200, plugins: 10 };
export const REPORT_REASONS = ['malicious', 'broken', 'copied', 'offensive', 'misleading', 'other'] as const;

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
const me = (req: Request): string => String(castAuthed(req).user.id);
const word = (value: unknown, most = 100): string | undefined => (typeof value === 'string' && value.trim() && value.length <= most ? value.trim() : undefined);

/** What this server cannot do for a kind at all, whatever the package says. */
function missingHere(kind: Kind): string[] {
  if (kind === 'plugin' && !wasmPluginsEnabled()) return ['plugins_off'];
  if (kind === 'game' && !gameSdkEnabled()) return ['games_off'];
  return [];
}
const whyNot = (kind: Kind, requires: Parameters<typeof incompatibilities>[0]): string[] => [...missingHere(kind), ...incompatibilities(requires, BRIDGE_VERSION)];

const publisherView = (row: Pick<ListedRow, 'handle' | 'publisherName' | 'domain' | 'verifiedAt'>) => ({
  handle: row.handle, name: row.publisherName, verified: row.verifiedAt !== null, domain: row.verifiedAt === null ? null : row.domain,
});
const listedView = (row: ListedRow) => {
  const { name, summary, category, tags, license, permissions, requires } = row.manifest;
  return {
    id: row._id, kind: row.kind, version: row.version, name, summary, category, tags, license, permissions, clients: requires.clients,
    featured: row.featured, installs: row.installs + row.uses, updatedAt: row.updatedAt, publisher: publisherView(row),
    incompatible: whyNot(row.kind, requires), preview: previewOf(row.kind, row.shown),
  };
};
const installView = (row: InstallRow) => ({
  id: row._id, packageId: row.packageId, kind: row.kind, version: row.version, name: row.manifest.name, permissions: row.permissions, serverId: row.serverId,
  installedAt: row.createdAt, updatedAt: row.updatedAt,
  // Whoever sees this has to stop using it.
  blocked: row.versionState === 'approved' && row.packageState !== 'revoked' && row.suspendedAt === null ? null : (row.reason || 'revoked'),
  update: row.latestVersionId && row.latestVersion && row.latestVersionId !== row.versionId && compareVersions(row.latestVersion, row.version) > 0 ? row.latestVersion : null,
  incompatible: whyNot(row.kind, row.manifest.requires),
});
const myPublisher = ({ handle, name, publicKey, domain, verifiedAt, suspendedAt, reason }: PublisherRow) =>
  ({ handle, name, publicKey, domain, verified: verifiedAt !== null, suspended: suspendedAt !== null, reason });

// ── Looking around ──────────────────────────────────────────────────────────
router.get('/categories', authMiddleware, (_req, res) => {
  res.json({ kinds: KINDS.map((kind) => ({ kind, categories: CATEGORIES[kind], unavailable: missingHere(kind) })), bridge: BRIDGE_VERSION });
});

/**
 * @openapi
 * /marketplace/packages:
 *   get:
 *     tags: [Marketplace]
 *     summary: Onaylanmış paketleri ara ve süz
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Paketler ve toplam }
 *       400: { description: Süzgeç geçersiz }
 */
router.get('/packages', authMiddleware, limits.search(), async (req: Request, res: Response) => {
  const limit = parseBoundedPositiveIntQuery(req.query.limit, 40, 100);
  const offset = parseNonNegativeSafeIntQuery(req.query.offset, 0);
  const { kind } = req.query;
  if (limit === null || offset === null || (kind !== undefined && !(KINDS as readonly unknown[]).includes(kind))) return void res.status(400).json({ error: 'kind, limit or offset is not valid' });
  const { packages, total } = await Marketplace.list({
    kind: kind as Kind | undefined, q: word(req.query.q), category: word(req.query.category), tag: word(req.query.tag), publisher: word(req.query.publisher),
    featured: req.query.featured === 'true', sort: word(req.query.sort), limit, offset,
  });
  res.json({ packages: packages.map(listedView), total });
});

router.get('/packages/:id', authMiddleware, async (req: Request, res: Response) => {
  const row = await Marketplace.find(String(req.params.id));
  if (!row) return void res.status(404).json({ error: 'not_found' });
  const versions = await Marketplace.versions(row._id, false);
  const { description, homepage, source, changelog, requires } = row.manifest;
  res.json({
    ...listedView(row), description, homepage, source, changelog, requires, digest: row.digest, publicKey: row.publicKey,
    state: row.suspendedAt === null ? row.state : 'revoked', reason: row.reason,
    versions: versions.map((one) => ({ version: one.version, createdAt: one.createdAt, changelog: one.manifest.changelog, digest: one.digest })),
  });
});

/** The bytes the publisher signed. Whoever gets them checks the signature again and does not have to believe this server. */
router.get(['/packages/:id/download', '/packages/:id/versions/:version/download'], authMiddleware, async (req: Request, res: Response) => {
  const found = await Marketplace.download(String(req.params.id), req.params.version === undefined ? null : String(req.params.version));
  if (!found) return void res.status(404).json({ error: 'not_found' });
  if (!found.usable) {
    // Staff has to be able to look at what is not let through yet, or no longer.
    const [authority, owner] = await Promise.all([authorityOf(me(req)), Marketplace.owner(found.packageId)]);
    if (!(authority && may(authority, 'marketplace.moderate')) && owner?.userId !== me(req)) return void res.status(404).json({ error: 'not_found' });
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ id: found.packageId, kind: found.kind, version: found.version, state: found.state, digest: found.digest, signature: found.signature, publicKey: found.publicKey, package: found.package });
});

// ── Having ──────────────────────────────────────────────────────────────────
async function mayManageCommunity(userId: string, serverId: string): Promise<boolean> {
  if (!await Members.findOne(userId, serverId)) return false;
  const perms = await resolvePermissions(userId, serverId).catch(() => 0);
  return hasPermission(perms, PERMS.MANAGE_SERVER) || hasPermission(perms, PERMS.ADMIN);
}

router.get('/installs', authMiddleware, async (req: Request, res: Response) => {
  const serverId = word(req.query.serverId);
  if (serverId && !await mayManageCommunity(me(req), serverId)) return void res.status(403).json({ error: 'No permission' });
  res.json({ installs: (await Marketplace.installs(serverId ? { serverId } : { userId: me(req) })).map(installView) });
});

const sameSet = (a: readonly string[], b: unknown): boolean => Array.isArray(b) && b.length === a.length && new Set(b).size === b.length && a.every((one) => b.includes(one));

/** Installs, or changes to another version. The answer to 400 and 409 says what has to be agreed to first. */
router.post('/installs', authMiddleware, limits.bots(), async (req: Request, res: Response) => {
  const body = bodyOf(req);
  const packageId = word(body.packageId);
  const wanted = body.version === undefined ? null : body.version;
  if (!packageId || !PACKAGE_ID_PATTERN.test(packageId) || (wanted !== null && !isVersion(wanted))) return void res.status(400).json({ error: 'packageId or version is not valid' });
  const found = await Marketplace.download(packageId, wanted);
  if (!found) return void res.status(404).json({ error: 'not_found' });
  if (found.kind === 'template') return void res.status(400).json({ error: 'A template is used, not installed' });
  const serverId = found.kind === 'plugin' ? word(body.serverId) : undefined;
  if (found.kind === 'plugin') {
    if (!serverId) return void res.status(400).json({ error: 'serverId required' });
    if (!await mayManageCommunity(me(req), serverId)) return void res.status(403).json({ error: 'No permission' });
  }
  const holder = serverId ? { serverId } : { userId: me(req) };
  const before = (await Marketplace.installs(holder)).find((one) => one.packageId === packageId);
  if (!found.usable || (found.withdrawn && !before)) return void res.status(409).json({ error: 'not_available' });
  const reasons = whyNot(found.kind, found.manifest.requires);
  if (reasons.length) return void res.status(409).json({ error: 'incompatible', reasons });
  // Not older than what is there: whoever wants that takes the package away first.
  if (before && compareVersions(found.version, before.version) < 0 && installView(before).blocked === null) return void res.status(409).json({ error: 'older_version' });
  if (before && before.publicKey !== found.publicKey && body.acceptedKey !== found.publicKey) return void res.status(409).json({ error: 'publisher_key_changed', publicKey: found.publicKey });
  if (!sameSet(found.manifest.permissions, body.acceptedPermissions)) return void res.status(400).json({ error: 'consent_required', permissions: found.manifest.permissions });

  const done = await Marketplace.install(holder, found._id, found.manifest.permissions, serverId ? LIMITS.plugins : LIMITS.installs);
  if (done === 'not_usable') return void res.status(409).json({ error: 'not_available' });
  if (done === 'too_many') return void res.status(409).json({ error: 'too_many' });
  if (serverId) {
    await Auth.insertAuditLog({ serverId, actorId: me(req), actorName: String(castAuthed(req).user.username ?? ''), action: 'PACKAGE_INSTALLED', targetId: packageId, targetName: found.manifest.name, extra: { version: found.version, digest: found.digest, permissions: found.manifest.permissions } });
    await syncInstalledPlugins();
  }
  res.status(before ? 200 : 201).json(installView(done));
});

router.delete('/installs/:id', authMiddleware, limits.bots(), async (req: Request, res: Response) => {
  const found = await Marketplace.installById(String(req.params.id));
  const mine = found && (found.serverId ? await mayManageCommunity(me(req), found.serverId) : found.userId === me(req));
  if (!found || !mine || !await Marketplace.uninstall(found._id)) return void res.status(404).json({ error: 'not_found' });
  if (found.serverId) {
    await Auth.insertAuditLog({ serverId: found.serverId, actorId: me(req), actorName: String(castAuthed(req).user.username ?? ''), action: 'PACKAGE_REMOVED', targetId: found.packageId, targetName: found.manifest.name, extra: { version: found.version } });
    await syncInstalledPlugins();
  } else if (found.kind === 'game') {
    await Marketplace.endGameGrants(found.packageId, me(req));
  }
  res.json({ ok: true });
});

/** A community from a template. */
router.post('/packages/:id/use', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const { version, name } = bodyOf(req);
  if (version !== undefined && !isVersion(version)) return void res.status(400).json({ error: 'version is not valid' });
  const found = await Marketplace.download(String(req.params.id), version ?? null);
  if (!found || found.kind !== 'template') return void res.status(404).json({ error: 'not_found' });
  if (!found.usable || found.withdrawn) return void res.status(409).json({ error: 'not_available' });
  const reasons = whyNot(found.kind, found.manifest.requires);
  if (reasons.length) return void res.status(409).json({ error: 'incompatible', reasons });
  const bytes = Buffer.from(found.package, 'utf8');
  const read = digestOf(bytes) === found.digest && signedBy(found.publicKey, packageMessage(bytes), found.signature) ? await readPackage(bytes) : null;
  if (!read?.ok || !('categories' in read.pkg.content)) return void res.status(409).json({ error: 'not_what_was_signed' });
  const { icon, categories } = read.pkg.content;
  const server = await createServerFromTemplate(me(req), (word(name, 50) ?? read.pkg.name).slice(0, 50), { icon, description: read.pkg.summary, tags: JSON.stringify(read.pkg.tags), categories }, req.app.get('io'));
  await Marketplace.used(found.packageId);
  res.status(201).json({ server });
});

router.post('/packages/:id/report', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const { reason, detail = '', version } = bodyOf(req);
  if (!(REPORT_REASONS as readonly unknown[]).includes(reason) || typeof detail !== 'string' || detail.length > 1000 || (version !== undefined && !isVersion(version))) {
    return void res.status(400).json({ error: `reason: one of ${REPORT_REASONS.join(', ')}; detail: up to 1000 characters` });
  }
  if (!await Marketplace.owner(String(req.params.id))) return void res.status(404).json({ error: 'not_found' });
  const made = await Marketplace.report(String(req.params.id), version ?? null, me(req), String(reason), detail.trim());
  // Said twice is said once.
  res.status(made ? 201 : 200).json({ ok: true });
});

// ── Publishing ──────────────────────────────────────────────────────────────
router.get('/publisher', authMiddleware, async (req: Request, res: Response) => {
  const mine = await Marketplace.publisherOf(me(req));
  // What has to be signed to show that one has the key (docs/MARKETPLACE.md).
  res.json({ userId: me(req), publisher: mine && myPublisher(mine), packages: mine ? await Marketplace.ofPublisher(mine._id) : [] });
});

/** Registers the publisher, or changes the key. Needs the key's signature over account, handle and key. */
router.put('/publisher', authMiddleware, limits.write(), requireStepUp('marketplace.key'), async (req: Request, res: Response) => {
  const { handle, publicKey, proof } = bodyOf(req);
  const name = word(bodyOf(req).name, 60);
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle) || !isPublicKey(publicKey)) return void res.status(400).json({ error: 'handle or publicKey is not valid' });
  if (!signedBy(publicKey, publisherMessage(me(req), handle, publicKey), proof)) return void res.status(400).json({ error: 'proof_invalid' });
  const mine = await Marketplace.publisherOf(me(req));
  if (!mine) {
    if (!name) return void res.status(400).json({ error: 'name required' });
    const made = await Marketplace.createPublisher(me(req), handle, name, publicKey);
    return made ? void res.status(201).json(myPublisher(made)) : void res.status(409).json({ error: 'handle_taken' });
  }
  if (mine.handle !== handle) return void res.status(409).json({ error: 'handle_cannot_change' });
  if (mine.publicKey !== publicKey) await Marketplace.changeKey(mine._id, publicKey);
  res.json(myPublisher((await Marketplace.publisherOf(me(req)))!));
});

const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Whoever can put the key at an address of the domain is who the domain belongs to. */
router.post('/publisher/verify', authMiddleware, limits.bots(), async (req: Request, res: Response) => {
  const mine = await Marketplace.publisherOf(me(req));
  if (!mine) return void res.status(404).json({ error: 'not_a_publisher' });
  const { domain } = bodyOf(req);
  if (typeof domain !== 'string' || !DOMAIN.test(domain)) return void res.status(400).json({ error: 'domain is not valid' });
  let keys: unknown;
  try {
    const answer = await fetchT(`https://${domain}/.well-known/bridge-publisher.json`, { redirect: 'error', timeoutMs: 5000 });
    keys = answer.ok ? (JSON.parse(await beginning(answer)) as { keys?: unknown }).keys : undefined;
  } catch (err) {
    logger.info({ event: 'marketplace.domain.unreadable', domain, err: (err as Error).name }, 'Domain of a publisher could not be read');
  }
  if (!Array.isArray(keys) || !keys.includes(mine.publicKey) || !await Marketplace.verified(mine._id, mine.publicKey, domain)) return void res.status(409).json({ error: 'key_not_found_at_domain' });
  res.json(myPublisher((await Marketplace.publisherOf(me(req)))!));
});

/** At most 16 KiB, however much is sent. */
async function beginning(answer: globalThis.Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of answer.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > 16_384) throw new Error('too large');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

router.post('/packages', authMiddleware, limits.bots(), async (req: Request, res: Response) => {
  const { package: text, signature } = bodyOf(req);
  if (typeof text !== 'string' || text.length > MAX_PACKAGE_BYTES || typeof signature !== 'string') return void res.status(400).json({ error: 'package and signature are required' });
  const mine = await Marketplace.publisherOf(me(req));
  if (!mine) return void res.status(403).json({ error: 'not_a_publisher' });
  if (mine.suspendedAt !== null) return void res.status(403).json({ error: 'suspended', reason: mine.reason });
  const bytes = Buffer.from(text, 'utf8');
  if (!signedBy(mine.publicKey, packageMessage(bytes), signature)) return void res.status(400).json({ error: 'signature_invalid' });
  const read = await readPackage(bytes);
  if (!read.ok) return void res.status(400).json({ error: 'package_invalid', problems: read.problems });
  if (read.pkg.id.split('.')[0] !== mine.handle) return void res.status(403).json({ error: 'id_of_somebody_else' });
  const done = await Marketplace.publish(mine, read.pkg, text, digestOf(bytes), signature, LIMITS);
  if (!done.ok) return void res.status(409).json({ error: done.refusal });
  res.status(201).json({ id: read.pkg.id, version: read.pkg.version, digest: done.version.digest, state: 'pending' });
});

/** Out of the catalogue. Whoever has it keeps it: only staff can stop a package. */
for (const [path, from, to] of [['withdraw', 'listed', 'withdrawn'], ['relist', 'withdrawn', 'listed']] as const) {
  router.post(`/packages/:id/${path}`, authMiddleware, limits.write(), async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if ((await Marketplace.owner(id))?.userId !== me(req)) return void res.status(404).json({ error: 'not_found' });
    if (!await Marketplace.setState(id, [from], to, null)) return void res.status(409).json({ error: 'not_possible_now' });
    res.json({ ok: true });
  });
}

export default router;
