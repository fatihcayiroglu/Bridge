// Real PostgreSQL: roles on the whole installation, over HTTP, with real tokens and proofs.
import express from 'express';
import request from 'supertest';
import { PlatformRoles } from '../../db/repositories';
import { makeRefreshToken, makeToken } from '../../middleware/auth';
import { errorHandler } from '../../middleware/errorHandler';
import adminRouter from '../../routes/admin';
import { stepUpHeader } from '../helpers/stepUp';

const db = require('../../db/loader').default;
if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the role tests');

const [OWNER, OWNER2, MANAGER, PERSON, STAFF] = ['pgt-pr-owner', 'pgt-pr-owner2', 'pgt-pr-manager', 'pgt-pr-person', 'pgt-pr-staff'] as const;
const PEOPLE = [OWNER, OWNER2, MANAGER, PERSON, STAFF];
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await db._pool.query(sql, params)).rows;
const app = express();
app.use(express.json());
app.use('/admin', adminRouter);
app.use(errorHandler);

const ask = (who: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object, proof = true) => {
  const call = request(app)[method](`/admin${path}`).set('Authorization', `Bearer ${makeToken({ _id: who, username: who, tokenVersion: 0 }, `${who}-sid`)}`);
  return (proof ? call.set(stepUpHeader(who, 'destructive-admin', { method: 'password' })) : call).send(body);
};
const give = (by: string, to: string, role: string, body: object = {}) => ask(by, 'put', `/users/${to}/roles/${role}`, body);

