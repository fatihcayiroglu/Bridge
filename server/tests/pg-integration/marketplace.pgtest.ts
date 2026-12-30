// The marketplace on real PostgreSQL, through the HTTP routes: from the key of a publisher to a plugin that runs in one community,
// and everything that must not get through.
const mockIo = { to: () => ({ emit: () => undefined }), in: () => ({ socketsJoin: () => undefined, fetchSockets: async () => [] }) };
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); },
  _invalidateTokenCache: () => undefined,
}));
jest.mock('../../middleware/rateLimit', () => ({ limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }) }));
jest.mock('../../lib/stepUp', () => ({ ...jest.requireActual('../../lib/stepUp'), requireStepUp: () => (req: { headers: Record<string, string> }, res: { status(n: number): { json(o: object): void } }, next: () => void) => (req.headers['x-stale'] ? res.status(403).json({ error: 'STEP_UP_REQUIRED' }) : next()) }));
const mockFetch = jest.fn();
jest.mock('../../lib/fetch', () => ({ ...jest.requireActual('../../lib/fetch'), fetchT: (...args: unknown[]) => mockFetch(...args) }));

import express from 'express';
import request from 'supertest';
import { askingModule, game, keyPair, plugin, template, theme } from '../helpers/marketplacePackages';

const db = require('../../db/loader').default;
const market = require('../../routes/marketplace').default;
const { adminMarketplaceRouter } = require('../../routes/admin/marketplace');
const { startInstalledPlugins, stopInstalledPlugins, syncInstalledPlugins, installedPluginState, installedPluginsIdle } = require('../../plugins/installedPlugins');
const { invalidatePerms } = require('../../lib/permCache');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-mkt-';
const [ADA, BEN, OWNER, USER, STAFF, S1, S2] = ['ada', 'ben', 'owner', 'user', 'staff', 's1', 's2'].map((n) => P + n) as [string, string, string, string, string, string, string];
const ID = (name: string): string => `pgt-ada.${name}`;
jest.setTimeout(60_000);

