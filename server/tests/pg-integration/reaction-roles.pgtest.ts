// Roles by reaction on real PostgreSQL, through the HTTP routes: many clicks at once, one choice of several, rights that
// change after the rule was made, and the record of all of it.
const mockIo = { emitted: [] as Array<{ room: string; event: string; data: Record<string, unknown> }>,
  to(room: string) { return { emit: (event: string, data: Record<string, unknown>) => { mockIo.emitted.push({ room, event, data }); } }; } };
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'] }; next(); },
  _invalidateTokenCache: () => undefined,
}));
jest.mock('../../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const messages = require('../../routes/messages').default;
const rules = require('../../routes/reactionRoles').default;
const { adminReactionRolesRouter } = require('../../routes/admin/reaction-roles');
const { DEFAULT_PERMISSIONS } = require('../../lib/permissions');
const { _socketRateStore } = require('../../socket/socketRateLimit');
const { invalidatePerms } = require('../../lib/permCache');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-rr-';
const [OWNER, MOD, USER, STAFF, SERVER, OTHER, CHANNEL, MESSAGE] = ['owner', 'mod', 'user', 'staff', 'srv', 'srv2', 'ch', 'msg'].map((name) => P + name) as [string, string, string, string, string, string, string, string];

RUN('reaction roles — real PostgreSQL', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, any>>;
  const app = express();
  app.set('io', mockIo);
  app.use(express.json());
  app.use('/api/messages', messages);
  app.use('/api/servers/:sid/reaction-roles', rules);
  app.use('/api/admin', adminReactionRolesRouter);

  const react = (emoji: string, who = USER) => request(app).post(`/api/messages/${MESSAGE}/react`).set('x-as', who).send({ emoji });
  const rule = (emoji: string, role: string, extra: object = {}, who = OWNER) => request(app).post(`/api/servers/${SERVER}/reaction-roles`)
    .set('x-as', who).send({ channelId: CHANNEL, messageId: MESSAGE, emoji, roleId: P + role, ...extra });
  const rolesOf = async (who = USER): Promise<string[]> =>
    ((await q('SELECT roles FROM members WHERE "userId" = $1 AND "serverId" = $2', [who, SERVER]))[0]!.roles as string[]).map((id) => id.slice(P.length)).sort();
  const reactions = async () => (await q('SELECT reactions FROM messages WHERE _id = $1', [MESSAGE]))[0]!.reactions as Record<string, string[]>;
  const audit = (action: string) => q('SELECT * FROM audit_logs WHERE "serverId" = $1 AND action = $2 ORDER BY "createdAt"', [SERVER, action]);

  const clean = async () => {
    await q('DELETE FROM audit_logs WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM unread_counts WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM reaction_roles WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM messages WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM roles WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM channels WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM platform_role_grants WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM platform_roles WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };

  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await clean();
    mockIo.emitted.length = 0;
    _socketRateStore.clear();
    for (const id of [OWNER, MOD, USER, STAFF]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    for (const id of [SERVER, OTHER]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [id, OWNER]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [CHANNEL, SERVER]);
    // MANAGE_ROLES (1 << 2) for the moderator's own role, at the top.
    for (const [name, position, permissions] of [
      ['red', 1, DEFAULT_PERMISSIONS], ['blue', 2, DEFAULT_PERMISSIONS], ['green', 3, DEFAULT_PERMISSIONS], ['party', 4, DEFAULT_PERMISSIONS],
      ['bare', 5, 0], ['mods', 9, DEFAULT_PERMISSIONS | 4]] as const) {
      await q('INSERT INTO roles (_id, "serverId", name, permissions, position, "createdAt") VALUES ($1, $2, $3, $4, $5, 1)', [P + name, SERVER, name, permissions, position]);
    }
    for (const [who, roles] of [[OWNER, []], [MOD, [`${P}mods`]], [USER, []]] as const) {
      await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 1)', [who, SERVER, JSON.stringify(roles)]);
    }
    await q('INSERT INTO messages (_id, "channelId", "serverId", "userId", username, "displayName", content, reactions, "createdAt") VALUES ($1, $2, $3, $4, $4, $4, \'pick\', \'{}\', 1)', [MESSAGE, CHANNEL, SERVER, OWNER]);
    invalidatePerms(SERVER);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  it('HTTP gives and takes the role, everybody hears of the reaction, and both changes are recorded', async () => {
    expect((await rule('🎉', 'party')).status).toBe(201);
    expect((await react('🎉')).status).toBe(200);
    expect(await rolesOf()).toEqual(['party']);
    expect(mockIo.emitted.map(({ room, event }) => [room, event])).toEqual([[`user:${USER}`, 'role:granted'], [`channel:${CHANNEL}`, 'message:reaction']]);
    await react('🎉');
    expect(await rolesOf()).toEqual([]);
    const [given] = await audit('REACTION_ROLE_GIVEN');
    expect(given).toMatchObject({ actorId: USER, targetId: `${P}party`, channelId: CHANNEL });
    expect(JSON.parse(given!.detail)).toEqual({ messageId: MESSAGE, emoji: '🎉' });
    expect(await audit('REACTION_ROLE_TAKEN')).toHaveLength(1);
  });

  it('of exclusive roles exactly one stays, with exactly its reaction, however many clicks come at once', async () => {
    const choices = [['❤️', 'red'], ['💙', 'blue'], ['💚', 'green']] as const;
    for (const [emoji, role] of choices) expect((await rule(emoji, role, { exclusive: true })).status).toBe(201);
    await rule('🎉', 'party');
    await Promise.all([OWNER, MOD].map((who) => react('💙', who)));
    await react('🎉');
    for (let round = 0; round < 8; round += 1) {
      await Promise.all(choices.map(([emoji]) => react(emoji)));
      const now = await reactions();
      const mine = choices.filter(([emoji]) => now[emoji]?.includes(USER)).map(([, role]) => role);
      const has = (await rolesOf()).filter((role) => role !== 'party');
      expect(has).toEqual([...mine].sort());
      expect(mine.length).toBeLessThanOrEqual(1);
    }
    expect(await rolesOf()).toContain('party');
    expect((await reactions())['💙']).toEqual(expect.arrayContaining([OWNER, MOD])); // nobody else's reaction was touched
  });

  it('clicks of one person do not lose a role that a moderator gives meanwhile', async () => {
    await rule('🎉', 'party');
    const Members = require('../../db/repositories').Members;
    await Promise.all([react('🎉'), ...['red', 'blue', 'green'].map((role) => Members.addRole(USER, SERVER, P + role))]);
    expect(await rolesOf()).toEqual(['blue', 'green', 'party', 'red']);
  });

  it('a role that later gets a right over others is not given any more, and the rule says that it rests', async () => {
    await rule('🎉', 'party');
    await q('UPDATE roles SET permissions = $2 WHERE _id = $1', [`${P}party`, 1 << 5]);
    await react('🎉');
    expect(await rolesOf()).toEqual([]);
    const list = await request(app).get(`/api/servers/${SERVER}/reaction-roles`).set('x-as', OWNER);
    expect(list.body).toMatchObject([{ emoji: '🎉', works: false }]);
    expect((await request(app).get(`/api/servers/${SERVER}/reaction-roles`).set('x-as', USER)).body[0]).not.toHaveProperty('works');
    expect((await rule('🥳', 'party')).body.error).toBe('role_has_rights_over_others');
  });

  it('the rule of a moderator rests once they may no longer manage roles', async () => {
    expect((await rule('🎉', 'party', {}, MOD)).status).toBe(201);
    expect((await rule('👑', 'mods', {}, MOD)).status).toBe(403);
    // Still above the role, but without MANAGE_ROLES.
    await q('UPDATE roles SET permissions = $2 WHERE _id = $1', [`${P}mods`, DEFAULT_PERMISSIONS]);
    invalidatePerms(SERVER);
    await react('🎉');
    expect(await rolesOf()).toEqual([]);
  });

  it('a role without rights is not given to somebody it would shut out, but to everybody else', async () => {
    await rule('🏷️', 'bare');
    await react('🏷️');
    expect(await rolesOf()).toEqual([]);
    await react('🏷️', MOD);
    expect(await rolesOf(MOD)).toEqual(['bare', 'mods']);
    expect((await request(app).get(`/api/servers/${SERVER}/reaction-roles`).set('x-as', OWNER)).body[0]).toMatchObject({ works: true, needsAnotherRole: true });
  });

  it('nobody outside the membership gets a role: strangers and banned members', async () => {
    await rule('🎉', 'party');
    expect((await react('🎉', STAFF)).status).toBeGreaterThanOrEqual(400);
    await q('UPDATE members SET banned = TRUE WHERE "userId" = $1 AND "serverId" = $2', [USER, SERVER]);
    await react('🎉');
    expect(await rolesOf()).toEqual([]);
  });

  it('switching without end is refused, reaction and role alike', async () => {
    await rule('🎉', 'party');
    const answers: number[] = [];
    for (let i = 0; i < 24; i += 1) answers.push((await react('🎉', MOD)).status);
    expect(answers.filter((status) => status === 429)).toHaveLength(4);
    expect((await rolesOf(MOD)).includes('party')).toBe(((await reactions())['🎉'] ?? []).includes(MOD));
    expect((await react('👍', MOD)).status).toBe(200); // an ordinary reaction is not affected
  });

  it('deleting the role or the message takes the rules along', async () => {
    await rule('🎉', 'party');
    await rule('💙', 'blue');
    await q('INSERT INTO unread_counts ("userId", "channelId", count, "createdAt", "updatedAt") VALUES ($1, $2, 3, 1, 1)', [USER, CHANNEL]);
    const { Roles } = require('../../db/repositories');
    await Roles.delete(`${P}party`, SERVER);
    expect(await q('SELECT "roleId" FROM reaction_roles WHERE "serverId" = $1', [SERVER])).toEqual([{ roleId: `${P}blue` }]);
    const { deleteMessageWithCascade } = require('../../lib/deleteMessageCascade');
    expect(await deleteMessageWithCascade(MESSAGE, CHANNEL, { _id: MESSAGE, channelId: CHANNEL, serverId: SERVER }, OWNER)).toBe(true);
    expect(await q('SELECT 1 FROM reaction_roles WHERE "serverId" = $1', [SERVER])).toEqual([]);
    // Only the transaction does this; it was never reached on PostgreSQL before.
    expect(await q('SELECT count FROM unread_counts WHERE "channelId" = $1', [CHANNEL])).toEqual([{ count: 2 }]);
    expect((await q('SELECT content, "deletedBy" FROM messages WHERE _id = $1', [MESSAGE]))[0]).toEqual({ content: '[Mesaj silindi]', deletedBy: OWNER });
  });

  describe('the staff of the installation', () => {
    const post = (body: object) => request(app).post('/api/admin/reaction-roles').set('x-as', STAFF).send(body);
    const good = { serverId: SERVER, channelId: CHANNEL, messageId: MESSAGE, emoji: '🎉', roleId: `${P}party` };
    const allow = async (...capabilities: string[]) => {
      await q('DELETE FROM platform_role_grants WHERE "userId" = $1', [STAFF]);
      await q('DELETE FROM platform_roles WHERE _id = $1', [`${P}role`]);
      await q('INSERT INTO platform_roles (_id, name, capabilities, "createdAt", "updatedAt") VALUES ($1, $1, $2::jsonb, 1, 1)', [`${P}role`, JSON.stringify(capabilities)]);
      await q('INSERT INTO platform_role_grants ("userId", "roleId", "grantedAt") VALUES ($1, $2, 1)', [STAFF, `${P}role`]);
    };

    it('make and remove rules only with the right for it, inside one community, and its record shows it', async () => {
      expect((await post(good)).status).toBe(403);
      await allow('servers.read');
      expect((await post(good)).status).toBe(403);
      await allow('servers.read', 'reaction_roles.manage');
      expect((await post({ ...good, serverId: OTHER })).status).toBe(404);
      expect((await post({ ...good, roleId: `${P}mods` })).body.error).toBe('role_has_rights_over_others');
      const made = await post(good);
      expect(made.status).toBe(201);
      expect((await post(good)).status).toBe(409);
      await react('🎉');
      expect(await rolesOf()).toEqual(['party']);
      const page = await request(app).get(`/api/admin/reaction-roles?q=${SERVER}`).set('x-as', STAFF);
      expect(page.body).toMatchObject({ total: 1, rules: [{ serverName: SERVER, roleName: 'party', byPlatform: true, works: true }] });
      expect((await audit('REACTION_ROLE_RULE_CREATE')).map((row) => [row.actorId, JSON.parse(row.detail).byPlatform])).toEqual([[STAFF, true]]);
      expect((await request(app).delete(`/api/admin/reaction-roles/${made.body._id}`).set('x-as', STAFF)).status).toBe(204);
      expect((await q('SELECT action FROM admin_logs WHERE "adminId" = $1 ORDER BY seq', [STAFF])).slice(-2).map((row) => row.action))
        .toEqual(['reaction_role_create', 'reaction_role_delete']);
    });

    it('their rule rests when they lose the right', async () => {
      await allow('reaction_roles.manage');
      await post(good);
      await allow('servers.read');
      await react('🎉');
      expect(await rolesOf()).toEqual([]);
    });
  });
});
