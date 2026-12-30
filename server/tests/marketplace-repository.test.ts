// What the repository of the marketplace decides itself, under its locks: the last look before something is written.
import { FakeSql } from './helpers/sqlTables';
const mockSql = new FakeSql();
jest.mock('../db/postgres/pool', () => ({ pool: mockSql }));

import { Marketplace, type PublisherRow } from '../db/repositories/MarketplaceRepository';
import type { Package } from '../lib/marketplace/package';

const ada: PublisherRow = { _id: 'p1', userId: 'ada', handle: 'ada', name: 'Ada', publicKey: 'K', domain: null, verifiedAt: null, suspendedAt: null, reason: null, createdAt: 1 };
const pkg = { id: 'ada.night', kind: 'theme', version: '1.1.0', name: 'Night', content: { look: {} } } as unknown as Package;
beforeEach(() => mockSql.reset());

describe('publishing', () => {
  const limits = { packages: 2, pending: 2 };
  const ready = () => mockSql.on(/FOR UPDATE/, [{ ...ada }]).on(/^SELECT kind, state/, []).on(/AS pending$/, [{ packages: 0, pending: 0 }])
    .on(/^SELECT version FROM/, []).on(/^INSERT INTO marketplace_packages/, []).on(/^INSERT INTO marketplace_versions/, (p) => [{ _id: p[0], version: p[2] }]);
  const publish = () => Marketplace.publish(ada, pkg, 'bytes', 'digest', 'seal', limits);

  it.each<[string, RegExp, Array<Record<string, unknown>>, string]>([
    ['the publisher is gone', /FOR UPDATE/, [], 'key_changed'],
    ['the key was changed meanwhile', /FOR UPDATE/, [{ ...ada, publicKey: 'other' }], 'key_changed'],
    ['the publisher was suspended meanwhile', /FOR UPDATE/, [{ ...ada, suspendedAt: 5 }], 'key_changed'],
    ['it was something else before', /^SELECT kind, state/, [{ kind: 'game', state: 'listed' }], 'kind_changed'],
    ['it was revoked', /^SELECT kind, state/, [{ kind: 'theme', state: 'revoked' }], 'package_revoked'],
    ['there are too many packages', /AS pending$/, [{ packages: 2, pending: 0 }], 'too_many'],
    ['too much waits already', /AS pending$/, [{ packages: 0, pending: 2 }], 'too_many'],
    ['the version is there', /^SELECT version FROM/, [{ version: '1.0.0' }, { version: '1.1.0' }], 'version_not_newer'],
    ['a newer one is there', /^SELECT version FROM/, [{ version: '1.2.0-beta' }], 'version_not_newer'],
  ])('refuses when %s, and writes nothing', async (_name, pattern, rows, refusal) => {
    ready().on(pattern, rows);
    expect(await publish()).toEqual({ ok: false, refusal });
    expect(mockSql.changes()).toEqual([]);
  });

  it('writes the bytes as they were signed; the manifest has no content', async () => {
    ready();
    expect(await publish()).toMatchObject({ ok: true, version: { version: '1.1.0' } });
    expect(mockSql.changes()).toEqual(['INSERT INTO marketplace_packages', 'INSERT INTO marketplace_versions']);
    const { params } = mockSql.last(/^INSERT INTO marketplace_versions/)!;
    expect(params.slice(1, 6)).toEqual(['ada.night', '1.1.0', 'digest', 'seal', 'K']);
    expect(JSON.parse(String(params[6]))).toEqual({ id: 'ada.night', kind: 'theme', version: '1.1.0', name: 'Night' });
    expect(params[7]).toBe('bytes');
    expect(mockSql.ended()).toBe('COMMIT');
  });

  it('a new version of a package that is there does not count as another package', async () => {
    ready().on(/^SELECT kind, state/, [{ kind: 'theme', state: 'withdrawn' }]).on(/AS pending$/, [{ packages: 2, pending: 1 }]).on(/^SELECT version FROM/, [{ version: '1.0.0' }]);
    expect((await publish()).ok).toBe(true);
    expect(mockSql.changes()).toEqual(['INSERT INTO marketplace_versions']);
  });
});

