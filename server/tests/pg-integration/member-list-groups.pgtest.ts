// Members of a role shown apart in the member list (migration 144, D11-07-07), over the real routes and table: only
// MANAGE_ROLES sets it, it is presentation and never a right, each member stands under their highest such role, and a
// role kept off profiles sets nobody apart.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));
jest.mock('../../lib/stepUp', () => ({ ...jest.requireActual('../../lib/stepUp'), enforceStepUp: async () => true, requireStepUp: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { setupRoutes } = require('../../app/setupRoutes');
const { resolvePermissions } = require('../../lib/permissions');
const { invalidatePerms } = require('../../lib/permCache');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-mlg-';
const S = `${P}s`;
const [OWNER, MOD, ANA, BEN] = ['owner', 'mod', 'ana', 'ben'].map((x) => P + x);
const [STAFF, HELPERS, SECRET] = [`${P}r-staff`, `${P}r-helpers`, `${P}r-secret`];

RUN('role groups in the member list', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM audit_logs WHERE "serverId" = $1', [S]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM roles WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const list = async (who = BEN, paged = false) =>
    (await request(app).get(`/api/servers/${S}/members${paged ? '?limit=100' : ''}`).set('x-as', who).expect(200)).body;
  const groupOf = (body: unknown, id: string) => {
    const rows = (Array.isArray(body) ? body : (body as { members: unknown[] }).members) as Array<{ _id: string; listGroup?: { id: string } }>;
    return rows.find((m) => m._id === id)?.listGroup?.id;
  };
  const patch = (who: string, role: string, body: object) => request(app).patch(`/api/servers/${S}/roles/${role}`).set('x-as', who).send(body);

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: () => ({ emit: () => undefined }), in: () => ({ fetchSockets: async () => [], socketsLeave: () => undefined, disconnectSockets: () => undefined }), emit: () => undefined, sockets: { sockets: new Map() } });
    setupRoutes(app);
    for (const id of [OWNER, MOD, ANA, BEN]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    // MANAGE_ROLES is 1 << 3 here; a moderator holds it on a role below staff.
    const MANAGE_ROLES = require('../../lib/permissions').PERMS.MANAGE_ROLES;
    await q('INSERT INTO roles (_id, "serverId", name, color, permissions, position, "createdAt") VALUES ($1, $2, \'Staff\', \'#ff0000\', 16, 30, 1)', [STAFF, S]);
    await q('INSERT INTO roles (_id, "serverId", name, color, permissions, position, "createdAt") VALUES ($1, $2, \'Helpers\', \'#00ff00\', 16, 20, 1)', [HELPERS, S]);
    await q('INSERT INTO roles (_id, "serverId", name, color, permissions, position, "createdAt") VALUES ($1, $2, \'Secret\', \'#0000ff\', 16, 25, 1)', [SECRET, S]);
    await q('INSERT INTO roles (_id, "serverId", name, color, permissions, position, "createdAt") VALUES ($1, $2, \'Mods\', \'#999999\', $3, 40, 1)', [`${P}r-mods`, S, MANAGE_ROLES | 16]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [OWNER, S]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 2)', [MOD, S, JSON.stringify([`${P}r-mods`])]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 3)', [ANA, S, JSON.stringify([HELPERS, STAFF, SECRET])]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 4)', [BEN, S, JSON.stringify([HELPERS])]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('nobody stands apart until a role is set apart; the column is FALSE by default', async () => {
    expect((await q('SELECT hoist FROM roles WHERE _id = $1', [STAFF]))[0]!.hoist).toBe(false);
    const body = await list();
    for (const id of [OWNER, MOD, ANA, BEN]) expect(groupOf(body, id)).toBeUndefined();
  });

  test('only who manages roles sets one apart; a plain member cannot, and the value must be a yes or no', async () => {
    await patch(BEN, HELPERS, { hoist: true }).expect(403);
    await patch(OWNER, HELPERS, { hoist: 'yes' }).expect(400);
    expect((await patch(MOD, HELPERS, { hoist: true }).expect(200)).body.hoist).toBe(true);
    expect((await patch(OWNER, STAFF, { hoist: true }).expect(200)).body.hoist).toBe(true);
    const entries = await q('SELECT action FROM audit_logs WHERE "serverId" = $1 AND target = $2', [S, HELPERS]);
    expect(entries.map((e) => e.action)).toContain('ROLE_MEMBER_LIST_GROUP_UPDATE');
  });

  test('each member stands under their highest role set apart, in both forms of the list', async () => {
    for (const paged of [false, true]) {
      const body = await list(BEN, paged);
      expect(groupOf(body, ANA)).toBe(STAFF);
      expect(groupOf(body, BEN)).toBe(HELPERS);
      expect(groupOf(body, OWNER)).toBeUndefined();
      const rows = (Array.isArray(body) ? body : body.members) as Array<{ _id: string; listGroup?: Record<string, unknown> }>;
      expect(rows.find((m) => m._id === ANA)!.listGroup).toEqual({ id: STAFF, name: 'Staff', color: '#ff0000', position: 30 });
    }
  });

  test('a role kept off profiles sets nobody apart, even if set apart', async () => {
    await patch(OWNER, SECRET, { hoist: true, displayOnProfile: false }).expect(200);
    await patch(OWNER, STAFF, { hoist: false }).expect(200);
    const body = await list();
    // Ana holds Secret (25) above Helpers (20), but Secret is kept off profiles.
    expect(groupOf(body, ANA)).toBe(HELPERS);
    expect(JSON.stringify(body)).not.toContain('Secret');
  });

  test('setting a role apart changes nobody\'s rights', async () => {
    invalidatePerms(S);
    const before = await resolvePermissions(BEN, S);
    await patch(OWNER, HELPERS, { hoist: false }).expect(200);
    invalidatePerms(S);
    expect(await resolvePermissions(BEN, S)).toBe(before);
    await patch(OWNER, HELPERS, { hoist: true }).expect(200);
    invalidatePerms(S);
    expect(await resolvePermissions(BEN, S)).toBe(before);
  });
});
