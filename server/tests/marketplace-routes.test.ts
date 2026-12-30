// The marketplace over HTTP with a repository that answers what each case needs: what is refused, in which words, and that nothing
// is written before everything was checked. The statements themselves run in pg-integration/marketplace.pgtest.ts.
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'] ?? 'user', username: 'Somebody' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
jest.mock('../lib/stepUp', () => ({ requireStepUp: () => mockPass() }));
const mockMarket: Record<string, jest.Mock> = {};
jest.mock('../db/repositories/MarketplaceRepository', () => ({
  Marketplace: new Proxy({}, { get: (_t, name: string) => (mockMarket[name] ??= jest.fn()) }),
}));
const mockBots: Record<string, jest.Mock> = {};
jest.mock('../db/repositories/BotMarketplaceRepository', () => ({ BotMarketplace: new Proxy({}, { get: (_t, name: string) => (mockBots[name] ??= jest.fn()) }) }));
const mockAudit = jest.fn(), mockAdminLog = jest.fn(), mockMember = jest.fn(), mockBot = jest.fn();
jest.mock('../db/repositories', () => ({
  Auth: { insertAuditLog: mockAudit, insertAdminLog: mockAdminLog }, Members: { findOne: mockMember }, Bots: { findById: mockBot },
}));
const mockPerms = jest.fn(), mockAuthority = jest.fn(), mockSync = jest.fn(), mockFetch = jest.fn(), mockTemplate = jest.fn();
jest.mock('../lib/permissions', () => ({ ...jest.requireActual('../lib/permissions'), resolvePermissions: mockPerms }));
jest.mock('../lib/adminAuthority', () => ({ authorityOf: mockAuthority }));
jest.mock('../plugins/installedPlugins', () => ({ syncInstalledPlugins: mockSync }));
jest.mock('../lib/fetch', () => ({ fetchT: mockFetch }));
jest.mock('../lib/serverTemplate', () => ({ ...jest.requireActual('../lib/serverTemplate'), createServerFromTemplate: mockTemplate }));

import express from 'express';
import request from 'supertest';
import { digestOf } from '../lib/marketplace/package';
import { PERMS } from '../lib/permissions';
import { adminMarketplaceRouter } from '../routes/admin/marketplace';
import market from '../routes/marketplace';
import { game, keyPair, plugin, template, theme } from './helpers/marketplacePackages';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/m', market);
app.use('/admin', adminMarketplaceRouter);
type Method = 'get' | 'post' | 'put' | 'delete' | 'patch';
const call = async (method: Method, path: string, body?: object | string, who = 'user') => {
  const asked = request(app)[method](path).set('x-as', who);
  const got = await (body === undefined ? asked : asked.set('Content-Type', 'application/json').send(body));
  return got;
};
const says = async (...args: Parameters<typeof call>) => { const got = await call(...args); return [got.status, got.body.error ?? got.body]; };
const set = (name: string, value: unknown) => { (mockMarket[name] ??= jest.fn()).mockResolvedValue(value); };
const wrote = () => ['install', 'uninstall', 'publish', 'createPublisher', 'changeKey', 'verified', 'setState', 'revokeVersion', 'report', 'used', 'review', 'feature', 'suspend', 'closeReport']
  .filter((name) => mockMarket[name]?.mock.calls.length);