describe('looking', () => {
  it('puts every filter in as a value, never into the statement', async () => {
    mockSql.on(/COUNT\(\*\)::int AS n/, [{ n: 1 }]).on(/ORDER BY/, [{ _id: 'ada.night' }]);
    const nasty = `'; DROP TABLE users; --`;
    expect(await Marketplace.list({ kind: 'theme', q: nasty, category: nasty, tag: nasty, publisher: nasty, featured: true, sort: 'name', limit: 5, offset: 10 })).toEqual({ packages: [{ _id: 'ada.night' }], total: 1 });
    const [rows, count] = mockSql.said;
    for (const { sql } of [rows!, count!]) expect(sql).not.toContain('DROP');
    expect(rows!.params).toEqual(['theme', nasty, nasty, nasty, nasty, 5, 10]);
    expect(rows!.sql).toMatch(/p\.featured AND .*ORDER BY lower\(v\.manifest->>'name'\), p\._id LIMIT \$6 OFFSET \$7/);
    expect(count!.params).toHaveLength(5);
  });

  it('without filters shows only what is listed; an unknown order is the usual one', async () => {
    mockSql.on(/COUNT\(\*\)::int AS n/, []).on(/ORDER BY/, []);
    expect(await Marketplace.list({ limit: 1, offset: 0, sort: 'p._id; --' })).toEqual({ packages: [], total: 0 });
    expect(mockSql.said[0]!.sql).toMatch(/WHERE p\.state = 'listed' AND h\."suspendedAt" IS NULL ORDER BY p\.featured DESC, installs DESC, p\.uses DESC, p\._id/);
    await Marketplace.list({ limit: 1, offset: 0 });
    expect(mockSql.said[2]!.sql).toMatch(/ORDER BY p\.featured DESC/);
  });

  it('downloads the newest or the one that is named', async () => {
    mockSql.on(/v\.package/, []);
    expect(await Marketplace.download('ada.night', null)).toBeNull();
    expect(mockSql.said[0]).toMatchObject({ params: ['ada.night'], sql: expect.stringContaining('v._id = p."latestVersionId"') });
    await Marketplace.download('ada.night', '1.0.0');
    expect(mockSql.said[1]).toMatchObject({ params: ['ada.night', '1.0.0'], sql: expect.stringContaining('v.version = $2') });
  });

  it('says null where nothing is, and gives lists as they are', async () => {
    mockSql.on(/^SELECT|^\(?SELECT/, []);
    for (const nothing of [Marketplace.publisherOf('x'), Marketplace.publisher('x'), Marketplace.find('x'), Marketplace.owner('x'), Marketplace.installById('x'), Marketplace.signed('x')]) expect(await nothing).toBeNull();
    for (const list of [Marketplace.publishers(1, 0), Marketplace.versions('x', false), Marketplace.ofPublisher('x'), Marketplace.waiting(1, 0), Marketplace.forStaff('', 1, 0), Marketplace.runningPlugins(), Marketplace.reports(1, 0)]) expect(await list).toEqual([]);
    expect(await Marketplace.stopped('x')).toBe(false);
    expect(mockSql.last(/state = 'approved' ORDER BY/)).toBeDefined();
    await Marketplace.versions('x', true);
    expect(mockSql.said.at(-1)!.sql).not.toContain('approved');
    mockSql.on(/^SELECT/, [{ _id: 'x' }]);
    for (const one of [Marketplace.publisherOf('x'), Marketplace.publisher('x'), Marketplace.find('x'), Marketplace.owner('x'), Marketplace.signed('x')]) expect(await one).toEqual({ _id: 'x' });
    expect(await Marketplace.stopped('x')).toBe(true);
  });
});

describe('staff', () => {
  const found = { _id: 'v1', packageId: 'ada.night', state: 'pending', digest: 'd', userId: 'ada' };
  const ready = () => mockSql.on(/WHERE v\._id = \$1$/, [found]).on(/^UPDATE marketplace_versions/, (p) => [{ _id: p[0], packageId: 'ada.night', state: p[1] }]).on(/AND state = 'approved'$/, []).on(/^UPDATE marketplace_packages/, []);
  const latest = () => mockSql.last(/^UPDATE marketplace_packages SET "latestVersionId"/)?.params[1];

  it('nobody reviews their own, something else than they saw, or twice', async () => {
    ready().on(/WHERE v\._id = \$1$/, []);
    expect(await Marketplace.review('v1', 'd', 'staff', 'approved', null)).toBe('not_found');
    mockSql.on(/WHERE v\._id = \$1$/, [found]);
    expect(await Marketplace.review('v1', 'd', 'ada', 'approved', null)).toBe('own_package');
    expect(await Marketplace.review('v1', 'other', 'staff', 'approved', null)).toBe('something_else');
    expect(mockSql.changes()).toEqual([]);
    mockSql.on(/^UPDATE marketplace_versions/, []);
    expect(await Marketplace.review('v1', 'd', 'staff', 'approved', null)).toBe('not_waiting');
    expect(latest()).toBeUndefined();
  });

  it('a refusal changes nothing about what is offered', async () => {
    ready();
    expect(await Marketplace.review('v1', 'd', 'staff', 'rejected', 'no')).toMatchObject({ state: 'rejected' });
    expect(mockSql.changes()).toEqual(['UPDATE marketplace_versions']);
  });

  it.each<[string, string[], string | null]>([
    ['the highest finished one', ['1.2.0', '1.10.0', '2.0.0-beta'], '1.10.0'],
    ['one for trying as long as there is no finished one', ['1.0.0-alpha', '1.0.0-beta'], '1.0.0-beta'],
    ['nothing when nothing is left', [], null],
  ])('offers %s', async (_name, versions, best) => {
    ready().on(/AND state = 'approved'$/, versions.map((version) => ({ _id: version, version })));
    await Marketplace.review('v1', 'd', 'staff', 'approved', null);
    expect(latest()).toBe(best);
  });

  it('a version that is stopped is not offered any more; one that was none changes nothing', async () => {
    ready();
    expect(await Marketplace.revokeVersion('ada.night', '1.0.0', 'staff', 'x')).toBe(true);
    expect(latest()).toBeNull();
    mockSql.reset(); ready().on(/^UPDATE marketplace_versions/, []);
    expect(await Marketplace.revokeVersion('ada.night', '1.0.0', 'staff', 'x')).toBe(false);
    expect(latest()).toBeUndefined();
  });

  it('says of each change whether there was something to change', async () => {
    const all = () => Promise.all([
      Marketplace.setState('a', ['listed'], 'revoked', 'x'), Marketplace.feature('a', true), Marketplace.verified('p', 'K', 'd'), Marketplace.suspend('p', 'x'), Marketplace.suspend('p', null),
      Marketplace.uninstall('i'), Marketplace.report('a', null, 'u', 'broken', ''),
    ]);
    mockSql.on(/^(UPDATE|DELETE|INSERT)/, []);
    expect(await all()).toEqual(Array(7).fill(false));
    expect(await Marketplace.closeReport('r', 'done')).toBeNull();
    expect(await Marketplace.createPublisher('u', 'h', 'n', 'K')).toBeNull();
    mockSql.on(/^(UPDATE|DELETE|INSERT)/, [{ _id: 'x', packageId: 'a' }]);
    expect(await all()).toEqual(Array(7).fill(true));
    expect(await Marketplace.closeReport('r', 'done')).toBe('a');
    expect(await Marketplace.createPublisher('u', 'h', 'n', 'K')).toMatchObject({ _id: 'x' });
    expect([await Marketplace.endGameGrants('a', null), await Marketplace.endGrantsOfPublisher('p')]).toEqual([1, 1]);
    // A suspension that ends has neither a time nor a reason.
    expect(mockSql.said.filter(({ sql }) => sql.includes('"suspendedAt" = $2')).map(({ params }) => params[1] === null)).toEqual([false, true, false, true]);
    // Whoever shows a new key is not the one who was verified.
    await Marketplace.changeKey('p', 'new'); await Marketplace.used('a');
    expect(mockSql.last(/"publicKey" = \$2/)!.sql).toContain('"verifiedAt" = NULL');
  });
});

describe('installing', () => {
  const ready = () => mockSql.on(/FOR SHARE/, [{ packageId: 'ada.bot', publicKey: 'K' }]).on(/^SELECT "packageId" FROM marketplace_installs/, []).on(/^INSERT INTO marketplace_installs/, [{ _id: 'i1' }]).on(/WHERE i\._id = \$1/, [{ _id: 'i1' }]);

  it.each([[{ serverId: 's1' }, '"serverId"', 's1'], [{ userId: 'u1' }, '"userId"', 'u1']] as const)('for %j', async (holder, column, id) => {
    ready();
    expect(await Marketplace.install(holder, 'v1', ['a'], 1)).toEqual({ _id: 'i1' });
    const { sql, params } = mockSql.last(/^INSERT/)!;
    expect(sql).toContain(`ON CONFLICT (${column}, "packageId")`);
    expect(params.slice(1, 6)).toEqual(['ada.bot', 'v1', id, '["a"]', 'K']);
    mockSql.on(/ORDER BY i\."createdAt"/, []);
    await Marketplace.installs(holder);
    expect(mockSql.said.at(-1)).toMatchObject({ params: [id], sql: expect.stringContaining(`WHERE i.${column} = $1`) });
  });

  it('looks once more whether it may be used, and counts under the lock', async () => {
    ready().on(/FOR SHARE/, []);
    expect(await Marketplace.install({ userId: 'u' }, 'v1', [], 5)).toBe('not_usable');
    ready().on(/^SELECT "packageId" FROM marketplace_installs/, [{ packageId: 'x' }]);
    expect(await Marketplace.install({ userId: 'u' }, 'v1', [], 1)).toBe('too_many');
    expect(mockSql.changes()).toEqual([]);
    // Another version of what is there is not one more.
    ready().on(/^SELECT "packageId" FROM marketplace_installs/, [{ packageId: 'ada.bot' }]);
    expect(await Marketplace.install({ userId: 'u' }, 'v1', [], 1)).toEqual({ _id: 'i1' });
    // Taken away again before it was read.
    ready().on(/WHERE i\._id = \$1/, []);
    expect(await Marketplace.install({ userId: 'u' }, 'v1', [], 5)).toBe('not_usable');
  });
});
