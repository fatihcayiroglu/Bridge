// server/db/repositories/MarketplaceRepository.ts
//
// Packages of the marketplace (migration 115). What may be done is decided in lib/marketplace; here it is made sure that
// it is still true at the moment it is written.

import { v4 as uuidv4 } from 'uuid';
import type { PoolClient } from 'pg';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';
import { compareVersions, type Kind, type Package } from '../../lib/marketplace/package';

export interface PublisherRow {
  _id: string; userId: string; handle: string; name: string; publicKey: string;
  domain: string | null; verifiedAt: number | null; suspendedAt: number | null; reason: string | null; createdAt: number;
}
export type VersionState = 'pending' | 'approved' | 'rejected' | 'revoked';
export type Manifest = Omit<Package, 'content'>;
export interface VersionRow {
  _id: string; packageId: string; version: string; state: VersionState; digest: string; signature: string; publicKey: string;
  manifest: Manifest; reviewedAt: number | null; reason: string | null; createdAt: number;
}
export interface ListedRow {
  _id: string; kind: Kind; state: 'listed' | 'withdrawn' | 'revoked'; featured: boolean; uses: number; reason: string | null; updatedAt: number; createdAt: number;
  versionId: string; version: string; digest: string; publicKey: string; manifest: Manifest;
  handle: string; publisherName: string; domain: string | null; verifiedAt: number | null; suspendedAt: number | null; installs: number;
  /** The signed bytes, only of what there is something to be seen of. */
  shown: string | null;
}
export interface InstallRow {
  _id: string; packageId: string; versionId: string; userId: string | null; serverId: string | null; permissions: string[]; publicKey: string; createdAt: number; updatedAt: number;
  kind: Kind; version: string; manifest: Manifest; versionState: VersionState; packageState: string; suspendedAt: number | null; reason: string | null;
  latestVersion: string | null; latestVersionId: string | null;
}
export interface Holder { userId?: string; serverId?: string }

const PUBLISHER = '_id, "userId", handle, name, "publicKey", domain, "verifiedAt", "suspendedAt", reason, "createdAt"';
const VERSION = '_id, "packageId", version, state, digest, signature, "publicKey", manifest, "reviewedAt", reason, "createdAt"';
const LISTED = `p._id, p.kind, p.state, p.featured, p.uses, p.reason, p."updatedAt", p."createdAt",
  v._id AS "versionId", v.version, v.digest, v."publicKey", v.manifest,
  h.handle, h.name AS "publisherName", h.domain, h."verifiedAt", h."suspendedAt",
  (SELECT COUNT(*)::int FROM marketplace_installs i WHERE i."packageId" = p._id) AS installs,
  CASE WHEN p.kind IN ('theme', 'template') THEN v.package END AS shown`;
const OF = 'FROM marketplace_packages p JOIN marketplace_publishers h ON h._id = p."publisherId"';
const INSTALL = `SELECT i._id, i."packageId", i."versionId", i."userId", i."serverId", i.permissions, i."publicKey", i."createdAt", i."updatedAt",
    p.kind, v.version, v.manifest, v.state AS "versionState", p.state AS "packageState", h."suspendedAt",
    COALESCE(v.reason, p.reason, h.reason) AS reason, l.version AS "latestVersion", l._id AS "latestVersionId"
  FROM marketplace_installs i JOIN marketplace_packages p ON p._id = i."packageId" JOIN marketplace_publishers h ON h._id = p."publisherId"
  JOIN marketplace_versions v ON v._id = i."versionId" LEFT JOIN marketplace_versions l ON l._id = p."latestVersionId"`;
/** Whether what somebody has may still be used. A publisher who takes a package back does not take it from others. */
export const USABLE = `v.state = 'approved' AND p.state <> 'revoked' AND h."suspendedAt" IS NULL`;
const lock = (client: PoolClient, id: string) => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`marketplace:${id}`]);