const ada = keyPair();
type Doc = ReturnType<typeof theme> | ReturnType<typeof plugin> | ReturnType<typeof game> | ReturnType<typeof template>;
/** What the repository gives for a package that was let through. */
const row = (doc: Doc, over: Record<string, unknown> = {}) => {
  const { package: text, signature } = ada.signed(doc);
  const { content: _content, ...manifest } = { permissions: [], tags: [], description: '', homepage: null, source: null, changelog: '', requires: { bridge: null, before: null, clients: [] }, ...doc } as Record<string, any>;
  return {
    _id: 'v1', packageId: doc.id, kind: doc.kind, version: doc.version, state: 'approved', digest: digestOf(Buffer.from(text)), signature, publicKey: ada.publicKey, package: text, manifest,
    usable: true, withdrawn: false, reason: null, createdAt: 1, reviewedAt: 2, ...over,
  };
};
const listed = (doc: Doc, over: Record<string, unknown> = {}) => ({
  ...row(doc), shown: doc.kind === 'theme' || doc.kind === 'template' ? row(doc).package : null, _id: doc.id, state: 'listed', featured: false, uses: 2, installs: 3, updatedAt: 5, versionId: 'v1', handle: 'ada', publisherName: 'Ada', domain: 'ada.example', verifiedAt: 1, suspendedAt: null, ...over,
});
const held = (doc: Doc, over: Record<string, unknown> = {}) => ({
  ...row(doc), _id: 'i1', versionId: 'v1', userId: 'user', serverId: null, permissions: [], createdAt: 1, updatedAt: 1, versionState: 'approved', packageState: 'listed', suspendedAt: null,
  latestVersion: doc.version, latestVersionId: 'v1', ...over,
});

beforeEach(() => {
  for (const mock of [...Object.values(mockMarket), ...Object.values(mockBots), mockAudit, mockAdminLog, mockMember, mockBot, mockPerms, mockAuthority, mockSync, mockFetch, mockTemplate]) mock.mockReset();
  process.env.BRIDGE_WASM_PLUGINS = 'true'; process.env.BRIDGE_GAME_SDK = '1';
  mockMember.mockResolvedValue({ userId: 'user' });
  mockPerms.mockResolvedValue(PERMS.MANAGE_SERVER);
  mockAuthority.mockResolvedValue(null);
  set('installs', []);
});
afterAll(() => { delete process.env.BRIDGE_WASM_PLUGINS; delete process.env.BRIDGE_GAME_SDK; });

describe('looking around', () => {
  it('says what this server cannot run', async () => {
    const off = async () => (await call('get', '/m/categories')).body.kinds.flatMap((k: { unavailable: string[] }) => k.unavailable);
    expect(await off()).toEqual([]);
    delete process.env.BRIDGE_WASM_PLUGINS; delete process.env.BRIDGE_GAME_SDK;
    expect((await off()).sort()).toEqual(['games_off', 'plugins_off']);
    set('list', { packages: [listed(plugin('ada.bot')), listed(game('ada.cards')), listed(theme('ada.night'))], total: 3 });
    const { body } = await call('get', '/m/packages');
    expect(body.packages.map((p: { incompatible: string[] }) => p.incompatible)).toEqual([['plugins_off'], ['games_off'], []]);
  });

  it('refuses filters that are none, and hands on the ones that are', async () => {
    for (const query of ['kind=virus', 'limit=0', 'limit=x', 'offset=-1']) expect((await call('get', `/m/packages?${query}`)).status).toBe(400);
    set('list', { packages: [], total: 0 });
    await call('get', `/m/packages?kind=theme&q=%20calm%20&category=dark&tag=t&publisher=ada&featured=true&sort=name&limit=5&offset=10`);
    expect(mockMarket.list).toHaveBeenLastCalledWith({ kind: 'theme', q: 'calm', category: 'dark', tag: 't', publisher: 'ada', featured: true, sort: 'name', limit: 5, offset: 10 });
    // Too long to be a search, or empty: not asked for at all.
    await call('get', `/m/packages?q=${'x'.repeat(101)}&tag=%20`);
    expect(mockMarket.list).toHaveBeenLastCalledWith(expect.objectContaining({ q: undefined, tag: undefined, featured: false }));
  });

  it('shows a domain only while it is proved, and a suspended publisher as revoked', async () => {
    set('versions', [row(theme('ada.night'))]);
    set('find', null);
    expect((await call('get', '/m/packages/ada.night')).status).toBe(404);
    set('find', listed(theme('ada.night'), { verifiedAt: null }));
    expect((await call('get', '/m/packages/ada.night')).body).toMatchObject({ state: 'listed', installs: 5, publisher: { verified: false, domain: null }, versions: [{ version: '1.0.0' }] });
    set('find', listed(theme('ada.night'), { suspendedAt: 9 }));
    expect((await call('get', '/m/packages/ada.night')).body).toMatchObject({ state: 'revoked', publisher: { verified: true, domain: 'ada.example' } });
  });

  it('hands out what is not usable only to its publisher and to staff', async () => {
    const path = '/m/packages/ada.night/versions/1.0.0/download';
    set('download', null);
    expect((await call('get', path)).status).toBe(404);
    set('download', row(theme('ada.night')));
    const got = await call('get', '/m/packages/ada.night/download');
    expect([got.status, got.headers['cache-control'], got.body.package]).toEqual([200, 'private, no-store', row(theme('ada.night')).package]);
    set('download', row(theme('ada.night'), { usable: false, state: 'pending' }));
    set('owner', { userId: 'ada' });
    expect((await call('get', path)).status).toBe(404);
    expect((await call('get', path, undefined, 'ada')).status).toBe(200);
    set('owner', null);
    mockAuthority.mockResolvedValue({ userId: 'staff', owner: false, capabilities: new Set(['users.read']), roles: [] });
    expect((await call('get', path)).status).toBe(404);
    mockAuthority.mockResolvedValue({ userId: 'staff', owner: false, capabilities: new Set(['marketplace.moderate']), roles: [] });
    expect((await call('get', path)).body.state).toBe('pending');
  });
});