describe('real PostgreSQL: platform roles', () => {
  const clear = async () => {
    await q('DELETE FROM platform_roles');
    await q('DELETE FROM refresh_tokens WHERE "userId" = ANY($1)', [PEOPLE]);
    await q('DELETE FROM users WHERE _id = ANY($1)', [PEOPLE]);
  };
  let managers = '';
  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await clear();
    for (const id of PEOPLE) {
      await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt", "isAdmin", email) VALUES ($1, $1, $1, 'x', 1, $2, $3)`,
        [id, id === OWNER || id === OWNER2, `${id}@example.test`]);
      await makeRefreshToken({ _id: id, username: id, tokenVersion: 0 }, { sid: `${id}-sid`, client: 'desktop/linux' });
    }
    const made = await ask(OWNER, 'post', '/roles', { name: 'Managers', capabilities: ['roles.manage', 'roles.read', 'users.read', 'network.read'] });
    expect(made.status).toBe(201);
    managers = made.body.id;
    expect((await give(OWNER, MANAGER, managers)).status).toBe(200);
  });
  afterAll(clear);

  it('a role opens what it is for, at once, and nothing else; taken away it is gone at once', async () => {
    expect((await ask(PERSON, 'get', '/me')).body).toEqual({ owner: false, roles: [], capabilities: [] });
    expect((await ask(PERSON, 'get', '/logs')).status).toBe(403);
    expect((await give(OWNER, PERSON, 'auditor')).status).toBe(200);
    expect((await ask(PERSON, 'get', '/logs')).status).toBe(200);
    expect((await ask(PERSON, 'post', '/broadcast', { message: 'x' })).status).toBe(403);
    expect((await ask(PERSON, 'delete', `/users/${STAFF}`)).status).toBe(403);
    expect((await ask(OWNER, 'delete', `/users/${PERSON}/roles/auditor`)).status).toBe(200);
    expect((await ask(PERSON, 'get', '/logs')).status).toBe(403);
  });

  it('every change needs a fresh proof of identity, an owner too', async () => {
    for (const [method, path, body] of [
      ['post', '/roles', { name: 'x', capabilities: ['users.read'] }], ['put', `/users/${PERSON}/roles/auditor`, {}],
      ['delete', `/users/${MANAGER}/roles/${managers}`, undefined], ['patch', `/users/${PERSON}`, { isAdmin: true }],
    ] as const) {
      const res = await ask(OWNER, method, path, body, false);
      expect([path, res.status, res.body.error]).toEqual([path, 403, 'STEP_UP_REQUIRED']);
    }
    expect(await q('SELECT "isAdmin" FROM users WHERE _id = $1', [PERSON])).toEqual([{ isAdmin: false }]);
  });

  it('who may hand out roles cannot rise with it', async () => {
    const refused = async (call: PromiseLike<{ status: number; body: { error?: string } }>) => { const res = await call; return [res.status, res.body.error]; };
    expect(await refused(give(MANAGER, MANAGER, 'security'))).toEqual([403, 'yourself']);
    expect(await refused(give(MANAGER, PERSON, 'security'))).toEqual([403, 'more_than_you_have']);
    expect(await refused(ask(MANAGER, 'patch', `/users/${PERSON}`, { isAdmin: true }))).toEqual([403, 'only_an_owner']);
    expect(await refused(ask(MANAGER, 'patch', `/users/${OWNER}`, { isAdmin: false }))).toEqual([403, 'only_an_owner']);
    expect(await refused(ask(MANAGER, 'put', `/roles/${managers}`, { name: 'Managers', capabilities: ['roles.manage', 'users.delete'] }))).toEqual([403, 'yourself']);
    expect(await refused(ask(MANAGER, 'post', '/roles', { name: 'Trick', capabilities: ['users.delete'] }))).toEqual([403, 'more_than_you_have']);
    await give(OWNER, STAFF, 'security');
    expect(await refused(ask(MANAGER, 'delete', `/users/${STAFF}/roles/security`))).toEqual([403, 'more_than_you_have']);
    expect((await ask(MANAGER, 'get', '/me')).body.capabilities.sort()).toEqual(['network.read', 'roles.manage', 'roles.read', 'users.read']);
  });

  it('two owners ending each other at once leave one', async () => {
    await q('UPDATE users SET "isAdmin" = FALSE WHERE "isAdmin" = TRUE AND NOT (_id = ANY($1))', [[OWNER, OWNER2]]);
    const both = await Promise.all([
      ask(OWNER, 'patch', `/users/${OWNER2}`, { isAdmin: false }), ask(OWNER2, 'patch', `/users/${OWNER}`, { isAdmin: false }),
    ]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 403]);
    expect(await q('SELECT COUNT(*)::int AS n FROM users WHERE "isAdmin" = TRUE')).toEqual([{ n: 1 }]);
  });

  it('a role with an end is over then', async () => {
    expect((await give(OWNER, PERSON, 'auditor', { expiresAt: Date.now() - 1 })).status).toBe(400);
    expect((await give(OWNER, PERSON, 'auditor', { expiresAt: Date.now() + 60_000 })).status).toBe(200);
    expect((await PlatformRoles.authority(PERSON))?.roles).toEqual(['auditor']);
    await q('UPDATE platform_role_grants SET "expiresAt" = $2 WHERE "userId" = $1', [PERSON, Date.now() - 1]);
    expect((await ask(PERSON, 'get', '/logs')).status).toBe(403);
  });

  it('e-mail addresses are for those whose role is for that', async () => {
    const row = async (who: string) => (await ask(who, 'get', `/users?q=${PERSON}`)).body.users[0].email;
    expect(await row(MANAGER)).toBeNull();
    expect((await ask(MANAGER, 'get', `/users?q=${encodeURIComponent(`${PERSON}@example`)}`)).body.users).toEqual([]);
    expect(await row(OWNER)).toBe(`${PERSON}@example.test`);
  });

  it('who may delete accounts cannot delete an owner, or somebody who may do more', async () => {
    await give(OWNER, STAFF, 'trust_safety');
    for (const id of [OWNER, MANAGER]) {
      const res = await ask(STAFF, 'delete', `/users/${id}`);
      expect([res.status, res.body.error]).toEqual([403, 'target_has_more']);
    }
    expect((await ask(STAFF, 'delete', `/users/${PERSON}`)).status).toBe(200);
  });

  it('a role in use stays; every change is in the administration log', async () => {
    expect((await ask(OWNER, 'delete', `/roles/${managers}`)).body.error).toBe('role_in_use');
    await ask(OWNER, 'delete', `/users/${MANAGER}/roles/${managers}`);
    expect((await ask(OWNER, 'delete', `/roles/${managers}`)).status).toBe(200);
    const log = await q('SELECT action FROM admin_logs WHERE "adminId" = $1 AND (target = $2 OR target = $3) ORDER BY seq DESC LIMIT 4', [OWNER, managers, MANAGER]);
    expect(log.map((row) => row.action)).toEqual(['role_remove', 'role_revoke', 'role_grant', 'role_create']);
  });
});
