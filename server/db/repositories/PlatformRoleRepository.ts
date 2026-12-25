// server/db/repositories/PlatformRoleRepository.ts
// Roles on the whole installation (migration 112). The rules are in lib/platformRoles.ts.

import type { PoolClient } from 'pg';
import {
  BUILT_IN_ROLES, isBuiltInRole, isCapability, refuseGrant, refuseOwnerChange, refuseRoleChange,
  type Authority, type Capability, type RoleRefusal,
} from '../../lib/platformRoles';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';

export interface CustomRole { id: string; name: string; capabilities: Capability[]; createdAt: number; updatedAt: number }
export interface RoleGrant { userId: string; username: string | null; roleId: string; grantedBy: string | null; grantedAt: number; expiresAt: number | null }
export type RoleOutcome = { ok: true } | { ok: false; refusal: RoleRefusal | 'user_not_found' | 'role_not_found' | 'role_in_use' | 'name_taken' };

/** One change of who may do what at a time, over all nodes: two owners cannot end each other's ownership at once. */
const ROLE_LOCK = 0x6272_726f;
type Queries = Pick<PoolClient, 'query'>;
type Row = Record<string, unknown>;

const listed = (value: unknown): Capability[] => (Array.isArray(value) ? value.filter(isCapability) : []);

async function authorityOf(q: Queries, userId: string): Promise<Authority | null> {
  const user = (await q.query<{ isAdmin: boolean }>('SELECT "isAdmin" FROM users WHERE _id = $1', [userId])).rows[0];
  if (!user) return null;
  const { rows } = await q.query<{ roleId: string; capabilities: unknown }>(
    `SELECT g."roleId", r.capabilities FROM platform_role_grants g LEFT JOIN platform_roles r ON r._id = g."roleId"
     WHERE g."userId" = $1 AND (g."expiresAt" IS NULL OR g."expiresAt" > $2)`, [userId, Date.now()]);
  const capabilities = new Set<Capability>();
  for (const row of rows) for (const one of isBuiltInRole(row.roleId) ? BUILT_IN_ROLES[row.roleId] : listed(row.capabilities)) capabilities.add(one);
  return { userId, owner: user.isAdmin === true, capabilities, roles: rows.map((row) => row.roleId) };
}

async function capabilitiesOf(q: Queries, roleId: string): Promise<readonly Capability[] | null> {
  if (isBuiltInRole(roleId)) return BUILT_IN_ROLES[roleId];
  const row = (await q.query<{ capabilities: unknown }>('SELECT capabilities FROM platform_roles WHERE _id = $1', [roleId])).rows[0];
  return row ? listed(row.capabilities) : null;
}

/** The actor's authority is read under the lock: whoever lost it a moment ago cannot use it any more. */
const change = (actorId: string, work: (q: PoolClient, actor: Authority) => Promise<RoleOutcome>): Promise<RoleOutcome> =>
  withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ROLE_LOCK]);
    const actor = await authorityOf(client, actorId);
    return actor ? work(client, actor) : { ok: false, refusal: 'missing_capability' };
  });
const refused = (refusal: Exclude<RoleOutcome, { ok: true }>['refusal']): RoleOutcome => ({ ok: false, refusal });

class PlatformRoleRepository {
  authority(userId: string): Promise<Authority | null> { return authorityOf(pool, userId); }

  async customRoles(): Promise<CustomRole[]> {
    const { rows } = await pool.query<Row>('SELECT * FROM platform_roles ORDER BY LOWER(name)');
    return rows.map((row) => ({
      id: String(row._id), name: String(row.name), capabilities: listed(row.capabilities),
      createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
    }));
  }

  async grants(): Promise<RoleGrant[]> {
    const { rows } = await pool.query<Row>(
      `SELECT g.*, u.username FROM platform_role_grants g JOIN users u ON u._id = g."userId"
       WHERE g."expiresAt" IS NULL OR g."expiresAt" > $1 ORDER BY LOWER(u.username), g."roleId" LIMIT 1000`, [Date.now()]);
    return rows.map((row) => ({
      userId: String(row.userId), username: row.username as string | null, roleId: String(row.roleId), grantedBy: row.grantedBy as string | null,
      grantedAt: Number(row.grantedAt), expiresAt: row.expiresAt === null ? null : Number(row.expiresAt),
    }));
  }