class MarketplaceRepository {
  // ── Publishers ─────────────────────────────────────────────────────────────
  async publisherOf(userId: string): Promise<PublisherRow | null> {
    return (await pool.query<PublisherRow>(`SELECT ${PUBLISHER} FROM marketplace_publishers WHERE "userId" = $1`, [userId])).rows[0] ?? null;
  }
  async publisher(id: string): Promise<PublisherRow | null> {
    return (await pool.query<PublisherRow>(`SELECT ${PUBLISHER} FROM marketplace_publishers WHERE _id = $1`, [id])).rows[0] ?? null;
  }
  /** Null where the account publishes already or the handle is taken. */
  async createPublisher(userId: string, handle: string, name: string, publicKey: string): Promise<PublisherRow | null> {
    return (await pool.query<PublisherRow>(
      `INSERT INTO marketplace_publishers (_id, "userId", handle, name, "publicKey", "createdAt") VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING RETURNING ${PUBLISHER}`, [uuidv4(), userId, handle, name, publicKey, Date.now()])).rows[0] ?? null;
  }
  /** Whoever shows a new key is not known to be the one who was verified. */
  async changeKey(id: string, publicKey: string): Promise<void> {
    await pool.query('UPDATE marketplace_publishers SET "publicKey" = $2, "verifiedAt" = NULL, domain = NULL WHERE _id = $1', [id, publicKey]);
  }
  /** For the key that was looked at only. */
  async verified(id: string, publicKey: string, domain: string): Promise<boolean> {
    return (await pool.query('UPDATE marketplace_publishers SET domain = $3, "verifiedAt" = $4 WHERE _id = $1 AND "publicKey" = $2 RETURNING _id', [id, publicKey, domain, Date.now()])).rows.length > 0;
  }
  async suspend(id: string, reason: string | null): Promise<boolean> {
    return (await pool.query('UPDATE marketplace_publishers SET "suspendedAt" = $2, reason = $3 WHERE _id = $1 RETURNING _id', [id, reason === null ? null : Date.now(), reason])).rows.length > 0;
  }
  async publishers(limit: number, offset: number): Promise<Array<PublisherRow & { packages: number }>> {
    return (await pool.query<PublisherRow & { packages: number }>(
      `SELECT ${PUBLISHER}, (SELECT COUNT(*)::int FROM marketplace_packages p WHERE p."publisherId" = h._id) AS packages
         FROM marketplace_publishers h ORDER BY "createdAt" DESC LIMIT $1 OFFSET $2`, [limit, offset])).rows;
  }

  // ── Packages and versions ──────────────────────────────────────────────────
  async publish(publisher: PublisherRow, pkg: Package, bytes: string, digest: string, signature: string, limits: { packages: number; pending: number }):
  Promise<{ ok: true; version: VersionRow } | { ok: false; refusal: 'kind_changed' | 'version_not_newer' | 'too_many' | 'package_revoked' | 'key_changed' }> {
    return withTransaction(async (client) => {
      // One after the other for a publisher: the limits below are counted.
      const now = await client.query<PublisherRow>(`SELECT ${PUBLISHER} FROM marketplace_publishers WHERE _id = $1 FOR UPDATE`, [publisher._id]);
      if (now.rows[0]?.publicKey !== publisher.publicKey || now.rows[0].suspendedAt !== null) return { ok: false, refusal: 'key_changed' };
      await lock(client, pkg.id);
      const known = (await client.query<{ kind: string; state: string }>('SELECT kind, state FROM marketplace_packages WHERE _id = $1', [pkg.id])).rows[0];
      if (known && known.kind !== pkg.kind) return { ok: false, refusal: 'kind_changed' };
      if (known?.state === 'revoked') return { ok: false, refusal: 'package_revoked' };
      const { rows: [counted] } = await client.query<{ packages: number; pending: number }>(
        `SELECT (SELECT COUNT(*)::int FROM marketplace_packages WHERE "publisherId" = $1) AS packages,
                (SELECT COUNT(*)::int FROM marketplace_versions v JOIN marketplace_packages p ON p._id = v."packageId" WHERE p."publisherId" = $1 AND v.state = 'pending') AS pending`, [publisher._id]);
      if ((!known && counted!.packages >= limits.packages) || counted!.pending >= limits.pending) return { ok: false, refusal: 'too_many' };
      const versions = await client.query<{ version: string }>('SELECT version FROM marketplace_versions WHERE "packageId" = $1', [pkg.id]);
      if (versions.rows.some((one) => compareVersions(pkg.version, one.version) <= 0)) return { ok: false, refusal: 'version_not_newer' };
      const at = Date.now();
      if (!known) await client.query('INSERT INTO marketplace_packages (_id, "publisherId", kind, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $4)', [pkg.id, publisher._id, pkg.kind, at]);
      const { content: _content, ...manifest } = pkg;
      const { rows } = await client.query<VersionRow>(
        `INSERT INTO marketplace_versions (_id, "packageId", version, digest, signature, "publicKey", manifest, package, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) RETURNING ${VERSION}`,
        [uuidv4(), pkg.id, pkg.version, digest, signature, publisher.publicKey, JSON.stringify(manifest), bytes, at]);
      return { ok: true, version: rows[0]! };
    });
  }

