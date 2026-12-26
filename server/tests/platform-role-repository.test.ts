// Who may do what on the installation: that the rules (lib/platformRoles.ts) are asked with what is true under the lock, and over HTTP.
import { FakeSql } from './helpers/sqlTables';
const mockSql = new FakeSql();
jest.mock('../db/postgres/pool', () => ({ pool: mockSql }));
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
const mockAuthority = jest.fn(), mockLog = jest.fn();
jest.mock('../db/repositories', () => ({ Auth: { insertAdminLog: mockLog }, PlatformRoles: jest.requireActual('../db/repositories/PlatformRoleRepository').default }));
jest.mock('../lib/adminAuthority', () => ({ authorityOf: mockAuthority }));
jest.mock('../middleware/auth', () => ({ authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'boss' }; next(); } }));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
jest.mock('../lib/stepUp', () => ({ requireStepUp: () => mockPass() }));

import express from 'express';
import request from 'supertest';
import PlatformRoles from '../db/repositories/PlatformRoleRepository';
import { BUILT_IN_ROLES, CAPABILITIES } from '../lib/platformRoles';
import { rolesRouter } from '../routes/admin/roles';

interface Person { isAdmin?: boolean; roles?: string[] }
let people: Record<string, Person>;
let roles: Record<string, unknown>;
let owners: number, held: boolean, taken: boolean;
const no = (refusal: string) => ({ ok: false, refusal });

beforeEach(() => {
  people = { boss: { isAdmin: true }, second: { isAdmin: true }, helper: { roles: ['managers'] }, them: {}, reader: { roles: ['auditor'] } };
  roles = { managers: ['roles.manage', 'users.read', 'not.known', 7], readers: ['users.read'], broken: 'x' };
  owners = 2; held = false; taken = false;
  mockLog.mockReset(); mockAuthority.mockReset();
  mockSql.reset();
  mockSql.on(/^(INSERT|UPDATE|DELETE)/, [{ _id: 1 }])
    .on(/^SELECT "isAdmin"/, ([id]) => (people[String(id)] ? [{ isAdmin: people[String(id)]!.isAdmin ?? false }] : []))
    .on(/^SELECT g\."roleId"/, ([id]) => (people[String(id)]?.roles ?? []).map((roleId) => ({ roleId, capabilities: roles[roleId] ?? null })))
    .on(/^SELECT capabilities/, ([id]) => (String(id) in roles ? [{ capabilities: roles[String(id)] }] : []))
    .on(/^SELECT 1 FROM platform_roles/, () => (taken ? [{}] : [])).on(/^SELECT 1 FROM platform_role_grants/, () => (held ? [{}] : []))
    .on(/^SELECT COUNT/, () => (owners < 0 ? [] : [{ n: owners }]));
});

describe('under the lock', () => {
  it('reads what somebody has: built-in and own roles, and nothing that is not known', async () => {
    expect(await PlatformRoles.authority('nobody')).toBeNull();
    expect([...(await PlatformRoles.authority('helper'))!.capabilities].sort()).toEqual(['roles.manage', 'users.read']);
    expect([...(await PlatformRoles.authority('reader'))!.capabilities].sort()).toEqual([...BUILT_IN_ROLES.auditor].sort());
  });

  it('somebody who lost everything a moment ago can do nothing', async () => {
    expect(await PlatformRoles.grant('gone', 'them', 'readers', null)).toEqual(no('missing_capability'));
    expect(await PlatformRoles.grant('them', 'reader', 'readers', null)).toEqual(no('missing_capability'));
    expect(mockSql.changes()).toEqual([]);
    expect(mockSql.said[1]!.sql).toContain('pg_advisory_xact_lock');
  });

  it('gives and takes a role', async () => {
    expect(await PlatformRoles.grant('boss', 'nobody', 'readers', null)).toEqual(no('user_not_found'));
    expect(await PlatformRoles.grant('boss', 'them', 'nothing', null)).toEqual(no('role_not_found'));
    expect(await PlatformRoles.grant('helper', 'them', 'auditor', null)).toEqual(no('more_than_you_have'));
    expect(await PlatformRoles.grant('helper', 'them', 'readers', 99)).toEqual({ ok: true });
    expect(mockSql.last(/^INSERT/)!.params).toEqual(['them', 'readers', 'helper', expect.any(Number), 99]);
    expect(await PlatformRoles.revoke('boss', 'nobody', 'readers')).toEqual(no('user_not_found'));
    expect(await PlatformRoles.revoke('helper', 'boss', 'readers')).toEqual(no('target_has_more'));
    expect(await PlatformRoles.revoke('boss', 'them', 'nothing')).toEqual({ ok: true });
    mockSql.on(/^DELETE/, []);
    expect(await PlatformRoles.revoke('boss', 'them', 'readers')).toEqual(no('role_not_found'));
  });

  it('makes, changes and removes roles', async () => {
    expect(await PlatformRoles.saveRole('boss', 'r9', 'New', ['users.read'], true)).toEqual({ ok: true });
    expect(await PlatformRoles.saveRole('boss', 'r9', 'New', ['users.read'], false)).toEqual(no('role_not_found'));
    expect(await PlatformRoles.saveRole('boss', 'auditor', 'New', ['users.read'], false)).toEqual(no('role_not_found'));
    expect(await PlatformRoles.saveRole('helper', 'managers', 'Managers', [...CAPABILITIES], false)).toMatchObject({ ok: false });
    expect(await PlatformRoles.saveRole('boss', 'broken', 'Mended', ['users.read'], false)).toEqual({ ok: true });
    taken = true;
    expect(await PlatformRoles.saveRole('boss', 'readers', 'Managers', ['users.read'], false)).toEqual(no('name_taken'));
    expect(await PlatformRoles.removeRole('boss', 'auditor')).toEqual(no('role_not_found'));
    expect(await PlatformRoles.removeRole('boss', 'nothing')).toEqual(no('role_not_found'));
    expect(await PlatformRoles.removeRole('helper', 'managers')).toEqual(no('yourself'));
    held = true; expect(await PlatformRoles.removeRole('boss', 'readers')).toEqual(no('role_in_use'));
    held = false; expect(await PlatformRoles.removeRole('boss', 'readers')).toEqual({ ok: true });
  });

  it('makes and ends owners, but never the last one', async () => {
    expect(await PlatformRoles.setOwner('boss', 'nobody', true)).toEqual(no('user_not_found'));
    expect(await PlatformRoles.setOwner('helper', 'them', true)).toEqual(no('only_an_owner'));
    expect(await PlatformRoles.setOwner('boss', 'them', true)).toEqual({ ok: true });
    for (const n of [1, -1]) { owners = n; expect(await PlatformRoles.setOwner('boss', 'second', false)).toEqual(no('last_owner')); }
    owners = 2; expect(await PlatformRoles.setOwner('boss', 'second', false)).toEqual({ ok: true });
  });
});

