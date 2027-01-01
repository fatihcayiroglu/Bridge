// Dashboards of a community (D10-20-07): what a tile may be, who may put them together, and what the store does with
// what the database answers. On real PostgreSQL: tests/pg-integration/dashboards.pgtest.ts.
type Result = { rows: Array<Record<string, unknown>>; rowCount?: number | null };
let mockAnswer: (sql: string, params: unknown[]) => Result | undefined = () => undefined;
const mockSeen: Array<[string, unknown[]]> = [];
const mockQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
  mockSeen.push([sql.replace(/\s+/g, ' ').trim(), params]);
  return mockAnswer(sql, params) ?? { rows: [], rowCount: 0 };
});
const mockClient = { query: mockQuery, release: jest.fn() };
jest.mock('../db/postgres/pool', () => ({ pool: { query: mockQuery, connect: jest.fn(async () => mockClient) } }));
jest.mock('../db/postgres/transaction', () => ({ withTransaction: async (fn: (c: unknown) => unknown) => fn(mockClient) }));

import { channelsOf, nameOf, tileOf, tilesOf, DASHBOARDS_MAX, NAME_MAX, NOTE_MAX, TILES_MAX, TOP_MAX } from '../lib/dashboards';
import { DASHBOARD_VERSIONS_KEPT, Dashboards } from '../db/repositories/DashboardRepository';

const ROW = { _id: 'd', serverId: 's', name: 'Weekly', tiles: [{ id: 'a', kind: 'members' }, { id: 'b', kind: 'gone' }], version: '2', createdAt: '1', updatedAt: '3' };
const rows = (...r: Array<Record<string, unknown>>): Result => ({ rows: r, rowCount: r.length });

beforeEach(() => { mockAnswer = () => undefined; mockSeen.length = 0; jest.clearAllMocks(); });

describe('what a dashboard may hold', () => {
  it('a name of one line, not empty and not too long', () => {
    expect(nameOf('  Weekly ')).toBe('Weekly');
    for (const bad of ['', '   ', 'x'.repeat(NAME_MAX + 1), 'two\nlines', 'a\u0007b', 5, null]) expect(nameOf(bad)).toBeNull();
    expect(nameOf('x'.repeat(NAME_MAX))).toHaveLength(NAME_MAX);
  });

  it('tiles of the kinds it knows, with only what each kind takes', () => {
    expect(tileOf({ id: 'a', kind: 'members', days: 7, text: 'ignored' })).toEqual({ id: 'a', kind: 'members' });
    expect(tileOf({ id: 'g', kind: 'growth' })).toEqual({ id: 'g', kind: 'growth', days: 30 });
    expect(tileOf({ id: 'g', kind: 'growth', days: 90 })).toEqual({ id: 'g', kind: 'growth', days: 90 });
    expect(tileOf({ id: 'c', kind: 'channels' })).toEqual({ id: 'c', kind: 'channels', top: 5 });
    expect(tileOf({ id: 't', kind: 'tasks', channelId: 'ch' })).toEqual({ id: 't', kind: 'tasks', channelId: 'ch' });
    expect(tileOf({ id: 'n', kind: 'note', text: 'Hello\nthere' })).toEqual({ id: 'n', kind: 'note', text: 'Hello\nthere' });
    const bad = [
      null, [], 'x', { kind: 'members' }, { id: 'A', kind: 'members' }, { id: 'x'.repeat(13), kind: 'members' }, { id: 'a', kind: 'html' },
      { id: 'g', kind: 'growth', days: 14 }, { id: 'c', kind: 'channels', top: 0 }, { id: 'c', kind: 'channels', top: TOP_MAX + 1 },
      { id: 'c', kind: 'channels', top: 1.5 }, { id: 't', kind: 'tasks' }, { id: 't', kind: 'tasks', channelId: 'x'.repeat(65) },
      { id: 'n', kind: 'note' }, { id: 'n', kind: 'note', text: 'x'.repeat(NOTE_MAX + 1) }, { id: 'n', kind: 'note', text: 'a\u0000b' },
    ];
    for (const one of bad) expect(tileOf(one)).toBeNull();
  });

  it('so many tiles at most, each once, in the order given', () => {
    expect(tilesOf([{ id: 'b', kind: 'members' }, { id: 'a', kind: 'note', text: '' }])?.map((t) => t.id)).toEqual(['b', 'a']);
    expect(tilesOf([{ id: 'a', kind: 'members' }, { id: 'a', kind: 'active' }])).toBeNull();
    expect(tilesOf(Array.from({ length: TILES_MAX + 1 }, (_, i) => ({ id: `t${i}`, kind: 'members' })))).toBeNull();
    expect(tilesOf([{ id: 'a', kind: 'members' }, { id: 'b', kind: 'nope' }])).toBeNull();
    expect(tilesOf('tiles')).toBeNull();
    expect(channelsOf(tilesOf([{ id: 'a', kind: 'tasks', channelId: 'x' }, { id: 'b', kind: 'tasks', channelId: 'x' }, { id: 'c', kind: 'members' }])!)).toEqual(['x']);
  });
});