  async list(ask: { kind?: Kind; q?: string; category?: string; tag?: string; publisher?: string; featured?: boolean; sort?: string; limit: number; offset: number }): Promise<{ packages: ListedRow[]; total: number }> {
    const where = [`p.state = 'listed'`, 'h."suspendedAt" IS NULL'];
    const params: unknown[] = [];
    const and = (sql: (n: string) => string, value: unknown): void => { params.push(value); where.push(sql(`$${params.length}`)); };
    if (ask.kind) and((n) => `p.kind = ${n}`, ask.kind);
    if (ask.category) and((n) => `v.manifest->>'category' = ${n}`, ask.category);
    if (ask.tag) and((n) => `v.manifest->'tags' ? ${n}`, ask.tag);
    if (ask.publisher) and((n) => `h.handle = ${n}`, ask.publisher);
    if (ask.featured) where.push('p.featured');
    // A person looks for the text, not for a pattern.
    if (ask.q) and((n) => `(strpos(lower(v.manifest->>'name'), lower(${n})) > 0 OR strpos(lower(v.manifest->>'summary'), lower(${n})) > 0 OR strpos(p._id, lower(${n})) > 0 OR v.manifest->'tags' ? lower(${n}))`, ask.q);
    const from = `${OF} JOIN marketplace_versions v ON v._id = p."latestVersionId" WHERE ${where.join(' AND ')}`;
    const order = { newest: 'p."createdAt" DESC', updated: 'p."updatedAt" DESC', name: `lower(v.manifest->>'name')` }[ask.sort ?? ''] ?? 'p.featured DESC, installs DESC, p.uses DESC';
    const [rows, count] = await Promise.all([
      pool.query<ListedRow>(`SELECT ${LISTED} ${from} ORDER BY ${order}, p._id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, ask.limit, ask.offset]),
      pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n ${from}`, params),
    ]);
    return { packages: rows.rows, total: count.rows[0]?.n ?? 0 };
  }

  /** With its newest version that was let through, whatever its state is. */
  async find(id: string): Promise<ListedRow | null> {
    return (await pool.query<ListedRow>(`SELECT ${LISTED} ${OF} JOIN marketplace_versions v ON v._id = p."latestVersionId" WHERE p._id = $1`, [id])).rows[0] ?? null;
  }
  async owner(id: string): Promise<{ publisherId: string; userId: string; state: string; kind: Kind } | null> {
    return (await pool.query<{ publisherId: string; userId: string; state: string; kind: Kind }>(`SELECT p."publisherId", h."userId", p.state, p.kind ${OF} WHERE p._id = $1`, [id])).rows[0] ?? null;
  }
  async versions(packageId: string, all: boolean): Promise<VersionRow[]> {
    return (await pool.query<VersionRow>(`SELECT ${VERSION} FROM marketplace_versions WHERE "packageId" = $1 ${all ? '' : `AND state = 'approved'`} ORDER BY "createdAt" DESC LIMIT 200`, [packageId])).rows;
  }
  /** The signed bytes, with whether they may be used. */
  async download(packageId: string, version: string | null): Promise<(VersionRow & { package: string; kind: Kind; usable: boolean; withdrawn: boolean }) | null> {
    return (await pool.query<VersionRow & { package: string; kind: Kind; usable: boolean; withdrawn: boolean }>(
      `SELECT ${VERSION.split(', ').map((c) => `v.${c}`).join(', ')}, v.package, p.kind, (${USABLE}) AS usable, p.state = 'withdrawn' AS withdrawn
         ${OF} JOIN marketplace_versions v ON v."packageId" = p._id WHERE p._id = $1 AND ${version === null ? 'v._id = p."latestVersionId"' : 'v.version = $2'}`,
      version === null ? [packageId] : [packageId, version])).rows[0] ?? null;
  }
  async ofPublisher(publisherId: string): Promise<Array<{ _id: string; kind: Kind; state: string; reason: string | null; versions: Array<{ version: string; state: VersionState; reason: string | null; createdAt: number }> }>> {
    return (await pool.query(
      `SELECT p._id, p.kind, p.state, p.reason, json_agg(json_build_object('version', v.version, 'state', v.state, 'reason', v.reason, 'createdAt', v."createdAt") ORDER BY v."createdAt" DESC) AS versions
         FROM marketplace_packages p JOIN marketplace_versions v ON v."packageId" = p._id WHERE p."publisherId" = $1 GROUP BY p._id ORDER BY p."updatedAt" DESC`, [publisherId])).rows as never;
  }