RUN('marketplace — real PostgreSQL', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, any>>;
  const app = express();
  app.set('io', mockIo);
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/marketplace', market);
  app.use('/api/admin', adminMarketplaceRouter);
  const call = (method: 'get' | 'post' | 'put' | 'delete' | 'patch', path: string, who: string, body?: object) => {
    const asked = request(app)[method](`/api/${path}`).set('x-as', who);
    return body ? asked.send(body) : asked;
  };
  const ada = keyPair();
  const ben = keyPair();

  const handlers = new Map<string, Set<(p: unknown) => unknown>>();
  const acted: Array<{ event: string; payload: any }> = [];
  const hooks = {
    on: (e: string, h: (p: unknown) => unknown) => { if (!handlers.has(e)) handlers.set(e, new Set()); handlers.get(e)!.add(h); },
    off: (e: string, h: (p: unknown) => unknown) => { handlers.get(e)?.delete(h); },
    emit: async (event: string, payload: unknown) => { acted.push({ event, payload }); },
  };
  const said = async (serverId: string) => {
    for (const h of handlers.get('message:created') ?? []) void h({ messageId: 'm', channelId: 'c', serverId, userId: USER, content: 'hi', displayName: 'U' });
    await installedPluginsIdle();
  };

  const register = (who: string, handle: string, key = keyPair()) => call('put', 'marketplace/publisher', who, { handle, name: handle, publicKey: key.publicKey, proof: key.proof(who, handle) });
  const publish = (doc: unknown, who = ADA, key = ada) => call('post', 'marketplace/packages', who, key.signed(doc));
  const waiting = async () => (await call('get', 'admin/marketplace/waiting?limit=200', STAFF)).body.versions as Array<Record<string, any>>;
  const review = async (id: string, decision: 'approve' | 'reject', who = STAFF, extra = {}) => {
    const one = (await waiting()).find((v) => v.packageId === id)!;
    return call('post', `admin/marketplace/versions/${one._id}/review`, who, { decision, digest: one.digest, ...extra });
  };
  const out = async (doc: { id: string }) => { expect((await publish(doc)).body).toMatchObject({ state: 'pending' }); expect((await review(doc.id, 'approve')).status).toBe(200); };
  const install = (packageId: string, who = USER, extra: object = {}) => call('post', 'marketplace/installs', who, { packageId, acceptedPermissions: [], ...extra });
  const RIGHTS = ['messages:read', 'messages:send'];
  const intoServer = (serverId: string, extra: object = {}, who = OWNER) => install(ID('bot'), who, { serverId, acceptedPermissions: RIGHTS, ...extra });

  const clean = async () => {
    await q(`DELETE FROM marketplace_packages WHERE "publisherId" IN (SELECT _id FROM marketplace_publishers WHERE handle LIKE 'pgt-%')`);
    await q(`DELETE FROM marketplace_publishers WHERE handle LIKE 'pgt-%'`);
    await q('DELETE FROM bot_marketplace WHERE id LIKE $1', [`${P}%`]);
    const made = (await q('SELECT _id FROM servers WHERE "ownerId" LIKE $1', [`${P}%`])).map((s) => s._id);
    for (const table of ['audit_logs', 'messages', 'members', 'channels', 'channel_categories']) await q(`DELETE FROM ${table} WHERE "serverId" = ANY($1)`, [made]);
    await q('DELETE FROM servers WHERE _id = ANY($1)', [made]);
    await q('DELETE FROM platform_role_grants WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM platform_roles WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };

  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await clean();
    acted.length = 0;
    mockFetch.mockReset();
    delete process.env.BRIDGE_WASM_PLUGINS;
    delete process.env.BRIDGE_GAME_SDK;
    for (const id of [ADA, BEN, OWNER, USER, STAFF]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    for (const id of [S1, S2]) {
      await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [id, OWNER]);
      for (const who of [OWNER, USER]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, id]);
      invalidatePerms(id);
    }
    await q(`INSERT INTO platform_roles (_id, name, capabilities, "createdAt", "updatedAt") VALUES ($1, $1, '["marketplace.moderate"]'::jsonb, 1, 1)`, [`${P}role`]);
    for (const who of [STAFF, BEN]) await q('INSERT INTO platform_role_grants ("userId", "roleId", "grantedAt") VALUES ($1, $2, 1)', [who, `${P}role`]);
    expect((await register(ADA, 'pgt-ada', ada)).status).toBe(201);
  });
  afterEach(() => stopInstalledPlugins());
  afterAll(async () => { await clean(); await db._pool.end(); });

  it('registers a publisher only with a proof that they have the key, and never twice under one handle', async () => {
    expect((await register(BEN, 'pgt-ada')).body.error).toBe('handle_taken');
    expect((await call('put', 'marketplace/publisher', BEN, { handle: 'pgt-ben', name: 'B', publicKey: ada.publicKey, proof: ada.proof(ADA, 'pgt-ben') })).body.error).toBe('proof_invalid');
    expect((await call('put', 'marketplace/publisher', BEN, {}).set('x-stale', '1')).status).toBe(403);
    expect((await register(BEN, 'pgt-ben', ben)).body).toMatchObject({ handle: 'pgt-ben', verified: false });
  });

  it('takes a package only as it was signed, by its publisher, under their name, and newer than before', async () => {
    const good = ada.signed(theme(ID('night')));
    expect((await call('post', 'marketplace/packages', USER, good)).body.error).toBe('not_a_publisher');
    expect((await call('post', 'marketplace/packages', ADA, { ...good, package: `${good.package} ` })).body.error).toBe('signature_invalid');
    expect((await publish(theme(ID('night')), ADA, ben)).body.error).toBe('signature_invalid');
    expect((await publish(theme('somebody.night'))).body.error).toBe('id_of_somebody_else');
    expect((await publish({ ...theme(ID('night')), extra: 1 })).body.problems).toEqual(['extra: unknown']);
    expect((await publish(theme(ID('night'), '1.0.0'))).status).toBe(201);
    expect((await publish(theme(ID('night'), '1.0.0'))).body.error).toBe('version_not_newer');
    expect((await publish(theme(ID('night'), '1.0.0-beta'))).body.error).toBe('version_not_newer');
    expect((await publish(game(ID('night'), '2.0.0'))).body.error).toBe('kind_changed');
    // Two at once: one of them.
    const both = await Promise.all([publish(theme(ID('night'), '1.1.0')), publish(theme(ID('night'), '1.1.0'))]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('shows and installs nothing before somebody else let it through', async () => {
    await publish(theme(ID('night')));
    expect((await call('get', `marketplace/packages?publisher=pgt-ada`, USER)).body.total).toBe(0);
    expect((await call('get', `marketplace/packages/${ID('night')}/versions/1.0.0/download`, USER)).status).toBe(404);
    expect((await call('get', `marketplace/packages/${ID('night')}/versions/1.0.0/download`, STAFF)).body.state).toBe('pending');
    expect((await install(ID('night'), USER, { version: '1.0.0' })).status).toBe(409);
    expect((await call('get', 'admin/marketplace/waiting', USER)).status).toBe(403);

    const [one] = await waiting();
    expect((await call('post', `admin/marketplace/versions/${one!._id}/review`, STAFF, { decision: 'approve', digest: 'other' })).body.error).toBe('something_else');
    expect((await review(ID('night'), 'reject')).body.error).toBe('reason_required');
    expect((await review(ID('night'), 'approve')).status).toBe(200);
    expect((await call('post', `admin/marketplace/versions/${one!._id}/review`, STAFF, { decision: 'approve', digest: one!.digest })).body.error).toBe('not_waiting');

    // Staff who publish do not let their own through.
    await register(BEN, 'pgt-ben', ben);
    await publish(theme('pgt-ben.day'), BEN, ben);
    expect((await review('pgt-ben.day', 'approve', BEN)).body.error).toBe('own_package');
    await call('post', 'marketplace/packages/pgt-ben.day/withdraw', ADA).expect(404);
  });

  it('finds, filters and hands out exactly the signed bytes', async () => {
    await out(theme(ID('night'), '1.0.0', { name: 'Quiet Night', tags: ['calm'] }));
    await out(template(ID('club'), '1.0.0', { name: 'Club' }));
    const list = async (query: string) => (await call('get', `marketplace/packages?publisher=pgt-ada&${query}`, USER)).body.packages.map((p: { id: string }) => p.id);
    expect((await list('sort=name'))).toEqual([ID('club'), ID('night')]);
    expect(await list('kind=theme')).toEqual([ID('night')]);
    expect(await list('category=gaming')).toEqual([ID('club')]);
    expect(await list('tag=calm')).toEqual([ID('night')]);
    expect(await list('q=qUIET')).toEqual([ID('night')]);
    expect(await list('q=%25')).toEqual([]);
    expect((await call('get', 'marketplace/packages?kind=car', USER)).status).toBe(400);
    const got = (await call('get', `marketplace/packages/${ID('night')}/download`, USER)).body;
    expect({ package: got.package, signature: got.signature }).toEqual(ada.signed(theme(ID('night'), '1.0.0', { name: 'Quiet Night', tags: ['calm'] })));
  });

  it('installs, updates, refuses to go back, and takes away', async () => {
    await out(theme(ID('night')));
    const first = await install(ID('night'));
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ version: '1.0.0', blocked: null, update: null });
    await out(theme(ID('night'), '1.1.0'));
    const mine = async () => (await call('get', 'marketplace/installs', USER)).body.installs;
    expect(await mine()).toMatchObject([{ version: '1.0.0', update: '1.1.0' }]);
    expect((await install(ID('night'))).body.version).toBe('1.1.0');
    expect((await install(ID('night'), USER, { version: '1.0.0' })).body.error).toBe('older_version');
    // Taken back by the publisher: nobody new gets it, whoever has it keeps it.
    await call('post', `marketplace/packages/${ID('night')}/withdraw`, ADA).expect(200);
    expect((await install(ID('night'), OWNER)).body.error).toBe('not_available');
    expect((await mine())[0].blocked).toBeNull();
    await call('delete', `marketplace/installs/${first.body.id}`, OWNER).expect(404);
    await call('delete', `marketplace/installs/${first.body.id}`, USER).expect(200);
    expect(await mine()).toEqual([]);
  });

  it('says why a package does not fit', async () => {
    await out(theme(ID('new'), '1.0.0', { requires: { bridge: '999.0.0' } }));
    await out(theme(ID('old'), '1.0.0', { requires: { before: '0.0.1' } }));
    await out(plugin(ID('bot')));
    expect((await install(ID('new'))).body).toEqual({ error: 'incompatible', reasons: ['needs_newer_bridge'] });
    expect((await install(ID('old'))).body.reasons).toEqual(['needs_older_bridge']);
    expect((await intoServer(S1)).body.reasons).toEqual(['plugins_off']);
  });

  it('a new key has to be accepted, and is not verified', async () => {
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ keys: [ada.publicKey] })));
    expect((await call('post', 'marketplace/publisher/verify', ADA, { domain: 'example.org' })).body).toMatchObject({ verified: true, domain: 'example.org' });
    expect(mockFetch.mock.calls[0][0]).toBe('https://example.org/.well-known/bridge-publisher.json');
    for (const domain of ['localhost', '127.0.0.1', 'a.b/c', 'EXAMPLE.org', 'x@example.org']) expect((await call('post', 'marketplace/publisher/verify', ADA, { domain })).status).toBe(400);
    await out(theme(ID('night')));
    await install(ID('night'));
    const next = keyPair();
    expect((await register(ADA, 'pgt-ada', next)).body).toMatchObject({ verified: false, domain: null });
    expect((await call('post', 'marketplace/publisher/verify', ADA, { domain: 'example.org' })).body.error).toBe('key_not_found_at_domain');
    mockFetch.mockImplementation(async () => new Response('x'.repeat(20_000)));
    expect((await call('post', 'marketplace/publisher/verify', ADA, { domain: 'example.org' })).status).toBe(409);
    expect((await publish(theme(ID('night'), '1.1.0'))).body.error).toBe('signature_invalid');
    expect((await publish(theme(ID('night'), '1.1.0'), ADA, next)).status).toBe(201);
    await review(ID('night'), 'approve');
    expect((await install(ID('night'))).body).toEqual({ error: 'publisher_key_changed', publicKey: next.publicKey });
    expect((await install(ID('night'), USER, { acceptedKey: next.publicKey })).status).toBe(200);
  });

  it('makes a community from a template', async () => {
    await out(template(ID('club')));
    const made = await call('post', `marketplace/packages/${ID('club')}/use`, USER, { name: 'Ours' });
    expect(made.status).toBe(201);
    // Under the category of the template: both clients group by its id.
    expect((await q('SELECT c.name, c.type, k.name AS under FROM channels c LEFT JOIN channel_categories k ON k._id = c."categoryId" WHERE c."serverId" = $1 ORDER BY c."order"', [made.body.server._id])).map((c) => [c.name, c.type, c.under])).toEqual([['hello', 'text', 'Start'], ['talk', 'voice', 'Start']]);
    expect((await call('get', `marketplace/packages/${ID('club')}`, USER)).body.installs).toBe(1);
    expect((await install(ID('club'))).status).toBe(400);
  });

  describe('plugins', () => {
    const asksFor = (serverId: string) => ({ content: { bridgeApi: 1, hooks: ['message:created'], wasm: askingModule(1, { serverId, channelId: 'c', content: 'hey', botName: 'Bridge' }) } });
    beforeEach(async () => { process.env.BRIDGE_WASM_PLUGINS = 'true'; await startInstalledPlugins(hooks); });

    it('runs in the community that installed it, does nothing in another, and stops when it is taken away', async () => {
      await out(plugin(ID('bot'), '1.0.0', asksFor(S1)));
      expect((await intoServer(S1, {}, USER)).status).toBe(403);
      expect((await intoServer(S1, { acceptedPermissions: ['messages:read'] })).body).toEqual({ error: 'consent_required', permissions: RIGHTS });
      const there = await intoServer(S1);
      expect(there.status).toBe(201);
      await said(S2);
      expect(acted).toEqual([]);
      await said(S1);
      expect(acted).toMatchObject([{ event: 'plugin:sendMessage', payload: { permissions: RIGHTS, payload: { serverId: S1, content: 'hey', botName: expect.stringMatching(/^🤖 (?!Bridge$)/) } } }]);
      await call('delete', `marketplace/installs/${there.body.id}`, OWNER).expect(200);
      await said(S1);
      expect(acted).toHaveLength(1);
      expect(await q('SELECT action FROM audit_logs WHERE "serverId" = $1 ORDER BY "createdAt"', [S1])).toEqual([{ action: 'PACKAGE_INSTALLED' }, { action: 'PACKAGE_REMOVED' }]);
    });

    it('may not act in a community it was not installed in, whatever its module asks for', async () => {
      await out(plugin(ID('bot'), '1.0.0', asksFor(S2)));
      await intoServer(S1);
      await said(S1);
      expect(installedPluginState()).toHaveLength(1);
      expect(acted).toEqual([]);
    });

    it('does only what was agreed to, and asks again when a new version wants more', async () => {
      await out(plugin(ID('bot'), '1.0.0', { ...asksFor(S1), permissions: ['messages:read'] }));
      expect((await intoServer(S1, { acceptedPermissions: ['messages:read'] })).status).toBe(201);
      await said(S1);
      expect(acted).toEqual([]);
      await out(plugin(ID('bot'), '1.1.0', asksFor(S1)));
      expect((await intoServer(S1, { acceptedPermissions: ['messages:read'] })).body.error).toBe('consent_required');
      expect((await intoServer(S1)).body.version).toBe('1.1.0');
      await said(S1);
      expect(acted).toHaveLength(1);
    });

    it.each([
      ['the version', () => call('post', `admin/marketplace/packages/${ID('bot')}/revoke`, STAFF, { version: '1.0.0', reason: 'steals' })],
      ['the package', () => call('post', `admin/marketplace/packages/${ID('bot')}/revoke`, STAFF, { reason: 'steals' })],
      ['the publisher', async () => call('put', `admin/marketplace/publishers/${(await q(`SELECT _id FROM marketplace_publishers WHERE handle = 'pgt-ada'`))[0]!._id}/suspended`, STAFF, { suspended: true, reason: 'steals' })],
    ])('stops at once when staff stops %s', async (_what, stop) => {
      await out(plugin(ID('bot'), '1.0.0', asksFor(S1)));
      await intoServer(S1);
      expect((await stop()).status).toBe(200);
      await said(S1);
      expect(acted).toEqual([]);
      expect(installedPluginState()).toEqual([]);
      expect((await call('get', `marketplace/installs?serverId=${S1}`, OWNER)).body.installs[0].blocked).toBe('steals');
      expect((await intoServer(S2)).status).toBeGreaterThanOrEqual(404);
      expect((await call('get', `marketplace/packages/${ID('bot')}/versions/1.0.0/download`, USER)).status).toBe(404);
    });

    it('does not run what was changed in the database', async () => {
      await out(plugin(ID('bot'), '1.0.0', asksFor(S1)));
      await intoServer(S1);
      await stopInstalledPlugins();
      const changed = JSON.stringify(plugin(ID('bot'), '1.0.0', asksFor(S2)));
      await q('UPDATE marketplace_versions SET package = $2 WHERE "packageId" = $1', [ID('bot'), changed]);
      await startInstalledPlugins(hooks);
      expect(installedPluginState()).toEqual([]);
    });

    it('is read again from the database, as another node does it', async () => {
      await out(plugin(ID('bot'), '1.0.0', asksFor(S1)));
      await intoServer(S1);
      await q(`UPDATE marketplace_packages SET state = 'revoked' WHERE _id = $1`, [ID('bot')]);
      await syncInstalledPlugins();
      expect(installedPluginState()).toEqual([]);
    });
  });

  it('what a game was allowed ends with the game', async () => {
    process.env.BRIDGE_GAME_SDK = 'true';
    await out(game(ID('maze')));
    const grant = (who: string) => q(`INSERT INTO game_sdk_grants (_id, "userId", "gameId", scopes, visibility, "tokenHash", "tokenVersion", "createdAt", "expiresAt") VALUES ($1, $1, $2, '{presence:write}', 'friends', $3, 0, 1, 1000)`, [who, ID('maze'), who.padEnd(64, '0').slice(0, 64)]);
    const left = async () => (await q('SELECT "userId" FROM game_sdk_grants WHERE "gameId" = $1 ORDER BY 1', [ID('maze')])).map((g) => g.userId);
    const mine = await install(ID('maze'), USER, { acceptedPermissions: ['presence:write'] });
    expect(mine.status).toBe(201);
    await grant(USER); await grant(OWNER);
    await call('delete', `marketplace/installs/${mine.body.id}`, USER).expect(200);
    expect(await left()).toEqual([OWNER]);
    await call('post', `admin/marketplace/packages/${ID('maze')}/revoke`, STAFF, { reason: 'x' }).expect(200);
    expect(await left()).toEqual([]);
  });

  it('reports go to staff, once for each person, and are answered', async () => {
    await out(theme(ID('night')));
    const report = (who: string) => call('post', `marketplace/packages/${ID('night')}/report`, who, { reason: 'copied', detail: 'mine' });
    expect([(await report(USER)).status, (await report(USER)).status, (await report(OWNER)).status]).toEqual([201, 200, 201]);
    const { reports } = (await call('get', 'admin/marketplace/reports', STAFF)).body;
    expect(reports).toHaveLength(2);
    await call('post', `admin/marketplace/reports/${reports[0]._id}/close`, STAFF, { reason: 'looked at' }).expect(200);
    await call('post', `admin/marketplace/reports/${reports[0]._id}/close`, STAFF, { reason: 'again' }).expect(404);
    expect((await call('get', 'admin/marketplace/packages?q=night', STAFF)).body.packages[0]).toMatchObject({ _id: ID('night'), reports: 1 });
    expect((await q(`SELECT action FROM admin_logs WHERE "adminId" = $1 ORDER BY "createdAt"`, [STAFF])).map((r) => r.action)).toEqual(expect.arrayContaining(['marketplace_approve', 'marketplace_report_close']));
  });

  it('publishers can delete their accounts, one after the other; what they made stays without them', async () => {
    await register(BEN, 'pgt-ben', ben);
    await out(theme(ID('night')));
    await install(ID('night'), ADA);
    const { eraseAccountData } = require('../../lib/accountDeletion');
    const { withTransaction } = require('../../db/postgres/transaction');
    for (const who of [ADA, BEN]) {
      await eraseAccountData(db._pool, (work: (client: unknown) => Promise<unknown>) => withTransaction(work), who);
      await q('DELETE FROM users WHERE _id = $1', [who]);
    }
    expect(await q(`SELECT 1 FROM marketplace_publishers WHERE handle LIKE 'pgt-%' AND "userId" LIKE $1`, [`${P}%`])).toEqual([]);
    expect(await q('SELECT 1 FROM marketplace_installs WHERE "userId" = $1', [ADA])).toEqual([]);
    expect((await install(ID('night'))).status).toBe(201);
  });

  it('staff looks after the bots in the catalogue', async () => {
    await q('INSERT INTO bot_marketplace (id, name, author, category, "createdAt", "updatedAt") VALUES ($1, $1, \'a\', \'fun\', 1, 1)', [`${P}bot`]);
    expect((await call('get', `admin/marketplace/bots?q=${P}`, STAFF)).body.bots).toHaveLength(1);
    await call('patch', `admin/marketplace/bots/${P}bot`, STAFF, { approved: true, featured: true }).expect(200);
    expect((await call('patch', `admin/marketplace/bots/${P}bot`, STAFF, { executableBotId: 'none' })).body.error).toBe('executable_bot_unavailable');
    expect((await q('SELECT approved, featured FROM bot_marketplace WHERE id = $1', [`${P}bot`]))[0]).toEqual({ approved: true, featured: true });
    await call('delete', `admin/marketplace/bots/${P}bot`, USER).expect(403);
    await call('delete', `admin/marketplace/bots/${P}bot`, STAFF).expect(200);
  });
});
