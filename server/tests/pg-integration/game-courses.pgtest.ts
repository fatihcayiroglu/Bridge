// Courses a community builds for Mini Golf and Parkour Party (migration 147, D10-20-02) over their real routes, rights
// and tables: seen by every member, built by whoever may manage the community, refused where a cup or a finish cannot be
// reached, one change at a time, kept with their earlier versions, in the audit log, and gone with the community.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: routes } = require('../../routes/gameCourses');
const { Servers } = require('../../db/repositories');
const { GameCourses, COURSES_MAX, COURSE_VERSIONS_KEPT } = require('../../db/repositories/GameCourseRepository');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-gc-';
const [S, S2] = [`${P}s`, `${P}s2`];

const hole = (change: object = {}) => ({
  name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
  walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }], ...change,
});
const COURSE = { name: 'Harbour', holes: [hole(), hole({ name: 'Second', par: 2 })] };
const plat = (x: number, top: number, kind = 'plain', move: object | null = null) => ({ x, z: -2, w: 4, d: 4, top, move, kind });
const SQUARE = { game: 'mini-kart-racing', name: 'Harbour', points: [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] };
const ROOFS = { game: 'parkour-party', name: 'Harbour', platforms: [
  plat(-4, 0, 'checkpoint'), plat(3, 1), plat(9, 1.5, 'plain', { axis: 'z', amp: 2, period: 4 }), plat(15, 2, 'finish'),
] };