describe('the dashboards store', () => {
  it('reads them back, leaving out a tile it no longer knows', async () => {
    mockAnswer = () => rows(ROW, { ...ROW, _id: 'e', tiles: null });
    expect(await Dashboards.list('s')).toEqual([
      { id: 'd', serverId: 's', name: 'Weekly', tiles: [{ id: 'a', kind: 'members' }], version: 2, createdAt: 1, updatedAt: 3 },
      expect.objectContaining({ id: 'e', tiles: [] }),
    ]);
    expect(await Dashboards.find('s', 'd')).toEqual(expect.objectContaining({ id: 'd' }));
    mockAnswer = () => rows();
    expect(await Dashboards.find('s', 'x')).toBeNull();
    expect(mockSeen.at(-1)![1]).toEqual(['x', 's']);
  });

  it('makes one within the limit, under the community’s lock; a name taken is said', async () => {
    mockAnswer = (sql) => (/count/.test(sql) ? rows({ n: DASHBOARDS_MAX }) : undefined);
    expect(await Dashboards.create('s', 'W', [])).toEqual({ ok: false, why: 'full' });
    expect(mockSeen[0]![0]).toContain('pg_advisory_xact_lock');
    mockAnswer = (sql) => (/count/.test(sql) ? rows({ n: 0 }) : /^INSERT/.test(sql) ? rows(ROW) : undefined);
    expect(await Dashboards.create('s', 'Weekly', [{ id: 'a', kind: 'members' }], 7)).toEqual({ ok: true, value: expect.objectContaining({ id: 'd' }) });
    const insert = mockSeen.find(([sql]) => sql.startsWith('INSERT'))!;
    expect(insert[1].slice(1)).toEqual(['s', 'Weekly', '[{"id":"a","kind":"members"}]', 7]);
    mockAnswer = (sql) => { if (/^INSERT/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); return /count/.test(sql) ? rows({ n: 0 }) : undefined; };
    expect(await Dashboards.create('s', 'Weekly', [])).toEqual({ ok: false, why: 'name_taken' });
    mockAnswer = (sql) => { if (/^INSERT/.test(sql)) throw new Error('down'); return /count/.test(sql) ? rows({ n: 0 }) : undefined; };
    await expect(Dashboards.create('s', 'W', [])).rejects.toThrow('down');
  });

  it('changes one made from its version; nothing changed writes nothing, and what changed meanwhile comes back', async () => {
    mockAnswer = () => rows();
    expect(await Dashboards.change('s', 'd', 2, 'W', [])).toEqual({ ok: false, why: 'not_found' });
    mockAnswer = (sql) => (/^SELECT/.test(sql) ? rows(ROW) : undefined);
    expect(await Dashboards.change('s', 'd', 1, 'W', [])).toEqual({ ok: false, why: 'changed', value: expect.objectContaining({ version: 2 }) });
    mockSeen.length = 0;
    expect(await Dashboards.change('s', 'd', 2, 'Weekly', [{ id: 'a', kind: 'members' }])).toEqual({ ok: true, value: expect.objectContaining({ version: 2 }) });
    expect(mockSeen.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
    mockAnswer = (sql) => (/^SELECT/.test(sql) ? rows(ROW) : /^UPDATE/.test(sql) ? rows({ ...ROW, name: 'Daily', version: 3 }) : undefined);
    expect(await Dashboards.change('s', 'd', 2, 'Daily', [], 9)).toEqual({ ok: true, value: expect.objectContaining({ name: 'Daily', version: 3 }) });
    expect(mockSeen.find(([sql]) => sql.startsWith('UPDATE'))![1]).toEqual(['d', 's', 'Daily', '[]', 9]);
    // What it was is kept as its earlier version first, and the versions beyond twenty go after.
    const kept = mockSeen.findIndex(([sql]) => sql.startsWith('INSERT INTO dashboard_versions'));
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(mockSeen.findIndex(([sql]) => sql.startsWith('UPDATE')));
    expect(mockSeen[kept]![1]).toEqual(['s', 'd', 2, ROW.name, JSON.stringify(ROW.tiles), Number(ROW.updatedAt)]);
    expect(mockSeen.at(-1)).toEqual([expect.stringMatching(/^DELETE FROM dashboard_versions/), ['d', 2 - DASHBOARD_VERSIONS_KEPT]]);
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); return /^SELECT/.test(sql) ? rows(ROW) : undefined; };
    expect(await Dashboards.change('s', 'd', 2, 'Taken', [])).toEqual({ ok: false, why: 'name_taken' });
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw new Error('down'); return /^SELECT/.test(sql) ? rows(ROW) : undefined; };
    await expect(Dashboards.change('s', 'd', 2, 'X', [])).rejects.toThrow('down');
  });

  it('lists the earlier versions of one of this community, the newest first, and reads one as it was', async () => {
    mockAnswer = () => rows();
    expect(await Dashboards.versions('s', 'd')).toBeNull();
    expect(await Dashboards.version('s', 'd', 1)).toBeNull();
    mockAnswer = (sql) => (/FROM community_dashboards/.test(sql) && !/dashboard_versions/.test(sql)
      ? rows(ROW) : rows({ version: '1', name: 'Old', tiles: ROW.tiles, savedAt: '4' }));
    expect(await Dashboards.versions('s', 'd')).toEqual([{ version: 1, name: 'Old', tiles: 1, savedAt: 4 }]);
    expect(mockSeen.at(-1)![1]).toEqual(['d', 's', DASHBOARD_VERSIONS_KEPT]);
    // A tile this server no longer knows is left out, as for a dashboard.
    expect(await Dashboards.version('s', 'd', 1)).toEqual({ version: 1, name: 'Old', tiles: [{ id: 'a', kind: 'members' }], savedAt: 4 });
    expect(mockSeen.at(-1)![1]).toEqual(['d', 's', 1]);
  });

  it('removes one of this community only', async () => {
    mockAnswer = () => rows({ n: 1 });
    expect(await Dashboards.remove('s', 'd')).toBe(true);
    // The dashboard and its earlier versions go in one statement, those of this community only.
    expect(mockSeen.at(-1)![0]).toMatch(/^WITH gone AS \(DELETE FROM community_dashboards WHERE _id = \$1 AND "serverId" = \$2 RETURNING _id\)/);
    expect(mockSeen.at(-1)![0]).toContain('DELETE FROM dashboard_versions WHERE "dashboardId" IN (SELECT _id FROM gone) AND "serverId" = $2');
    expect(mockSeen.at(-1)![1]).toEqual(['d', 's']);
    mockAnswer = () => rows({ n: 0 });
    expect(await Dashboards.remove('s', 'x')).toBe(false);
    mockAnswer = () => rows();
    expect(await Dashboards.remove('s', 'x')).toBe(false);
  });
});
