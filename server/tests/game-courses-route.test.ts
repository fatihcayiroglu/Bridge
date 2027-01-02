// The game-course HTTP contract is also exercised without PostgreSQL, so the regular CI gate
// checks every permission, validation and outcome branch. The real persistence and concurrency
// contracts remain in pg-integration/game-courses.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockCourses = {
  list: jest.fn(), find: jest.fn(), create: jest.fn(), change: jest.fn(),
  remove: jest.fn(), versions: jest.fn(), version: jest.fn(),
};
const mockMember = jest.fn();
const mockPermissions = jest.fn();
const mockAudit = jest.fn();
let mockEnabled = true;

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, res: express.Response, next: () => void) => {
    const id = req.headers['x-as'];
    if (!id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    req.user = { id, username: id };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: { write: () => (_req: unknown, _res: unknown, next: () => void) => next() },
}));
jest.mock('../db/postgres/pool', () => ({ pool: { query: jest.fn() } }));
jest.mock('../db/repositories', () => ({
  Members: { findOne: (...args: unknown[]) => mockMember(...args) },
  Auth: { insertAuditLog: (...args: unknown[]) => mockAudit(...args) },
}));
jest.mock('../db/repositories/GameCourseRepository', () => ({
  ...jest.requireActual('../db/repositories/GameCourseRepository'),
  get GameCourses() { return mockCourses; },
}));
jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  resolvePermissions: (...args: unknown[]) => mockPermissions(...args),
}));
jest.mock('../socket/handlers/social-world', () => ({ socialWorldEnabled: () => mockEnabled }));

import router from '../routes/gameCourses';
import { PERMS } from '../lib/permissions';

const app = express();
app.use(express.json(), router);
const path = '/community/game-courses';
const golf = { name: 'Harbour', holes: [{
  name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
  walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }],
}] };
const platform = (x: number, top: number, kind = 'plain') => ({ x, z: -2, w: 4, d: 4, top, move: null, kind });
const parkour = { game: 'parkour-party', name: 'Roofs',
  platforms: [platform(-4, 0, 'checkpoint'), platform(3, 1), platform(9, 1.5, 'finish')] };
const kart = { game: 'mini-kart-racing', name: 'Loop', points: [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] };
const floor = { game: 'last-one-standing', name: 'Square', rows: Array.from({ length: 10 }, () => '#'.repeat(10)) };
const maze = { game: 'hide-and-seek', name: 'Yard', pieces: [{ kind: 'seeker', x: 20, z: 10 }, { kind: 'hiders', x: 20, z: 23 }, { kind: 'wall', x: 2, z: 20, w: 4, d: 0.5 }] };
const pitch = { game: 'mini-football', name: 'Yard', pitch: [20, 12, 3] };
const court = { game: 'dodgeball-arena', name: 'Gym', court: [16, 12, 1] };
const kept = { id: 'course', serverId: 'community', game: 'mini-golf', name: 'Harbour', version: 1, holes: golf.holes };
type Method = 'get' | 'post' | 'put' | 'delete';
const call = (method: Method, suffix = '', body?: unknown, who = 'manager') => {
  const r = request(app)[method](path + suffix);
  if (who) r.set('x-as', who);
  return body === undefined ? r : r.send(body as object);
};
const writes = [
  ['post', '', golf], ['put', '/course', { ...golf, version: 1 }], ['delete', '/course', undefined],
] as const;
const endpoints = [
  ['get', '', undefined], ['get', '/course', undefined], ['get', '/course/versions', undefined],
  ['get', '/course/versions/1', undefined], ...writes,
] as const;

beforeEach(() => {
  jest.resetAllMocks();
  mockEnabled = true;
  mockMember.mockImplementation((id: string) => Promise.resolve(id === 'outsider' ? null : { userId: id }));
  mockPermissions.mockImplementation((id: string) => Promise.resolve(id === 'manager' ? PERMS.MANAGE_SERVER : 0));
  mockAudit.mockResolvedValue(undefined);
});