RUN('Mini Golf courses of a community', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const before = process.env.SOCIAL_WORLD_ENABLED;
  const clean = async () => {
    await q('DELETE FROM audit_logs WHERE "serverId" LIKE $1', [`${P}%`]).catch(() => undefined);
    await q('DELETE FROM game_courses WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const call = (who: string, method: 'get' | 'post' | 'put' | 'delete', path = '', body: object = {}, server = S) =>
    request(app)[method](`/servers/${server}/game-courses${path}`).set('x-as', P + who).send(body);

  beforeAll(async () => {
    process.env.SOCIAL_WORLD_ENABLED = 'true';
    await db._initSchema();
    app.use(express.json());
    app.use('/servers', routes);
  });
  beforeEach(async () => {
    await clean();
    for (const id of ['owner', 'anna', 'outside']) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [P + id]);
    for (const s of [S, S2]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [s, `${P}owner`]);
    for (const who of ['owner', 'anna']) for (const s of [S, S2]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [P + who, s]);
  });
  afterAll(async () => {
    await clean();
    if (before === undefined) delete process.env.SOCIAL_WORLD_ENABLED; else process.env.SOCIAL_WORLD_ENABLED = before;
    await db._pool.end();
  });

  test('every member sees them; only a manager draws them, and each change is in the audit log', async () => {
    const made = (await call('owner', 'post', '', { ...COURSE, name: '  Harbour  ' }).expect(201)).body;
    expect(made).toMatchObject({ name: 'Harbour', version: 1, serverId: S });
    expect(made.holes.map((h: { name: string }) => h.name)).toEqual(['Dog Leg', 'Second']);
    const list = (await call('anna', 'get').expect(200)).body;
    expect(list).toEqual({ game: 'mini-golf', courses: [{ id: made.id, name: 'Harbour', holes: 2, pars: 5, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    expect(made.game).toBe('mini-golf');
    expect((await call('owner', 'get').expect(200)).body.may).toEqual({ change: true });
    expect((await call('anna', 'get', `/${made.id}`).expect(200)).body.holes[1].par).toBe(2);
    await call('anna', 'post', '', COURSE).expect(403);
    await call('anna', 'put', `/${made.id}`, { ...COURSE, version: 1 }).expect(403);
    await call('anna', 'delete', `/${made.id}`).expect(403);
    await call('outside', 'get').expect(403);
    await call('outside', 'get', `/${made.id}`).expect(403);
    // Not another community's.
    await call('owner', 'get', `/${made.id}`, {}, S2).expect(404);
    await call('owner', 'delete', `/${made.id}`, {}, S2).expect(404);
    await call('owner', 'put', `/${made.id}`, { ...COURSE, name: 'Bay', version: 1 }).expect(200);
    await call('owner', 'delete', `/${made.id}`).expect(200);
    await call('owner', 'delete', `/${made.id}`).expect(404);
    const audit = await q('SELECT action, "targetId", "actorId" FROM audit_logs WHERE "serverId" = $1 ORDER BY "createdAt", action', [S]);
    expect(audit.map((a) => a.action).sort()).toEqual(['GAME_COURSE_CHANGED', 'GAME_COURSE_CREATED', 'GAME_COURSE_REMOVED']);
    expect(new Set(audit.map((a) => a.targetId))).toEqual(new Set([made.id]));
  });

  test('a course whose cup cannot be reached, or that is not one, is refused and never kept', async () => {
    for (const bad of [
      { ...COURSE, holes: [hole({ walls: [{ x: 0, z: 6, w: 18, d: 1 }] })] },
      { ...COURSE, holes: [] },
      { ...COURSE, holes: Array.from({ length: 10 }, () => hole()) },
      { ...COURSE, holes: [hole({ par: 9 })] },
      { name: '', holes: [hole()] },
      { ...COURSE, extra: true },
    ]) expect((await call('owner', 'post', '', bad).expect(400)).body.code).toBe('INVALID');
    expect(await q('SELECT 1 FROM game_courses WHERE "serverId" = $1', [S])).toEqual([]);
    // What the database holds is read again: a row changed by hand into one that cannot be played is not shown.
    const made = (await call('owner', 'post', '', COURSE).expect(201)).body;
    await q('UPDATE game_courses SET layout = $2::jsonb WHERE _id = $1', [made.id, JSON.stringify([hole({ walls: [{ x: 0, z: 6, w: 18, d: 1 }] })])]);
    expect((await call('owner', 'get').expect(200)).body.courses).toEqual([]);
    await call('owner', 'get', `/${made.id}`).expect(404);
    expect(await GameCourses.find(S, made.id)).toBeNull();
  });

  test('a name is the community’s once; changes go from their version and keep the course as it was', async () => {
    const made = (await call('owner', 'post', '', COURSE).expect(201)).body;
    expect((await call('owner', 'post', '', { ...COURSE, name: 'HARBOUR' }).expect(409)).body.code).toBe('NAME_TAKEN');
    await call('owner', 'post', '', COURSE, S2).expect(201);
    const changed = (await call('owner', 'put', `/${made.id}`, { name: 'Bay', holes: [hole()], version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ name: 'Bay', version: 2 });
    const late = (await call('owner', 'put', `/${made.id}`, { ...COURSE, version: 1 }).expect(409)).body;
    expect(late).toMatchObject({ code: 'CHANGED', current: { name: 'Bay', version: 2 } });
    // The same course again is no change.
    expect((await call('owner', 'put', `/${made.id}`, { name: 'Bay', holes: [hole()], version: 2 }).expect(200)).body.version).toBe(2);
    const { versions } = (await call('anna', 'get', `/${made.id}/versions`).expect(200)).body;
    expect(versions).toEqual([{ version: 1, name: 'Harbour', parts: 2, holes: 2, savedAt: made.updatedAt }]);
    const earlier = (await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body;
    expect(earlier).toMatchObject({ name: 'Harbour', version: 1 });
    expect(earlier.holes).toHaveLength(2);
    await call('anna', 'get', `/${made.id}/versions/2`).expect(404);
    await call('anna', 'get', `/${made.id}/versions/x`).expect(404);
    await call('owner', 'get', `/${made.id}/versions`, {}, S2).expect(404);
    // Brought back by keeping it again.
    expect((await call('owner', 'put', `/${made.id}`, { name: earlier.name, holes: earlier.holes, version: 2 }).expect(200)).body)
      .toMatchObject({ name: 'Harbour', version: 3 });
  });

  test('Parkour Party courses: built and listed apart from Mini Golf, refused where a finish cannot be reached', async () => {
    const golf = (await call('owner', 'post', '', COURSE).expect(201)).body;
    // The same name is the community's once for each game.
    const made = (await call('owner', 'post', '', ROOFS).expect(201)).body;
    expect(made).toMatchObject({ game: 'parkour-party', name: 'Harbour', version: 1 });
    expect(made.platforms[2]).toEqual(plat(9, 1.5, 'plain', { axis: 'z', amp: 2, period: 4 }));
    expect((await call('owner', 'post', '', ROOFS).expect(409)).body.code).toBe('NAME_TAKEN');
    const list = (await call('anna', 'get', '?game=parkour-party').expect(200)).body;
    expect(list).toEqual({ game: 'parkour-party', courses: [{ id: made.id, name: 'Harbour', platforms: 4, checkpoints: 1, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    expect((await call('anna', 'get').expect(200)).body.courses.map((c: { id: string }) => c.id)).toEqual([golf.id]);
    expect((await call('anna', 'get', '?game=escape-room').expect(400)).body.code).toBe('INVALID');
    for (const bad of [
      { ...ROOFS, platforms: [plat(-4, 0, 'checkpoint'), plat(5, 1), plat(40, 1, 'finish')] },   // too far to jump
      { ...ROOFS, platforms: [plat(-4, 0, 'checkpoint'), plat(5, 4, 'finish')] },               // too high to climb
      { ...ROOFS, platforms: [plat(-4, 0), plat(5, 1, 'finish')] },                             // no start
      { ...ROOFS, game: 'escape-room' }, { ...ROOFS, holes: COURSE.holes }, { name: 'Roofs', platforms: ROOFS.platforms },
    ]) expect((await call('owner', 'post', '', bad).expect(400)).body.code).toBe('INVALID');
    // A course keeps its game: a Mini Golf body does not reach it.
    await call('owner', 'put', `/${made.id}`, { ...COURSE, version: 1 }).expect(404);
    const changed = (await call('owner', 'put', `/${made.id}`, { ...ROOFS, name: 'Roofs', version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'parkour-party', name: 'Roofs', version: 2 });
    const { versions } = (await call('anna', 'get', `/${made.id}/versions`).expect(200)).body;
    expect(versions).toEqual([{ version: 1, name: 'Harbour', parts: 4, platforms: 4, savedAt: made.updatedAt }]);
    const earlier = (await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body;
    expect(earlier).toMatchObject({ game: 'parkour-party', name: 'Harbour', version: 1 });
    expect(earlier.platforms).toHaveLength(4);
    const audit = await q('SELECT action, extra FROM audit_logs WHERE "serverId" = $1 AND "targetId" = $2', [S, made.id]);
    expect(audit.map((a) => a.action).sort()).toEqual(['GAME_COURSE_CHANGED', 'GAME_COURSE_CREATED']);
  });

  test('Mini Kart Racing tracks: built and listed apart from the other games, refused where a stretch cannot be raced', async () => {
    const roofs = (await call('owner', 'post', '', ROOFS).expect(201)).body;
    const made = (await call('owner', 'post', '', SQUARE).expect(201)).body;
    expect(made).toMatchObject({ game: 'mini-kart-racing', name: 'Harbour', version: 1, points: SQUARE.points });
    const list = (await call('anna', 'get', '?game=mini-kart-racing').expect(200)).body;
    expect(list).toEqual({ game: 'mini-kart-racing', courses: [{ id: made.id, name: 'Harbour', points: 4, lap: 140, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    expect((await call('anna', 'get', '?game=parkour-party').expect(200)).body.courses.map((c: { id: string }) => c.id)).toEqual([roofs.id]);
    const pts = (...p: Array<[number, number]>) => ({ ...SQUARE, points: p.map(([x, z]) => ({ x, z })) });
    for (const bad of [
      pts([0, 0], [40, 0], [20, 30]),                                        // three corners
      pts([0, 0], [40, 0], [40, 10], [10, 10], [10, 40], [-20, 40], [-20, 0]), // stretches too near
      pts([0, 0], [40, 0], [10, 12], [0, 40], [-20, 20]),                    // a turn too sharp
      pts([0, 0], [40, 0], [40, 30], [0, 30], [-10, 6]),                     // no room for the grid
      { ...SQUARE, platforms: ROOFS.platforms }, { name: 'Loop', points: SQUARE.points },
    ]) expect((await call('owner', 'post', '', bad).expect(400)).body.code).toBe('INVALID');
    await call('owner', 'put', `/${made.id}`, { ...ROOFS, version: 1 }).expect(404);
    const changed = (await call('owner', 'put', `/${made.id}`, { ...pts([0, 0], [50, 0], [50, 30], [0, 30]), name: 'Longer', version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'mini-kart-racing', name: 'Longer', version: 2 });
    const { versions } = (await call('anna', 'get', `/${made.id}/versions`).expect(200)).body;
    expect(versions).toEqual([{ version: 1, name: 'Harbour', parts: 4, points: 4, savedAt: made.updatedAt }]);
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body.points).toEqual(SQUARE.points);
    // The database refuses a game that has no courses.
    await expect(q('INSERT INTO game_courses (_id, "serverId", game, name, layout, "createdAt", "updatedAt") VALUES ($1, $2, \'escape-room\', \'x\', \'[1]\'::jsonb, 1, 1)', [`${P}bad`, S])).rejects.toThrow();
  });

  test('Last One Standing floors: built and listed apart from the other games, refused where a tile cannot be run to', async () => {
    const rows = (gap: (i: number, j: number) => boolean = () => false, side = 12) =>
      Array.from({ length: side }, (_, j) => Array.from({ length: side }, (_, i) => (gap(i, j) ? '.' : '#')).join(''));
    const CROSS = { game: 'last-one-standing', name: 'Crossroads', rows: rows((i, j) => (i < 4 || i > 7) && (j < 4 || j > 7)) };
    const made = (await call('owner', 'post', '', CROSS).expect(201)).body;
    expect(made).toMatchObject({ game: 'last-one-standing', name: 'Crossroads', version: 1, rows: CROSS.rows });
    const list = (await call('anna', 'get', '?game=last-one-standing').expect(200)).body;
    expect(list).toEqual({ game: 'last-one-standing', courses: [{ id: made.id, name: 'Crossroads', side: 12, tiles: 80, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    expect((await call('anna', 'get', '?game=mini-kart-racing').expect(200)).body.courses.map((c: { id: string }) => c.id)).not.toContain(made.id);
    for (const bad of [
      { ...CROSS, rows: rows(() => false, 9) },                           // too small
      { ...CROSS, rows: rows((_, j) => j % 2 === 1, 10) },                // tiles cut apart
      { ...CROSS, rows: rows((_, j) => j > 3, 12) },                      // under fifty tiles
      { ...CROSS, rows: [...CROSS.rows.slice(1), '##########x#'] },        // not a tile or a gap
      { ...CROSS, points: SQUARE.points }, { name: 'Crossroads', rows: CROSS.rows },
    ]) expect((await call('owner', 'post', '', bad).expect(400)).body.code).toBe('INVALID');
    const changed = (await call('owner', 'put', `/${made.id}`, { ...CROSS, rows: rows(), name: 'Plain', version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'last-one-standing', name: 'Plain', version: 2 });
    const { versions } = (await call('anna', 'get', `/${made.id}/versions`).expect(200)).body;
    expect(versions).toEqual([{ version: 1, name: 'Crossroads', parts: 12, rows: 12, savedAt: made.updatedAt }]);
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body.rows).toEqual(CROSS.rows);
  });

  test('Hide & Seek mazes: built and listed apart from the other games, refused where the hiders cannot be walked to', async () => {
    const wall = (x: number, z: number, w: number, d: number) => ({ kind: 'wall', x, z, w, d });
    const YARD = { game: 'hide-and-seek', name: 'Yard', pieces: [{ kind: 'seeker', x: 4, z: 4 }, { kind: 'hiders', x: 20, z: 36 }, wall(8, 8, 24, 1), wall(14, 15, 12, 10)] };
    const made = (await call('owner', 'post', '', YARD).expect(201)).body;
    expect(made).toMatchObject({ game: 'hide-and-seek', name: 'Yard', version: 1, pieces: YARD.pieces });
    const list = (await call('anna', 'get', '?game=hide-and-seek').expect(200)).body;
    expect(list).toEqual({ game: 'hide-and-seek', courses: [{ id: made.id, name: 'Yard', walls: 2, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    const with_ = (...more: object[]) => ({ ...YARD, pieces: [...YARD.pieces.slice(0, 2), ...more] });
    for (const bad of [
      with_(wall(0, 16, 40, 1)),                                   // the garden cut in two
      with_(wall(3, 3, 2, 2)),                                     // a wall on the seeker
      with_(wall(21, 35, 1, 1)),                                   // a wall where the hiders start
      with_(wall(39, 0, 2, 2)),                                    // a wall outside the garden
      { ...YARD, pieces: YARD.pieces.slice(1) },                   // no seeker
      { ...YARD, rows: ['#'] }, { name: 'Yard', pieces: YARD.pieces },
    ]) expect((await call('owner', 'post', '', bad).expect(400)).body.code).toBe('INVALID');
    const changed = (await call('owner', 'put', `/${made.id}`, { ...with_(), name: 'Open', version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'hide-and-seek', name: 'Open', version: 2, pieces: YARD.pieces.slice(0, 2) });
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body.pieces).toEqual(YARD.pieces);
  });

  test('Mini Football pitches: built and listed apart from the other games, refused out of their measures', async () => {
    const YARD = { game: 'mini-football', name: 'Yard', pitch: [20, 12, 3] };
    const made = (await call('owner', 'post', '', YARD).expect(201)).body;
    expect(made).toMatchObject({ game: 'mini-football', name: 'Yard', version: 1, pitch: [20, 12, 3] });
    const list = (await call('anna', 'get', '?game=mini-football').expect(200)).body;
    expect(list).toEqual({ game: 'mini-football', courses: [{ id: made.id, name: 'Yard', length: 20, width: 12, goal: 3, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    for (const bad of [[19, 12, 3], [20, 31, 3], [20, 12, 9], [20, 12], ['20', 12, 3]]) {
      expect((await call('owner', 'post', '', { ...YARD, pitch: bad }).expect(400)).body.code).toBe('INVALID');
    }
    const changed = (await call('owner', 'put', `/${made.id}`, { ...YARD, pitch: [50, 30, 10], version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'mini-football', version: 2, pitch: [50, 30, 10] });
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body.pitch).toEqual([20, 12, 3]);
  });

  test('Dodgeball Arena courts: built and listed apart from the other games, refused out of their measures', async () => {
    const GYM = { game: 'dodgeball-arena', name: 'Gym', court: [16, 12, 1] };
    const made = (await call('owner', 'post', '', GYM).expect(201)).body;
    expect(made).toMatchObject({ game: 'dodgeball-arena', name: 'Gym', version: 1, court: [16, 12, 1] });
    const list = (await call('anna', 'get', '?game=dodgeball-arena').expect(200)).body;
    expect(list).toEqual({ game: 'dodgeball-arena', courses: [{ id: made.id, name: 'Gym', length: 16, width: 12, balls: 1, version: 1, updatedAt: made.updatedAt }], may: { change: false } });
    expect((await call('anna', 'get', '?game=mini-football').expect(200)).body.courses).toEqual([]);
    for (const bad of [[15, 12, 1], [16, 25, 1], [24, 12, 6], [24, 12, 2.5], [16, 12], ['16', 12, 1]]) {
      expect((await call('owner', 'post', '', { ...GYM, court: bad }).expect(400)).body.code).toBe('INVALID');
    }
    const changed = (await call('owner', 'put', `/${made.id}`, { ...GYM, court: [40, 24, 9], version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ game: 'dodgeball-arena', version: 2, court: [40, 24, 9] });
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body.court).toEqual([16, 12, 1]);
  });

  test('so many earlier versions; so many courses, even when made at once; they go with the community', async () => {
    const made = (await call('owner', 'post', '', COURSE).expect(201)).body;
    let version = 1;
    for (let i = 0; i < COURSE_VERSIONS_KEPT + 3; i++) {
      version = (await call('owner', 'put', `/${made.id}`, { name: `Take ${i}`, holes: [hole()], version }).expect(200)).body.version;
    }
    const { versions } = (await call('owner', 'get', `/${made.id}/versions`).expect(200)).body;
    expect(versions).toHaveLength(COURSE_VERSIONS_KEPT);
    expect(versions[0].version).toBe(version - 1);
    expect(await q('SELECT 1 FROM game_course_versions WHERE "courseId" = $1', [made.id])).toHaveLength(COURSE_VERSIONS_KEPT);
    const answers = await Promise.all(Array.from({ length: COURSES_MAX + 3 }, (_, i) =>
      call('owner', 'post', '', { ...COURSE, name: `Course ${i}` })));
    expect(answers.filter((a) => a.status === 201)).toHaveLength(COURSES_MAX - 1);
    expect(answers.filter((a) => a.status === 409).every((a) => a.body.code === 'FULL')).toBe(true);
    expect(await Servers.deleteGraphAtomic(S)).toBe('deleted');
    expect(await q('SELECT 1 FROM game_courses WHERE "serverId" = $1', [S])).toEqual([]);
    expect(await q('SELECT 1 FROM game_course_versions WHERE "courseId" = $1', [made.id])).toEqual([]);
  });
});
