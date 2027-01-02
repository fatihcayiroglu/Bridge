// The real repository is driven with scripted database replies. Check that its scoping,
// parsing, transaction decisions and error mapping stand independently of the live PG gate.
const mockQuery = jest.fn();
const mockTx = jest.fn();
const mockRelease = jest.fn();
const mockConnect = jest.fn();
jest.mock('../db/postgres/pool', () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args), connect: () => mockConnect() },
}));

import { builtOf, GameCourses, COURSES_MAX, COURSE_VERSIONS_KEPT } from '../db/repositories/GameCourseRepository';

const hole = {
  name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
  walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }],
};
const platform = (x: number, top: number, kind = 'plain') => ({ x, z: -2, w: 4, d: 4, top, move: null, kind });
const platforms = [platform(-4, 0, 'checkpoint'), platform(3, 1), platform(9, 1.5, 'finish')];
const golf = builtOf('mini-golf', 'Harbour', [hole])!;
const parkour = builtOf('parkour-party', 'Roofs', platforms)!;
const row = { _id: 'c1', serverId: 's1', game: 'mini-golf', name: golf.name, layout: golf.layout,
  version: 1, updatedBy: 'owner', createdAt: 10, updatedAt: 20 };
const roofRow = { ...row, _id: 'c2', game: 'parkour-party', name: parkour.name, layout: parkour.layout };
const badRow = { ...row, layout: [] };
const kept = { id: 'c1', serverId: 's1', game: 'mini-golf', name: 'Harbour', holes: golf.layout, version: 1, createdAt: 10, updatedAt: 20 };
const rows = (...records: object[]) => ({ rows: records });

beforeEach(() => {
  jest.resetAllMocks();
  mockConnect.mockResolvedValue({ query: mockTx, release: mockRelease });
  mockTx.mockResolvedValue(rows());
  mockQuery.mockResolvedValue(rows());
});