  // ── Staff ──────────────────────────────────────────────────────────────────
  async waiting(limit: number, offset: number): Promise<Array<VersionRow & { kind: Kind; handle: string; publisherName: string; domain: string | null; verifiedAt: number | null; before: string | null; beforePermissions: string[] | null }>> {
    return (await pool.query(
      `SELECT ${VERSION.split(', ').map((c) => `v.${c}`).join(', ')}, p.kind, h.handle, h.name AS "publisherName", h.domain, h."verifiedAt",
              l.version AS before, l.manifest->'permissions' AS "beforePermissions"
         ${OF} JOIN marketplace_versions v ON v."packageId" = p._id LEFT JOIN marketplace_versions l ON l._id = p."latestVersionId"
        WHERE v.state = 'pending' ORDER BY v."createdAt" LIMIT $1 OFFSET $2`, [limit, offset])).rows as never;
  }
  async forStaff(q: string, limit: number, offset: number): Promise<unknown[]> {
    return (await pool.query(
      `SELECT p._id, p.kind, p.state, p.featured, p.uses, p.reason, p."createdAt", v.version, v.manifest->>'name' AS name, h._id AS "publisherId", h.handle, h."suspendedAt",
              (SELECT COUNT(*)::int FROM marketplace_installs i WHERE i."packageId" = p._id) AS installs,
              (SELECT COUNT(*)::int FROM marketplace_reports r WHERE r."packageId" = p._id AND r."closedAt" IS NULL) AS reports
         ${OF} LEFT JOIN marketplace_versions v ON v._id = p."latestVersionId"
        WHERE $1 = '' OR strpos(p._id, lower($1)) > 0 OR strpos(lower(v.manifest->>'name'), lower($1)) > 0
        ORDER BY p."updatedAt" DESC, p._id LIMIT $2 OFFSET $3`, [q, limit, offset])).rows;
  }

  private async setLatest(client: PoolClient, packageId: string): Promise<void> {
    const { rows } = await client.query<{ _id: string; version: string }>(`SELECT _id, version FROM marketplace_versions WHERE "packageId" = $1 AND state = 'approved'`, [packageId]);
    // One for trying is offered only as long as there is no finished one.
    const finished = rows.filter((one) => !one.version.includes('-'));
    const best = (finished.length ? finished : rows).sort((a, b) => compareVersions(b.version, a.version))[0];
    await client.query('UPDATE marketplace_packages SET "latestVersionId" = $2, "updatedAt" = $3 WHERE _id = $1', [packageId, best?._id ?? null, Date.now()]);
  }