const noPersistence = () => {
  for (const fn of Object.values(mockCourses)) expect(fn).not.toHaveBeenCalled();
  expect(mockAudit).not.toHaveBeenCalled();
};

describe('course access', () => {
  it.each(endpoints)('%s %s is gated before querying courses', async (method, suffix, body) => {
    expect((await call(method, suffix, body, '')).status).toBe(401);
    expect((await call(method, suffix, body, 'outsider')).status).toBe(403);
    mockEnabled = false;
    const disabled = await call(method, suffix, body);
    expect(disabled.status).toBe(404);
    expect(disabled.headers['cache-control']).toBe('private, no-store');
    noPersistence();
  });

  it.each(writes)('%s %s requires management permission, even if permission lookup fails', async (method, suffix, body) => {
    expect((await call(method, suffix, body, 'reader')).status).toBe(403);
    mockPermissions.mockRejectedValueOnce(new Error('permission service unavailable'));
    expect((await call(method, suffix, body)).status).toBe(403);
    noPersistence();
  });

  it('lists only the requested community and game, declaring the effective right to edit', async () => {
    mockCourses.list.mockResolvedValue([{ id: 'course' }]);
    expect((await call('get', '', undefined, 'reader')).body).toEqual({
      game: 'mini-golf', courses: [{ id: 'course' }], may: { change: false },
    });
    expect(mockCourses.list).toHaveBeenLastCalledWith('community', 'mini-golf');
    expect((await call('get', '?game=parkour-party')).body).toEqual({
      game: 'parkour-party', courses: [{ id: 'course' }], may: { change: true },
    });
    expect(mockCourses.list).toHaveBeenLastCalledWith('community', 'parkour-party');
    expect((await call('get', '?game=mini-kart-racing')).body.game).toBe('mini-kart-racing');
    expect(mockCourses.list).toHaveBeenLastCalledWith('community', 'mini-kart-racing');
    expect((await call('get', '?game=last-one-standing')).body.game).toBe('last-one-standing');
    expect(mockCourses.list).toHaveBeenLastCalledWith('community', 'last-one-standing');
    expect((await call('get', '?game=hide-and-seek')).body.game).toBe('hide-and-seek');
    expect(mockCourses.list).toHaveBeenLastCalledWith('community', 'hide-and-seek');
    expect((await call('get', '?game=mini-football')).body.game).toBe('mini-football');
    expect((await call('get', '?game=dodgeball-arena')).body.game).toBe('dodgeball-arena');
    expect(mockPermissions).toHaveBeenLastCalledWith('manager', 'community', null);
    mockPermissions.mockRejectedValueOnce(new Error('down'));
    expect((await call('get')).body.may).toEqual({ change: false });
    mockCourses.list.mockClear();
    expect((await call('get', '?game=other')).status).toBe(400);
    expect((await call('get', '?game=mini-golf&game=parkour-party')).status).toBe(400);
    expect(mockCourses.list).not.toHaveBeenCalled();
  });
});