describe('course decoding and isolation', () => {
  it('uses the actual game readers, rejecting unreachable or malformed data', () => {
    expect(golf).toMatchObject({ game: 'mini-golf', name: 'Harbour', layout: [expect.objectContaining({ par: 3 })] });
    expect(parkour).toEqual({ game: 'parkour-party', name: 'Roofs', layout: platforms });
    expect(builtOf('mini-golf', '', [hole])).toBeNull();
    expect(builtOf('mini-golf', 'Harbour', [])).toBeNull();
    expect(builtOf('parkour-party', 'Roofs', [platform(0, 0), platform(30, 0, 'finish')])).toBeNull();
    const corners = [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }];
    expect(builtOf('mini-kart-racing', ' Loop ', corners)).toEqual({ game: 'mini-kart-racing', name: 'Loop', layout: corners });
    expect(builtOf('mini-kart-racing', 'Loop', corners.slice(0, 3))).toBeNull();
    const full = Array.from({ length: 10 }, () => '#'.repeat(10));
    expect(builtOf('last-one-standing', ' Square ', full)).toEqual({ game: 'last-one-standing', name: 'Square', layout: full });
    expect(builtOf('last-one-standing', 'Square', full.slice(1))).toBeNull();
    expect(builtOf('last-one-standing', 'Split', [...full.slice(0, 5), '.'.repeat(10), ...full.slice(6)])).toBeNull();
  });

  it('reads a maze from its pieces in any order and lists it with its walls', async () => {
    const pieces = [{ kind: 'wall', x: 2, z: 20, w: 4, d: 0.5 }, { kind: 'hiders', x: 20, z: 23 }, { kind: 'seeker', x: 20, z: 10 }];
    const kept = [pieces[2], pieces[1], pieces[0]];
    expect(builtOf('hide-and-seek', ' Yard ', pieces)).toEqual({ game: 'hide-and-seek', name: 'Yard', layout: kept });
    expect(builtOf('hide-and-seek', 'Yard', pieces.slice(0, 2))).toBeNull();
    expect(builtOf('hide-and-seek', 'Yard', [...kept, { kind: 'wall', x: 0, z: 16, w: 40, d: 1 }])).toBeNull();
    mockQuery.mockResolvedValueOnce(rows({ ...row, _id: 'c7', game: 'hide-and-seek', name: 'Yard', layout: kept }, { ...row, _id: 'c8', game: 'hide-and-seek', layout: kept.slice(1) }));
    expect(await GameCourses.list('s3', 'hide-and-seek')).toEqual([{ id: 'c7', name: 'Yard', walls: 1, version: 1, updatedAt: 20 }]);
  });

  it('reads a pitch from its measures and lists it with them', async () => {
    expect(builtOf('mini-football', ' Yard ', [20, 12, 3])).toEqual({ game: 'mini-football', name: 'Yard', layout: [20, 12, 3] });
    expect(builtOf('mini-football', 'Yard', [20, 12, 9])).toBeNull();
    expect(builtOf('mini-football', 'Yard', [20, 12])).toBeNull();
    mockQuery.mockResolvedValueOnce(rows({ ...row, _id: 'c9', game: 'mini-football', name: 'Yard', layout: [20, 12, 3] }, { ...row, _id: 'c10', game: 'mini-football', layout: [60, 12, 3] }));
    expect(await GameCourses.list('s3', 'mini-football')).toEqual([{ id: 'c9', name: 'Yard', length: 20, width: 12, goal: 3, version: 1, updatedAt: 20 }]);
  });

  it('reads a court from its measures and balls and lists it with them', async () => {
    expect(builtOf('dodgeball-arena', ' Gym ', [16, 12, 1])).toEqual({ game: 'dodgeball-arena', name: 'Gym', layout: [16, 12, 1] });
    expect(builtOf('dodgeball-arena', 'Gym', [24, 12, 6])).toBeNull();
    expect(builtOf('dodgeball-arena', 'Gym', [24, 12, 2.5])).toBeNull();
    mockQuery.mockResolvedValueOnce(rows({ ...row, _id: 'c11', game: 'dodgeball-arena', name: 'Gym', layout: [16, 12, 1] }, { ...row, _id: 'c12', game: 'dodgeball-arena', layout: [16, 12, 0] }));
    expect(await GameCourses.list('s3', 'dodgeball-arena')).toEqual([{ id: 'c11', name: 'Gym', length: 16, width: 12, balls: 1, version: 1, updatedAt: 20 }]);
  });

  it('lists a floor with its side and its tiles', async () => {
    const floor = ['....######', ...Array.from({ length: 9 }, () => '#'.repeat(10))];
    mockQuery.mockResolvedValueOnce(rows({ ...row, _id: 'c5', game: 'last-one-standing', name: 'Corner', layout: floor }, { ...row, _id: 'c6', game: 'last-one-standing', layout: floor.slice(1) }));
    expect(await GameCourses.list('s3', 'last-one-standing')).toEqual([{ id: 'c5', name: 'Corner', side: 10, tiles: 96, version: 1, updatedAt: 20 }]);
  });

  it('lists a track with its corners and the length of its lap, to the nearest unit', async () => {
    const corners = [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30.4 }, { x: 0, z: 30.4 }];
    mockQuery.mockResolvedValueOnce(rows({ ...row, _id: 'c3', game: 'mini-kart-racing', name: 'Loop', layout: corners }, { ...row, _id: 'c4', game: 'mini-kart-racing', layout: corners.slice(1) }));
    expect(await GameCourses.list('s3', 'mini-kart-racing')).toEqual([{ id: 'c3', name: 'Loop', points: 4, lap: 141, version: 1, updatedAt: 20 }]);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('WHERE "serverId" = $1 AND game = $2'), ['s3', 'mini-kart-racing']);
  });

  it('lists only valid rows, with separate kinds and parameterized community scope', async () => {
    mockQuery.mockResolvedValueOnce(rows(row, badRow));
    expect(await GameCourses.list('s1')).toEqual([{ id: 'c1', name: 'Harbour', holes: 1, pars: 3, version: 1, updatedAt: 20 }]);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('WHERE "serverId" = $1 AND game = $2'), ['s1', 'mini-golf']);
    mockQuery.mockResolvedValueOnce(rows(roofRow, { ...roofRow, layout: [] }));
    expect(await GameCourses.list('s2', 'parkour-party')).toEqual([{ id: 'c2', name: 'Roofs', platforms: 3, checkpoints: 1, version: 1, updatedAt: 20 }]);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('WHERE "serverId" = $1 AND game = $2'), ['s2', 'parkour-party']);
  });

  it('returns a scoped course or null for missing, unknown-kind or corrupt rows', async () => {
    mockQuery.mockResolvedValueOnce(rows(row));
    expect(await GameCourses.find('s1', 'c1')).toEqual(kept);
    for (const response of [rows(), rows({ ...row, game: 'other' }), rows(badRow)]) {
      mockQuery.mockResolvedValueOnce(response);
      expect(await GameCourses.find('s1', 'c1')).toBeNull();
      expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('WHERE _id = $1 AND "serverId" = $2'), ['c1', 's1']);
    }
  });

  it('lists valid versions only and confines historical reads to the requested community', async () => {
    mockQuery.mockResolvedValueOnce(rows());
    expect(await GameCourses.versions('s1', 'c1')).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    mockQuery.mockResolvedValueOnce(rows(row)).mockResolvedValueOnce(rows(
      { name: 'Harbour', layout: golf.layout, version: 1, savedAt: 15 },
      { name: 'broken', layout: [], version: 0, savedAt: 10 },
    ));
    expect(await GameCourses.versions('s1', 'c1')).toEqual([{ name: 'Harbour', version: 1, parts: 1, holes: 1, savedAt: 15 }]);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('ORDER BY version DESC LIMIT $2'), ['c1', COURSE_VERSIONS_KEPT]);
    mockQuery.mockResolvedValueOnce(rows({ name: 'Roofs', layout: parkour.layout, game: 'parkour-party', savedAt: 15 }));
    expect(await GameCourses.version('s1', 'c2', 1)).toEqual({ game: 'parkour-party', name: 'Roofs', platforms, version: 1, savedAt: 15 });
    for (const response of [rows(), rows({ ...row, game: 'other' }), rows(badRow)]) {
      mockQuery.mockResolvedValueOnce(response);
      expect(await GameCourses.version('s1', 'c1', 1)).toBeNull();
      expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('c."serverId" = $2 AND v.version = $3'), ['c1', 's1', 1]);
    }
  });

  it('cannot remove a course outside the community', async () => {
    expect(await GameCourses.remove('s2', 'c1')).toBeNull();
    mockQuery.mockResolvedValueOnce(rows(row));
    expect(await GameCourses.remove('s1', 'c1')).toEqual({ name: 'Harbour', game: 'mini-golf' });
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('WHERE _id = $1 AND "serverId" = $2'), ['c1', 's1']);
  });
});