  /** `digest`: of what the reviewer looked at. */
  async review(versionId: string, digest: string, reviewer: string, state: 'approved' | 'rejected', reason: string | null): Promise<VersionRow | 'not_found' | 'not_waiting' | 'something_else' | 'own_package'> {
    return withTransaction(async (client) => {
      const found = (await client.query<VersionRow & { userId: string }>(
        `SELECT v._id, v."packageId", v.state, v.digest, h."userId" ${OF} JOIN marketplace_versions v ON v."packageId" = p._id WHERE v._id = $1`, [versionId])).rows[0];
      if (!found) return 'not_found';
      await lock(client, found.packageId);
      if (found.userId === reviewer) return 'own_package';
      if (found.digest !== digest) return 'something_else';
      const { rows } = await client.query<VersionRow>(
        `UPDATE marketplace_versions SET state = $2, "reviewedBy" = $3, "reviewedAt" = $4, reason = $5 WHERE _id = $1 AND state = 'pending' RETURNING ${VERSION}`,
        [versionId, state, reviewer, Date.now(), reason]);
      if (!rows[0]) return 'not_waiting';
      if (state === 'approved') await this.setLatest(client, found.packageId);
      return rows[0];
    });
  }

  /** What was installed stops at once for the server, and for a client when it asks next. */
  async revokeVersion(packageId: string, version: string, reviewer: string, reason: string): Promise<boolean> {
    return withTransaction(async (client) => {
      await lock(client, packageId);
      const { rows } = await client.query(
        `UPDATE marketplace_versions SET state = 'revoked', "reviewedBy" = $3, "reviewedAt" = $4, reason = $5 WHERE "packageId" = $1 AND version = $2 AND state = 'approved' RETURNING _id`,
        [packageId, version, reviewer, Date.now(), reason]);
      if (rows.length) await this.setLatest(client, packageId);
      return rows.length > 0;
    });
  }
  async setState(packageId: string, from: readonly string[], to: 'listed' | 'withdrawn' | 'revoked', reason: string | null): Promise<boolean> {
    return (await pool.query('UPDATE marketplace_packages SET state = $2, reason = $3, "updatedAt" = $4 WHERE _id = $1 AND state = ANY($5::text[]) RETURNING _id', [packageId, to, reason, Date.now(), from])).rows.length > 0;
  }
  async feature(packageId: string, featured: boolean): Promise<boolean> {
    return (await pool.query('UPDATE marketplace_packages SET featured = $2 WHERE _id = $1 RETURNING _id', [packageId, featured])).rows.length > 0;
  }