describe('course creation and editing', () => {
  it.each([
    undefined, [], {}, { game: 'other', name: 'x', holes: golf.holes },
    { game: null, name: 'x', holes: golf.holes }, { ...golf, extra: true },
    { name: 'missing', platforms: parkour.platforms }, { name: 'bad', holes: [] },
    { ...golf, holes: [{ ...golf.holes[0], walls: [{ x: 0, z: 6, w: 18, d: 1 }] }] },
    { ...parkour, platforms: [platform(-4, 0, 'checkpoint'), platform(40, 2, 'finish')] },
    { ...kart, points: kart.points.slice(0, 3) }, { ...kart, points: [...kart.points.slice(0, 3), { x: 0, z: 4 }] },
    { name: 'Loop', points: kart.points }, { ...kart, platforms: parkour.platforms },
  ])('refuses a malformed or unreachable course before writing (%p)', async (body) => {
    const res = await call('post', '', body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID');
    noPersistence();
  });

  it('creates valid courses with their own shape and an audit in the originating community', async () => {
    mockCourses.create.mockResolvedValue({ ok: true, value: kept });
    expect((await call('post', '', { ...golf, name: '  Harbour  ' })).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', {
      game: 'mini-golf', name: 'Harbour', layout: expect.arrayContaining([expect.objectContaining({ name: 'Dog Leg', par: 3 })]),
    }, 'manager');
    expect(mockAudit).toHaveBeenLastCalledWith(expect.objectContaining({
      serverId: 'community', actorId: 'manager', actorName: 'manager', action: 'GAME_COURSE_CREATED',
      targetId: 'course', extra: { game: 'mini-golf', name: 'Harbour', parts: 1 },
    }));
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'parkour-party', name: 'Roofs' } });
    expect((await call('post', '', parkour)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', {
      game: 'parkour-party', name: 'Roofs', layout: parkour.platforms,
    }, 'manager');
    expect(mockAudit).toHaveBeenLastCalledWith(expect.objectContaining({
      extra: { game: 'parkour-party', name: 'Roofs', parts: 3 },
    }));
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'mini-kart-racing', name: 'Loop' } });
    expect((await call('post', '', kart)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', { game: 'mini-kart-racing', name: 'Loop', layout: kart.points }, 'manager');
    expect(mockAudit).toHaveBeenLastCalledWith(expect.objectContaining({ extra: { game: 'mini-kart-racing', name: 'Loop', parts: 4 } }));
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'last-one-standing', name: 'Square' } });
    expect((await call('post', '', floor)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', { game: 'last-one-standing', name: 'Square', layout: floor.rows }, 'manager');
    expect(mockAudit).toHaveBeenLastCalledWith(expect.objectContaining({ extra: { game: 'last-one-standing', name: 'Square', parts: 10 } }));
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'hide-and-seek', name: 'Yard' } });
    expect((await call('post', '', maze)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', { game: 'hide-and-seek', name: 'Yard', layout: maze.pieces }, 'manager');
    expect(mockAudit).toHaveBeenLastCalledWith(expect.objectContaining({ extra: { game: 'hide-and-seek', name: 'Yard', parts: 3 } }));
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'mini-football', name: 'Yard' } });
    expect((await call('post', '', pitch)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', { game: 'mini-football', name: 'Yard', layout: pitch.pitch }, 'manager');
    mockCourses.create.mockResolvedValue({ ok: true, value: { ...kept, game: 'dodgeball-arena', name: 'Gym' } });
    expect((await call('post', '', court)).status).toBe(201);
    expect(mockCourses.create).toHaveBeenLastCalledWith('community', { game: 'dodgeball-arena', name: 'Gym', layout: court.court }, 'manager');
    for (const bad of [{ ...court, court: [24, 12, 6] }, { ...court, court: [16, 12] }, { ...court, pitch: [20, 12, 3] }]) {
      expect((await call('post', '', bad)).body.code).toBe('INVALID');
    }
    for (const bad of [{ ...pitch, pitch: [20, 12, 9] }, { ...pitch, pitch: { length: 20 } }, { ...pitch, rows: [] }]) {
      expect((await call('post', '', bad)).body.code).toBe('INVALID');
    }
    for (const bad of [{ ...maze, pieces: maze.pieces.slice(1) }, { ...maze, walls: [] }, { ...maze, rows: floor.rows }]) {
      expect((await call('post', '', bad)).body.code).toBe('INVALID');
    }
    for (const bad of [{ ...floor, rows: floor.rows.slice(1) }, { ...floor, rows: [...floor.rows.slice(0, 9), '##########x'] }, { ...floor, points: kart.points }, { name: 'Square', rows: floor.rows }]) {
      expect((await call('post', '', bad)).body.code).toBe('INVALID');
    }
  });

  it.each([['full', 'FULL'], ['name_taken', 'NAME_TAKEN']])('maps a repository %s refusal without auditing', async (why, code) => {
    mockCourses.create.mockResolvedValue({ ok: false, why });
    expect((await call('post', '', golf)).body.code).toBe(code);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])('refuses invalid optimistic version %p', async (version) => {
    expect((await call('put', '/course', { ...golf, version })).status).toBe(400);
    expect(mockCourses.change).not.toHaveBeenCalled();
  });

  it('does not write invalid edits; reports stale, missing and unchanged edits without a false audit', async () => {
    expect((await call('put', '/course', { name: 'x', holes: [], version: 1 })).status).toBe(400);
    expect(mockCourses.change).not.toHaveBeenCalled();
    mockCourses.change.mockResolvedValueOnce({ ok: false, why: 'changed', value: kept });
    const stale = await call('put', '/course', { ...golf, version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'CHANGED', current: kept });
    mockCourses.change.mockResolvedValueOnce({ ok: false, why: 'not_found' });
    expect((await call('put', '/course', { ...golf, version: 1 })).status).toBe(404);
    mockCourses.change.mockResolvedValueOnce({ ok: true, value: kept });
    expect((await call('put', '/course', { ...golf, version: 1 })).status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
    mockCourses.change.mockResolvedValueOnce({ ok: true, value: { ...kept, version: 2 } });
    expect((await call('put', '/course', { ...golf, version: 1 })).body.version).toBe(2);
    expect(mockCourses.change).toHaveBeenLastCalledWith('community', 'course', 1,
      expect.objectContaining({ game: 'mini-golf', name: 'Harbour' }), 'manager');
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'community', action: 'GAME_COURSE_CHANGED', targetId: 'course',
      extra: { game: 'mini-golf', name: 'Harbour', parts: 1, version: 2 },
    }));
  });
});