describe('transaction decisions', () => {
  it('locks the community, enforces its per-game limit and does not insert when full', async () => {
    mockTx.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows({ n: COURSES_MAX }));
    expect(await GameCourses.create('s1', golf, 'owner', 20)).toEqual({ ok: false, why: 'full' });
    expect(mockTx.mock.calls).toEqual([
      ['BEGIN'], [expect.stringContaining('pg_advisory_xact_lock'), ['s1']],
      [expect.stringContaining('WHERE "serverId" = $1 AND game = $2'), ['s1', 'mini-golf']], ['COMMIT'],
    ]);
    expect(mockRelease).toHaveBeenCalledWith(undefined);
  });

  it('inserts canonical data in the requested game and commits the result', async () => {
    mockTx.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows({ n: 0 })).mockResolvedValueOnce(rows(roofRow));
    expect(await GameCourses.create('s1', parkour, 'owner', 20)).toMatchObject({
      ok: true, value: { id: 'c2', serverId: 's1', game: 'parkour-party', name: 'Roofs', platforms, version: 1 },
    });
    expect(mockTx).toHaveBeenNthCalledWith(4, expect.stringContaining('INSERT INTO game_courses'),
      [expect.any(String), 's1', 'parkour-party', 'Roofs', JSON.stringify(platforms), 'owner', 20]);
    expect(mockTx).toHaveBeenLastCalledWith('COMMIT');
  });

  it('does not edit a missing, stale or unchanged course', async () => {
    for (const [result, from, expected] of [
      [rows(), 1, { ok: false, why: 'not_found' }],
      [rows(row), 2, { ok: false, why: 'changed', value: kept }],
      [rows(row), 1, { ok: true, value: kept }],
    ] as const) {
      mockTx.mockClear();
      mockTx.mockResolvedValueOnce(rows()).mockResolvedValueOnce(result);
      expect(await GameCourses.change('s1', 'c1', from, golf, 'owner', 25)).toEqual(expected);
      expect(mockTx.mock.calls).toEqual([
        ['BEGIN'], [expect.stringContaining('WHERE _id = $1 AND "serverId" = $2 AND game = $3 FOR UPDATE'), ['c1', 's1', 'mini-golf']],
        ['COMMIT'],
      ]);
    }
  });

  it.each([false, true])('saves the previous version and prunes history atomically (corrupt previous row: %p)', async (corrupt) => {
    const old = corrupt ? { ...badRow, updatedBy: null } : row;
    const next = { ...row, name: 'Bay', version: 2, updatedAt: 25 };
    const edited = { ...golf, name: 'Bay' };
    mockTx.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows(old)).mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows(next)).mockResolvedValueOnce(rows());
    expect(await GameCourses.change('s1', 'c1', 1, edited, 'owner', 25)).toEqual({
      ok: true, value: { ...kept, name: 'Bay', version: 2, updatedAt: 25 },
    });
    expect(mockTx).toHaveBeenNthCalledWith(3, expect.stringContaining('INSERT INTO game_course_versions'),
      ['c1', 1, 'Harbour', JSON.stringify(old.layout), old.updatedBy, 20]);
    expect(mockTx).toHaveBeenNthCalledWith(4, expect.stringContaining('WHERE _id = $1 AND "serverId" = $2'),
      ['c1', 's1', 'Bay', JSON.stringify(golf.layout), 'owner', 25]);
    expect(mockTx).toHaveBeenNthCalledWith(5, expect.stringContaining('DELETE FROM game_course_versions'), ['c1', 1 - COURSE_VERSIONS_KEPT]);
    expect(mockTx).toHaveBeenLastCalledWith('COMMIT');
  });

  it.each(['create', 'change'] as const)('rolls back and maps only the uniqueness error for %s', async (kind) => {
    const invoke = () => kind === 'create' ? GameCourses.create('s1', golf, 'owner') : GameCourses.change('s1', 'c1', 1, golf, 'owner');
    const duplicate = Object.assign(new Error('duplicate'), { code: '23505' });
    mockTx.mockResolvedValueOnce(rows()).mockRejectedValueOnce(duplicate);
    expect(await invoke()).toEqual({ ok: false, why: 'name_taken' });
    expect(mockTx).toHaveBeenLastCalledWith('ROLLBACK');
    mockTx.mockResolvedValueOnce(rows()).mockRejectedValueOnce(new Error('database down'));
    await expect(invoke()).rejects.toThrow('database down');
    expect(mockTx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(mockRelease).toHaveBeenCalledTimes(2);
  });
});
