// What a community asks for before a command of a bot may be used, on real PostgreSQL (migration 118).
const db = require('../../db/loader').default;
const { Bots } = require('../../db/repositories');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const [OWNER, S1, S2, BOT] = ['owner', 's1', 's2', 'bot'].map((n) => `pgt-bcr-${n}`) as [string, string, string, string];

RUN('bot_command_rules — real PostgreSQL', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Record<string, unknown>[];
  const clear = async () => {
    await q('DELETE FROM bots WHERE _id = $1', [BOT]);
    await q('DELETE FROM servers WHERE _id = ANY($1)', [[S1, S2]]);
    await q('DELETE FROM users WHERE _id = $1', [OWNER]);
  };
  beforeAll(async () => {
    await db._initSchema();
    await clear();
    await db.users.insert({ _id: OWNER, username: OWNER, displayName: 'O', password: 'x', createdAt: Date.now() });
    for (const id of [S1, S2]) await db.servers.insert({ _id: id, name: id, ownerId: OWNER, createdAt: Date.now() });
    await db.bots.insert({ _id: BOT, username: 'b', serverId: S1, ownerId: OWNER, tokenHash: 'pgt-bcr', active: true, slashCommands: [{ name: 'ban' }], createdAt: Date.now() });
    await Bots.addToServer(BOT, S2, OWNER);
  });
  afterAll(async () => { await clear(); await db._pool.end(); });

  test('one rule for a command, whoever writes at the same time, and only for its community', async () => {
    await Promise.all(['BAN_MEMBERS', 'KICK_MEMBERS', 'MANAGE_ROLES', 'BAN_MEMBERS'].map((permission) => Bots.setCommandRule(S1, BOT, 'slash', 'ban', permission)));
    await Bots.setCommandRule(S1, BOT, 'slash', 'ban', 'BAN_MEMBERS');
    expect(await Bots.commandRules(S1)).toEqual([{ botId: BOT, kind: 'slash', name: 'ban', permission: 'BAN_MEMBERS' }]);
    const [here] = await Bots.findInstalledForServer(S1);
    const [there] = await Bots.findInstalledForServer(S2);
    expect(here.commandRules).toHaveLength(1);
    expect(there).toMatchObject({ _id: BOT, commandRules: [] });
    await expect(q(`INSERT INTO bot_command_rules VALUES ('x', $1, $2, 'button', 'ban', 'BAN_MEMBERS', 1)`, [S1, BOT])).rejects.toMatchObject({ code: '23514' });
  });

  test('a rule goes when it is taken away, with its bot, and with its community', async () => {
    await Bots.setCommandRule(S1, BOT, 'slash', 'ban', null);
    expect(await Bots.commandRules(S1)).toEqual([]);
    await Bots.setCommandRule(S1, BOT, 'slash', 'ban', 'BAN_MEMBERS');
    await Bots.setCommandRule(S2, BOT, 'context', 'Report', 'KICK_MEMBERS');
    await q('DELETE FROM servers WHERE _id = $1', [S2]);
    expect(await q('SELECT 1 FROM bot_command_rules WHERE "serverId" = $1', [S2])).toEqual([]);
    await q('DELETE FROM bots WHERE _id = $1', [BOT]);
    expect(await q('SELECT 1 FROM bot_command_rules WHERE "botId" = $1', [BOT])).toEqual([]);
  });
});

export {}; // A module: its names are its own.