describe('course reads and removal', () => {
  it('passes the community and course ID to every read and refuses absent rows', async () => {
    mockCourses.find.mockResolvedValueOnce(null).mockResolvedValueOnce(kept);
    expect((await call('get', '/course')).status).toBe(404);
    expect((await call('get', '/course')).body).toEqual(kept);
    expect(mockCourses.find).toHaveBeenLastCalledWith('community', 'course');
    mockCourses.versions.mockResolvedValueOnce(null).mockResolvedValueOnce([{ version: 1 }]);
    expect((await call('get', '/course/versions')).status).toBe(404);
    expect((await call('get', '/course/versions')).body).toEqual({ versions: [{ version: 1 }] });
    expect(mockCourses.versions).toHaveBeenLastCalledWith('community', 'course');
    for (const invalid of ['a', '0', '-1', '1.5', '9007199254740992']) {
      expect((await call('get', '/course/versions/' + invalid)).status).toBe(404);
    }
    expect(mockCourses.version).not.toHaveBeenCalled();
    mockCourses.version.mockResolvedValueOnce(null).mockResolvedValueOnce({ version: 1, name: 'Harbour' });
    expect((await call('get', '/course/versions/1')).status).toBe(404);
    expect((await call('get', '/course/versions/1')).body).toEqual({ version: 1, name: 'Harbour' });
    expect(mockCourses.version).toHaveBeenLastCalledWith('community', 'course', 1);
  });

  it('audits only an actual removal in the originating community', async () => {
    mockCourses.remove.mockResolvedValueOnce(null).mockResolvedValueOnce({ name: 'Harbour', game: 'mini-golf' });
    expect((await call('delete', '/course')).status).toBe(404);
    expect(mockAudit).not.toHaveBeenCalled();
    expect((await call('delete', '/course')).body).toEqual({ ok: true });
    expect(mockCourses.remove).toHaveBeenLastCalledWith('community', 'course');
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'community', action: 'GAME_COURSE_REMOVED', targetId: 'course',
      extra: { name: 'Harbour', game: 'mini-golf' },
    }));
  });
});