describe('having', () => {
  const RIGHTS = ['messages:read', 'messages:send'];
  const night = theme('ada.night');

  it('lists what somebody has: what is blocked, what is newer, and communities only for who manages them', async () => {
    set('installs', [
      held(night), held(night, { latestVersion: '2.0.0', latestVersionId: 'v2' }), held(night, { latestVersion: '0.9.0', latestVersionId: 'v0' }),
      held(night, { versionState: 'revoked', reason: 'steals' }), held(night, { packageState: 'revoked' }), held(night, { suspendedAt: 4 }),
    ]);
    const { body } = await call('get', '/m/installs');
    expect(body.installs.map((i: { blocked: string | null; update: string | null }) => [i.blocked, i.update])).toEqual([[null, null], [null, '2.0.0'], [null, null], ['steals', null], ['revoked', null], ['revoked', null]]);
    expect(mockMarket.installs).toHaveBeenLastCalledWith({ userId: 'user' });
    expect((await call('get', '/m/installs?serverId=s1')).status).toBe(200);
    expect(mockMarket.installs).toHaveBeenLastCalledWith({ serverId: 's1' });
    mockPerms.mockResolvedValue(PERMS.ADMIN);
    expect((await call('get', '/m/installs?serverId=s1')).status).toBe(200);
    for (const no of [() => mockPerms.mockResolvedValue(0), () => mockPerms.mockRejectedValue(new Error('down')), () => mockMember.mockResolvedValue(null)]) {
      no();
      expect((await call('get', '/m/installs?serverId=s1')).status).toBe(403);
    }
  });

  it.each<[string, object | string, [number, string], () => unknown]>([
    ['no package', {}, [400, 'packageId or version is not valid'], () => undefined],
    ['a list instead of an object', '[1]', [400, 'packageId or version is not valid'], () => undefined],
    ['a name that is none', { packageId: 'No Id' }, [400, 'packageId or version is not valid'], () => undefined],
    ['a version that is none', { packageId: 'ada.night', version: 'new' }, [400, 'packageId or version is not valid'], () => undefined],
    ['a package that is not there', { packageId: 'ada.night' }, [404, 'not_found'], () => set('download', null)],
    ['a template', { packageId: 'ada.club' }, [400, 'A template is used, not installed'], () => set('download', row(template('ada.club')))],
    ['a plugin without a community', { packageId: 'ada.bot' }, [400, 'serverId required'], () => set('download', row(plugin('ada.bot')))],
    ['a plugin in a community of others', { packageId: 'ada.bot', serverId: 's1' }, [403, 'No permission'], () => { set('download', row(plugin('ada.bot'))); mockPerms.mockResolvedValue(0); }],
    ['what was not let through', { packageId: 'ada.night' }, [409, 'not_available'], () => set('download', row(night, { usable: false }))],
    ['what was taken back, for somebody new', { packageId: 'ada.night' }, [409, 'not_available'], () => set('download', row(night, { withdrawn: true }))],
    ['a game where there are none', { packageId: 'ada.cards' }, [409, 'incompatible'], () => { set('download', row(game('ada.cards'))); delete process.env.BRIDGE_GAME_SDK; }],
    ['something older than what is there', { packageId: 'ada.night' }, [409, 'older_version'], () => { set('download', row(night)); set('installs', [held(night, { version: '1.1.0' })]); }],
    ['another key than before', { packageId: 'ada.night' }, [409, 'publisher_key_changed'], () => { set('download', row(night)); set('installs', [held(night, { publicKey: 'old' })]); }],
    ['rights nobody agreed to', { packageId: 'ada.bot', serverId: 's1', acceptedPermissions: ['messages:read'] }, [400, 'consent_required'], () => set('download', row(plugin('ada.bot')))],
    ['one right agreed to twice', { packageId: 'ada.bot', serverId: 's1', acceptedPermissions: ['messages:read', 'messages:read'] }, [400, 'consent_required'], () => set('download', row(plugin('ada.bot')))],
    ['other rights', { packageId: 'ada.bot', serverId: 's1', acceptedPermissions: ['messages:read', 'x'] }, [400, 'consent_required'], () => set('download', row(plugin('ada.bot')))],
  ])('does not install %s, and writes nothing', async (_name, body, answer, given) => {
    given();
    expect(await says('post', '/m/installs', body)).toEqual(answer);
    expect(wrote()).toEqual([]);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('installs into a community, records it there and starts the plugin', async () => {
    const bot = plugin('ada.bot');
    set('download', row(bot));
    set('install', held(bot, { serverId: 's1', userId: null, permissions: RIGHTS }));
    const got = await call('post', '/m/installs', { packageId: 'ada.bot', serverId: 's1', acceptedPermissions: [...RIGHTS].reverse() });
    expect([got.status, got.body.permissions]).toEqual([201, RIGHTS]);
    expect(mockMarket.install).toHaveBeenCalledWith({ serverId: 's1' }, 'v1', RIGHTS, 10);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ serverId: 's1', action: 'PACKAGE_INSTALLED', targetId: 'ada.bot' }));
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('changes a version, with a new key only when it was accepted; a revoked one may be followed by an older', async () => {
    set('download', row(night, { withdrawn: true }));
    set('installs', [held(night, { version: '2.0.0', publicKey: 'old', versionState: 'revoked' })]);
    set('install', held(night));
    expect((await call('post', '/m/installs', { packageId: 'ada.night', acceptedPermissions: [], acceptedKey: ada.publicKey })).status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
    set('install', 'not_usable');
    const body = { packageId: 'ada.night', acceptedPermissions: [], acceptedKey: ada.publicKey };
    expect(await says('post', '/m/installs', body)).toEqual([409, 'not_available']);
    set('install', 'too_many');
    expect(await says('post', '/m/installs', body)).toEqual([409, 'too_many']);
  });

  it('takes away only one\'s own, ends the rights of a game and stops a plugin', async () => {
    set('uninstall', true);
    set('installById', null);
    expect((await call('delete', '/m/installs/i1')).status).toBe(404);
    set('installById', held(night, { userId: 'other' }));
    expect((await call('delete', '/m/installs/i1')).status).toBe(404);
    expect(wrote()).toEqual([]);
    set('installById', held(night));
    expect((await call('delete', '/m/installs/i1')).status).toBe(200);
    expect(mockMarket.endGameGrants?.mock.calls ?? []).toEqual([]);
    set('installById', held(game('ada.cards')));
    expect((await call('delete', '/m/installs/i1')).status).toBe(200);
    expect(mockMarket.endGameGrants).toHaveBeenCalledWith('ada.cards', 'user');
    set('installById', held(plugin('ada.bot'), { serverId: 's1', userId: null }));
    expect((await call('delete', '/m/installs/i1')).status).toBe(200);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'PACKAGE_REMOVED', serverId: 's1' }));
    expect(mockSync).toHaveBeenCalledTimes(1);
    set('uninstall', false);
    expect((await call('delete', '/m/installs/i1')).status).toBe(404);
  });

  it('makes a community only from what was signed', async () => {
    const club = template('ada.club');
    const use = (body: object = {}) => says('post', '/m/packages/ada.club/use', body);
    expect((await use({ version: 'x' }))[0]).toBe(400);
    for (const found of [null, row(night)]) { set('download', found); expect((await use())[0]).toBe(404); }
    for (const over of [{ usable: false }, { withdrawn: true }]) { set('download', row(club, over)); expect(await use()).toEqual([409, 'not_available']); }
    set('download', row(club, { manifest: { ...row(club).manifest, requires: { bridge: '999.0.0', before: null, clients: [] } } }));
    expect(await use()).toEqual([409, 'incompatible']);
    // The bytes, the seal, or the kind inside are not what was let through.
    for (const over of [{ digest: '0' }, { signature: keyPair().signed(club).signature }, row(night)]) {
      set('download', { ...row(club), ...over, kind: 'template', packageId: 'ada.club' });
      expect(await use()).toEqual([409, 'not_what_was_signed']);
    }
    expect(mockTemplate).not.toHaveBeenCalled();
    set('download', row(club));
    mockTemplate.mockResolvedValue({ _id: 's9' });
    expect(await use({ name: ' Mine ', version: '1.0.0' })).toEqual([201, { server: { _id: 's9' } }]);
    expect(mockTemplate.mock.calls[0]!.slice(0, 2)).toEqual(['user', 'Mine']);
    await use();
    expect(mockTemplate.mock.calls[1]![1]).toBe('A name');
    expect(mockMarket.used).toHaveBeenCalledTimes(2);
  });

  it('takes a report once, with a reason it knows', async () => {
    const report = (body: object) => says('post', '/m/packages/ada.night/report', body);
    for (const body of [{}, { reason: 'dislike' }, { reason: 'broken', detail: 7 }, { reason: 'broken', detail: 'x'.repeat(1001) }, { reason: 'broken', version: 'x' }]) expect((await report(body))[0]).toBe(400);
    set('owner', null);
    expect((await report({ reason: 'broken' }))[0]).toBe(404);
    expect(wrote()).toEqual([]);
    set('owner', { userId: 'ada' }); set('report', true);
    expect((await report({ reason: 'malicious', detail: ' it sends ', version: '1.0.0' }))[0]).toBe(201);
    expect(mockMarket.report).toHaveBeenCalledWith('ada.night', '1.0.0', 'user', 'malicious', 'it sends');
    set('report', false);
    expect((await report({ reason: 'broken' }))[0]).toBe(200);
  });
});