  // ── Installations ──────────────────────────────────────────────────────────
  async installs(holder: Holder): Promise<InstallRow[]> {
    return (await pool.query<InstallRow>(`${INSTALL} WHERE ${holder.serverId ? 'i."serverId"' : 'i."userId"'} = $1 ORDER BY i."createdAt"`, [holder.serverId ?? holder.userId])).rows;
  }
  async installById(id: string): Promise<InstallRow | null> {
    return (await pool.query<InstallRow>(`${INSTALL} WHERE i._id = $1`, [id])).rows[0] ?? null;
  }
  /** Also changes the version of what is there. The version is looked at again: it may have been revoked a moment ago. */
  async install(holder: Holder, versionId: string, permissions: string[], most: number): Promise<InstallRow | 'not_usable' | 'too_many'> {
    const id = await withTransaction(async (client): Promise<string | 'not_usable' | 'too_many'> => {
      await lock(client, `holder:${holder.serverId ?? holder.userId}`);
      const found = (await client.query<{ packageId: string; publicKey: string }>(
        `SELECT v."packageId", v."publicKey" ${OF} JOIN marketplace_versions v ON v."packageId" = p._id WHERE v._id = $1 AND ${USABLE} FOR SHARE OF p, v, h`, [versionId])).rows[0];
      if (!found) return 'not_usable';
      const column = holder.serverId ? '"serverId"' : '"userId"';
      const there = await client.query<{ packageId: string }>(`SELECT "packageId" FROM marketplace_installs WHERE ${column} = $1`, [holder.serverId ?? holder.userId]);
      if (there.rows.length >= most && !there.rows.some((one) => one.packageId === found.packageId)) return 'too_many';
      const now = Date.now();
      const { rows } = await client.query<{ _id: string }>(
        `INSERT INTO marketplace_installs (_id, "packageId", "versionId", ${column}, permissions, "publicKey", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $7)
         ON CONFLICT (${column}, "packageId") WHERE ${column} IS NOT NULL
         DO UPDATE SET "versionId" = EXCLUDED."versionId", permissions = EXCLUDED.permissions, "publicKey" = EXCLUDED."publicKey", "updatedAt" = EXCLUDED."updatedAt" RETURNING _id`,
        [uuidv4(), found.packageId, versionId, holder.serverId ?? holder.userId, JSON.stringify(permissions), found.publicKey, now]);
      return rows[0]!._id;
    });
    if (id === 'not_usable' || id === 'too_many') return id;
    return (await this.installById(id)) ?? 'not_usable';
  }
  async uninstall(id: string): Promise<boolean> {
    return (await pool.query('DELETE FROM marketplace_installs WHERE _id = $1 RETURNING _id', [id])).rows.length > 0;
  }
  async used(packageId: string): Promise<void> {
    await pool.query('UPDATE marketplace_packages SET uses = uses + 1 WHERE _id = $1', [packageId]);
  }
  /** What the game interface let a game do ends with the game. */
  async endGameGrants(gameId: string, userId: string | null): Promise<number> {
    return (await pool.query('DELETE FROM game_sdk_grants WHERE "gameId" = $1 AND ($2::text IS NULL OR "userId" = $2) RETURNING _id', [gameId, userId])).rows.length;
  }
  async endGrantsOfPublisher(publisherId: string): Promise<number> {
    return (await pool.query(`DELETE FROM game_sdk_grants WHERE "gameId" IN (SELECT _id FROM marketplace_packages WHERE "publisherId" = $1 AND kind = 'game') RETURNING _id`, [publisherId])).rows.length;
  }
  async stopped(packageId: string): Promise<boolean> {
    return (await pool.query(`SELECT 1 ${OF} WHERE p._id = $1 AND (p.state = 'revoked' OR h."suspendedAt" IS NOT NULL)`, [packageId])).rows.length > 0;
  }
  /** Plugins that run in communities, without their bytes. */
  async runningPlugins(): Promise<Array<{ _id: string; serverId: string; versionId: string; permissions: string[] }>> {
    return (await pool.query<{ _id: string; serverId: string; versionId: string; permissions: string[] }>(
      `SELECT i._id, i."serverId", i."versionId", i.permissions FROM marketplace_installs i JOIN marketplace_packages p ON p._id = i."packageId"
         JOIN marketplace_publishers h ON h._id = p."publisherId" JOIN marketplace_versions v ON v._id = i."versionId"
        WHERE p.kind = 'plugin' AND i."serverId" IS NOT NULL AND ${USABLE}`)).rows;
  }
  async signed(versionId: string): Promise<{ package: string; digest: string; signature: string; publicKey: string } | null> {
    return (await pool.query<{ package: string; digest: string; signature: string; publicKey: string }>('SELECT package, digest, signature, "publicKey" FROM marketplace_versions WHERE _id = $1', [versionId])).rows[0] ?? null;
  }

  // ── Reports ────────────────────────────────────────────────────────────────
  async report(packageId: string, version: string | null, reporterId: string, reason: string, detail: string): Promise<boolean> {
    return (await pool.query(
      `INSERT INTO marketplace_reports (_id, "packageId", version, "reporterId", reason, detail, "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ("packageId", "reporterId") WHERE "closedAt" IS NULL DO NOTHING RETURNING _id`, [uuidv4(), packageId, version, reporterId, reason, detail, Date.now()])).rows.length > 0;
  }
  async reports(limit: number, offset: number): Promise<unknown[]> {
    return (await pool.query(
      `SELECT r._id, r."packageId", r.version, r.reason, r.detail, r."createdAt", u.username AS reporter, p.kind, p.state
         FROM marketplace_reports r JOIN marketplace_packages p ON p._id = r."packageId" LEFT JOIN users u ON u._id = r."reporterId"
        WHERE r."closedAt" IS NULL ORDER BY r."createdAt" LIMIT $1 OFFSET $2`, [limit, offset])).rows;
  }
  async closeReport(id: string, outcome: string): Promise<string | null> {
    return (await pool.query<{ packageId: string }>('UPDATE marketplace_reports SET "closedAt" = $2, outcome = $3 WHERE _id = $1 AND "closedAt" IS NULL RETURNING "packageId"', [id, Date.now(), outcome])).rows[0]?.packageId ?? null;
  }
}

export const Marketplace = new MarketplaceRepository();