describe('over HTTP', () => {
  const app = express();
  app.use(express.json(), rolesRouter);
  const as = (capabilities: string[] | 'owner' | null) => mockAuthority.mockResolvedValue(capabilities && { userId: 'boss', owner: capabilities === 'owner', roles: ['x'], capabilities: new Set(capabilities === 'owner' ? [] : capabilities) });
  const actions = () => mockLog.mock.calls.map(([one]) => one.action);

  it('says what one may do oneself', async () => {
    for (const [who, owner, count] of [[null, false, 0], [['users.read'], false, 1], ['owner', true, CAPABILITIES.length]] as const) {
      as(who as string[] | 'owner' | null);
      const { body } = await request(app).get('/me');
      expect([body.owner, body.capabilities.length]).toEqual([owner, count]);
    }
  });

  it('lists the roles with who has them, only for who may read them', async () => {
    mockSql.on(/^SELECT \* FROM platform_roles/, [{ _id: 'r1', name: 'Own', capabilities: ['users.read', 'odd'], createdAt: '1', updatedAt: '2' }])
      .on(/^SELECT g\.\*/, [{ userId: 'u', username: null, roleId: 'r1', grantedBy: null, grantedAt: '3', expiresAt: '4' }, { userId: 'v', username: 'v', roleId: 'r1', grantedBy: 'boss', grantedAt: '3', expiresAt: null }]);
    as([]); expect((await request(app).get('/roles')).status).toBe(403);
    as(['roles.read']);
    const { body } = await request(app).get('/roles');
    expect(body.roles.at(-1)).toEqual({ id: 'r1', name: 'Own', builtIn: false, capabilities: ['users.read'] });
    expect(body.roles.filter((r: { builtIn: boolean }) => r.builtIn)).toHaveLength(Object.keys(BUILT_IN_ROLES).length);
    expect(body.grants.map((g: { expiresAt: number | null }) => g.expiresAt)).toEqual([4, null]);
  });

  it('refuses a role that says nothing or takes the name of a built-in one', async () => {
    as('owner');
    const good = { name: 'Own', capabilities: ['users.read'] };
    for (const body of [{}, [], { ...good, name: 7 }, { ...good, name: ' ' }, { ...good, name: 'x'.repeat(61) }, { ...good, name: ' Auditor ' }, { ...good, capabilities: 'all' }, { ...good, capabilities: [] }, { ...good, capabilities: ['all'] }]) {
      expect((await request(app).post('/roles').send(body)).status).toBe(400);
      expect((await request(app).put('/roles/readers').send(body)).status).toBe(400);
    }
    expect(mockSql.changes()).toEqual([]);
    const made = await request(app).post('/roles').send({ name: ' Own ', capabilities: ['users.read', 'users.read'] });
    expect([made.status, made.body.name, made.body.capabilities]).toEqual([201, 'Own', ['users.read']]);
    expect((await request(app).put('/roles/readers').send(good)).status).toBe(200);
    expect((await request(app).put('/roles/nothing').send(good)).status).toBe(404);
    taken = true;
    expect((await request(app).post('/roles').send(good)).status).toBe(409);
    expect((await request(app).delete('/roles/readers')).status).toBe(200);
    expect(actions()).toEqual(['role_create', 'role_change', 'role_remove']);
  });

  it('gives a role for good or for a time that makes sense, and records only what happened', async () => {
    as('owner');
    const give = (body?: object, who = 'them') => request(app).put(`/users/${who}/roles/readers`).send(body);
    for (const expiresAt of ['soon', 1.5, Date.now() - 1, Date.now() + 400 * 86_400_000]) expect((await give({ expiresAt })).status).toBe(400);
    expect((await give({}, 'boss')).status).toBe(403);
    expect(actions()).toEqual([]);
    expect((await give()).status).toBe(200);
    expect((await give({ expiresAt: Date.now() + 86_400_000 })).status).toBe(200);
    expect((await request(app).delete('/users/them/roles/readers')).status).toBe(200);
    expect(actions()).toEqual(['role_grant', 'role_grant', 'role_revoke']);
  });
});