describe('publishing', () => {
  const mine = { _id: 'p1', userId: 'user', handle: 'ada', name: 'Ada', publicKey: ada.publicKey, domain: null, verifiedAt: null, suspendedAt: null, reason: null };
  const register = (body: object) => says('put', '/m/publisher', { handle: 'ada', name: 'Ada', publicKey: ada.publicKey, proof: ada.proof('user', 'ada'), ...body });

  it('tells somebody what they publish, or nothing', async () => {
    set('publisherOf', null);
    expect((await call('get', '/m/publisher')).body).toEqual({ userId: 'user', publisher: null, packages: [] });
    set('publisherOf', { ...mine, verifiedAt: 3, suspendedAt: 4, reason: 'spam' }); set('ofPublisher', [{ _id: 'ada.night' }]);
    expect((await call('get', '/m/publisher')).body).toMatchObject({ publisher: { verified: true, suspended: true, reason: 'spam' }, packages: [{ _id: 'ada.night' }] });
  });

  it('registers and changes a key only with its proof', async () => {
    set('publisherOf', null);
    for (const body of [{ handle: 7 }, { handle: 'A B' }, { publicKey: 'short' }]) expect((await register(body))[0]).toBe(400);
    expect(await register({ proof: ada.proof('other', 'ada') })).toEqual([400, 'proof_invalid']);
    expect(await register({ name: ' ' })).toEqual([400, 'name required']);
    set('createPublisher', null);
    expect(await register({})).toEqual([409, 'handle_taken']);
    set('createPublisher', mine);
    expect((await register({}))[0]).toBe(201);
    set('publisherOf', { ...mine, handle: 'eva' });
    expect(await register({})).toEqual([409, 'handle_cannot_change']);
    set('publisherOf', mine);
    expect((await register({}))[0]).toBe(200);
    expect(mockMarket.changeKey?.mock.calls ?? []).toEqual([]);
    const next = keyPair();
    expect((await register({ publicKey: next.publicKey, proof: next.proof('user', 'ada') }))[0]).toBe(200);
    expect(mockMarket.changeKey).toHaveBeenCalledWith('p1', next.publicKey);
  });

  it('believes a domain only where the key stands at it, and reads no more than a little', async () => {
    const verify = (domain: unknown = 'ada.example') => says('post', '/m/publisher/verify', { domain });
    const page = (body: string, ok = true) => mockFetch.mockResolvedValue({ ok, body: (async function* () { yield Buffer.from(body); })() });
    set('publisherOf', null);
    expect((await verify())[0]).toBe(404);
    set('publisherOf', mine); set('verified', true);
    for (const wrong of [7, 'localhost', '127.0.0.1', 'https://ada.example', 'ada.example/x']) expect((await verify(wrong))[0]).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
    const good = JSON.stringify({ keys: [ada.publicKey] });
    page(good, false); expect((await verify())[0]).toBe(409);
    page('no json'); expect((await verify())[0]).toBe(409);
    page(JSON.stringify({ keys: 'x' })); expect((await verify())[0]).toBe(409);
    page(JSON.stringify({ keys: ['other'] })); expect((await verify())[0]).toBe(409);
    page(good + ' '.repeat(20_000)); expect((await verify())[0]).toBe(409);
    mockFetch.mockRejectedValue(new Error('redirect')); expect((await verify())[0]).toBe(409);
    expect(wrote()).toEqual([]);
    page(good); expect((await verify())[0]).toBe(200);
    expect(mockFetch).toHaveBeenLastCalledWith('https://ada.example/.well-known/bridge-publisher.json', { redirect: 'error', timeoutMs: 5000 });
    // The key was changed while the page was read.
    set('verified', false); page(good); expect(await verify()).toEqual([409, 'key_not_found_at_domain']);
  });

  it('takes a package only as it was signed, under the name of its publisher', async () => {
    const send = (body: object) => says('post', '/m/packages', body);
    const good = ada.signed(theme('ada.night'));
    for (const body of [{}, { package: good.package }, { package: 'x'.repeat(1_600_001), signature: 'x' }]) expect((await send(body))[0]).toBe(400);
    set('publisherOf', null); expect(await send(good)).toEqual([403, 'not_a_publisher']);
    set('publisherOf', { ...mine, suspendedAt: 1, reason: 'spam' }); expect(await send(good)).toEqual([403, 'suspended']);
    set('publisherOf', mine);
    expect(await send({ ...good, package: `${good.package} ` })).toEqual([400, 'signature_invalid']);
    expect(await send(ada.signed({ ...theme('ada.night'), extra: 1 }))).toEqual([400, 'package_invalid']);
    expect(await send(ada.signed(theme('eva.night')))).toEqual([403, 'id_of_somebody_else']);
    expect(wrote()).toEqual([]);
    set('publish', { ok: false, refusal: 'version_not_newer' }); expect(await send(good)).toEqual([409, 'version_not_newer']);
    set('publish', { ok: true, version: { digest: 'd' } });
    expect(await send(good)).toEqual([201, { id: 'ada.night', version: '1.0.0', digest: 'd', state: 'pending' }]);
  });

  it.each(['withdraw', 'relist'])('%s: only one\'s own, and only when it can be', async (what) => {
    set('owner', { userId: 'other' });
    expect((await call('post', `/m/packages/ada.night/${what}`)).status).toBe(404);
    set('owner', null);
    expect((await call('post', `/m/packages/ada.night/${what}`)).status).toBe(404);
    set('owner', { userId: 'user' }); set('setState', false);
    expect((await call('post', `/m/packages/ada.night/${what}`)).status).toBe(409);
    set('setState', true);
    expect((await call('post', `/m/packages/ada.night/${what}`)).status).toBe(200);
  });
});