  grant(actorId: string, userId: string, roleId: string, expiresAt: number | null): Promise<RoleOutcome> {
    return change(actorId, async (q, actor) => {
      const target = await authorityOf(q, userId);
      if (!target) return refused('user_not_found');
      const gives = await capabilitiesOf(q, roleId);
      if (!gives) return refused('role_not_found');
      const refusal = refuseGrant(actor, target, gives);
      if (refusal) return refused(refusal);
      await q.query(
        `INSERT INTO platform_role_grants ("userId", "roleId", "grantedBy", "grantedAt", "expiresAt") VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT ("userId", "roleId") DO UPDATE SET "grantedBy" = $3, "grantedAt" = $4, "expiresAt" = $5`,
        [userId, roleId, actorId, Date.now(), expiresAt]);
      return { ok: true };
    });
  }

  revoke(actorId: string, userId: string, roleId: string): Promise<RoleOutcome> {
    return change(actorId, async (q, actor) => {
      const target = await authorityOf(q, userId);
      if (!target) return refused('user_not_found');
      const refusal = refuseGrant(actor, target, (await capabilitiesOf(q, roleId)) ?? []);
      if (refusal) return refused(refusal);
      const { rowCount } = await q.query('DELETE FROM platform_role_grants WHERE "userId" = $1 AND "roleId" = $2', [userId, roleId]);
      return rowCount ? { ok: true } : refused('role_not_found');
    });
  }

  /** Creates the role, or changes it when it is there. */
  saveRole(actorId: string, id: string, name: string, capabilities: readonly Capability[], create: boolean): Promise<RoleOutcome> {
    return change(actorId, async (q, actor) => {
      const before = isBuiltInRole(id) ? null : await capabilitiesOf(q, id);
      if (!create && !before) return refused('role_not_found');
      const refusal = refuseRoleChange(actor, create ? null : id, before ?? [], capabilities);
      if (refusal) return refused(refusal);
      const taken = await q.query('SELECT 1 FROM platform_roles WHERE LOWER(name) = LOWER($1) AND _id <> $2', [name, id]);
      if (taken.rows.length) return refused('name_taken');
      const now = Date.now();
      await q.query(
        `INSERT INTO platform_roles (_id, name, capabilities, "createdBy", "createdAt", "updatedAt") VALUES ($1, $2, $3::jsonb, $4, $5, $5)
         ON CONFLICT (_id) DO UPDATE SET name = $2, capabilities = $3::jsonb, "updatedAt" = $5`,
        [id, name, JSON.stringify(capabilities), actorId, now]);
      return { ok: true };
    });
  }

  removeRole(actorId: string, id: string): Promise<RoleOutcome> {
    return change(actorId, async (q, actor) => {
      const before = isBuiltInRole(id) ? null : await capabilitiesOf(q, id);
      if (!before) return refused('role_not_found');
      const refusal = refuseRoleChange(actor, id, before, []);
      if (refusal) return refused(refusal);
      const held = await q.query('SELECT 1 FROM platform_role_grants WHERE "roleId" = $1 LIMIT 1', [id]);
      if (held.rows.length) return refused('role_in_use');
      await q.query('DELETE FROM platform_roles WHERE _id = $1', [id]);
      return { ok: true };
    });
  }

  setOwner(actorId: string, userId: string, owner: boolean): Promise<RoleOutcome> {
    return change(actorId, async (q, actor) => {
      const target = await authorityOf(q, userId);
      if (!target) return refused('user_not_found');
      const owners = (await q.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM users WHERE "isAdmin" = TRUE')).rows[0]?.n ?? 0;
      const refusal = refuseOwnerChange(actor, target, owner, owners);
      if (refusal) return refused(refusal);
      await q.query('UPDATE users SET "isAdmin" = $2 WHERE _id = $1', [userId, owner]);
      return { ok: true };
    });
  }
}

export default new PlatformRoleRepository();