describe('staff', () => {
  const staff = () => mockAuthority.mockResolvedValue({ userId: 'staff', owner: false, capabilities: new Set(['marketplace.moderate']), roles: [] });
  const logged = () => mockAdminLog.mock.calls.map(([one]) => one.action);

  it('lets nobody else in, also when it cannot be read who somebody is', async () => {
    for (const path of ['waiting', 'packages', 'publishers', 'reports', 'bots']) expect((await call('get', `/admin/marketplace/${path}`)).status).toBe(403);
    mockAuthority.mockRejectedValue(new Error('down'));
    expect((await call('post', '/admin/marketplace/packages/a.b/revoke', { reason: 'x' })).status).toBe(403);
    expect(wrote()).toEqual([]);
  });

  it('reads the lists page by page', async () => {
    staff();
    for (const [path, name, key] of [['waiting', 'waiting', 'versions'], ['packages', 'forStaff', 'packages'], ['publishers', 'publishers', 'publishers'], ['reports', 'reports', 'reports']] as const) {
      set(name, [{ _id: 1 }]);
      expect((await call('get', `/admin/marketplace/${path}?limit=5&offset=2&q=ab`)).body).toEqual({ [key]: [{ _id: 1 }] });
      expect(mockMarket[name]!.mock.calls[0]!.slice(-2)).toEqual([5, 2]);
      expect((await call('get', `/admin/marketplace/${path}?limit=x`)).status).toBe(400);
    }
    (mockBots.listForStaff ??= jest.fn()).mockResolvedValue([]);
    expect((await call('get', '/admin/marketplace/bots')).body).toEqual({ bots: [] });
    expect((await call('get', '/admin/marketplace/bots?q=a')).status).toBe(200);
    expect(mockBots.listForStaff.mock.calls.map(([q]) => q)).toEqual(['', 'a']);
    expect((await call('get', '/admin/marketplace/bots?offset=-1')).status).toBe(400);
    await call('get', '/admin/marketplace/packages');
    expect(mockMarket.forStaff).toHaveBeenLastCalledWith('', 50, 0);
  });

  it('reviews what was looked at, refuses with a reason, and records it', async () => {
    staff();
    const review = (body: object) => says('post', '/admin/marketplace/versions/v1/review', body);
    expect((await review({}))[0]).toBe(400);
    expect((await review({ decision: 'approve' }))[0]).toBe(400);
    expect(await review({ decision: 'reject', digest: 'd', reason: ' ' })).toEqual([400, 'reason_required']);
    for (const [refusal, status] of [['not_found', 404], ['not_waiting', 409], ['something_else', 409], ['own_package', 403]] as const) {
      set('review', refusal); expect(await review({ decision: 'approve', digest: 'd' })).toEqual([status, refusal]);
    }
    expect(logged()).toEqual([]);
    set('review', { packageId: 'a.b', version: '1.0.0' });
    expect((await review({ decision: 'approve', digest: 'd' }))[0]).toBe(200);
    expect((await review({ decision: 'reject', digest: 'd', reason: 'no' }))[0]).toBe(200);
    expect(mockMarket.review).toHaveBeenLastCalledWith('v1', 'd', 'user', 'rejected', 'no');
    expect(logged()).toEqual(['marketplace_approve', 'marketplace_reject']);
  });

  it('stops a package or one version, ends the rights of a game, and brings it back', async () => {
    staff();
    const revoke = (body: object) => says('post', '/admin/marketplace/packages/a.b/revoke', body);
    expect(await revoke({})).toEqual([400, 'reason_required']);
    expect((await revoke({ reason: 'x', version: 'y' }))[0]).toBe(400);
    set('setState', false); expect((await revoke({ reason: 'x' }))[0]).toBe(404);
    set('setState', true); set('owner', { kind: 'game' }); set('endGameGrants', 2);
    expect((await revoke({ reason: 'x' }))[0]).toBe(200);
    expect(JSON.parse(mockAdminLog.mock.calls[0]![0].detail)).toEqual({ version: null, reason: 'x', grants: 2 });
    set('owner', null); expect((await revoke({ reason: 'x' }))[0]).toBe(200);
    set('revokeVersion', true); expect((await revoke({ reason: 'x', version: '1.0.0' }))[0]).toBe(200);
    expect(mockMarket.endGameGrants).toHaveBeenCalledTimes(1);
    expect((await call('post', '/admin/marketplace/packages/a.b/restore')).status).toBe(200);
    expect(mockSync).toHaveBeenCalledTimes(4);
    set('setState', false); expect((await call('post', '/admin/marketplace/packages/a.b/restore')).status).toBe(404);
  });

  it('features, suspends and closes reports', async () => {
    staff();
    const feature = (body: object) => says('put', '/admin/marketplace/packages/a.b/featured', body);
    expect((await feature({ featured: 'yes' }))[0]).toBe(400);
    set('feature', false); expect((await feature({ featured: true }))[0]).toBe(404);
    set('feature', true); expect((await feature({ featured: true }))[0]).toBe(200);
    const suspend = (body: object) => says('put', '/admin/marketplace/publishers/p1/suspended', body);
    expect((await suspend({}))[0]).toBe(400);
    expect(await suspend({ suspended: true })).toEqual([400, 'reason_required']);
    set('suspend', false); expect((await suspend({ suspended: false }))[0]).toBe(404);
    set('suspend', true);
    expect((await suspend({ suspended: true, reason: 'spam' }))[0]).toBe(200);
    expect(mockMarket.endGrantsOfPublisher).toHaveBeenCalledTimes(1);
    expect((await suspend({ suspended: false, reason: 'ignored' }))[0]).toBe(200);
    expect(mockMarket.suspend).toHaveBeenLastCalledWith('p1', null);
    expect(mockMarket.endGrantsOfPublisher).toHaveBeenCalledTimes(1);
    const close = (body: object) => says('post', '/admin/marketplace/reports/r1/close', body);
    expect((await close({}))[0]).toBe(400);
    set('closeReport', null); expect((await close({ reason: 'done' }))[0]).toBe(404);
    set('closeReport', 'a.b'); expect((await close({ reason: 'done' }))[0]).toBe(200);
    expect(logged()).toEqual(['marketplace_feature', 'marketplace_suspend', 'marketplace_unsuspend', 'marketplace_report_close']);
  });

  it('looks after the catalogue of bots', async () => {
    staff();
    const change = (body: object) => says('patch', '/admin/marketplace/bots/b1', body);
    for (const name of ['findById', 'update', 'addReview', 'deleteBot']) (mockBots[name] ??= jest.fn()).mockResolvedValue(null);
    expect((await change({ approved: 'yes' }))[0]).toBe(400);
    expect(await change({})).toEqual([400, 'nothing_to_change']);
    for (const bot of [null, { active: false, isPublic: true }, { active: true, isPublic: false }]) { mockBot.mockResolvedValue(bot); expect(await change({ executableBotId: 'x' })).toEqual([400, 'executable_bot_unavailable']); }
    expect((await change({ approved: true }))[0]).toBe(404);
    mockBots.findById!.mockResolvedValue({ name: 'Bot' });
    expect((await change({ approved: true }))[0]).toBe(404);
    mockBots.update!.mockResolvedValue(true); mockBot.mockResolvedValue({ active: true, isPublic: true });
    expect((await change({ approved: true, executableBotId: 'x', reason: 'good' }))[0]).toBe(200);
    expect((await change({ approved: false }))[0]).toBe(200);
    expect((await change({ featured: true, executableBotId: null }))[0]).toBe(200);
    expect(mockBots.addReview!.mock.calls.map(([one]) => one.action)).toEqual(['approve', 'reject']);
    expect((await call('delete', '/admin/marketplace/bots/b1')).status).toBe(200);
    mockBots.findById!.mockResolvedValue(null);
    expect((await call('delete', '/admin/marketplace/bots/b1')).status).toBe(404);
    expect(mockBots.deleteBot).toHaveBeenCalledTimes(1);
  });
});
