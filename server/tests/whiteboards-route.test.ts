// Who may see, save, rename and remove a channel's whiteboards, and what is refused before anything is written (D10-11-07).
import express from 'express';
import request from 'supertest';

const mockPerms = new Map<string, number>();
const mockBoards = { list: jest.fn(), find: jest.fn(), create: jest.fn(), change: jest.fn(), remove: jest.fn(), versions: jest.fn(), version: jest.fn() };

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_q: unknown, _s: unknown, next: () => void) => next() } }));
jest.mock('../db/repositories', () => ({
  Members: { findOne: async (id: string, sid: string) => (id === 'stranger' || sid !== 's' ? null : { userId: id }) },
  Channels: { findById: async (cid: string) => (cid === 'c' ? { _id: 'c', serverId: 's' } : cid === 'c2' ? { _id: 'c2', serverId: 'other' } : null) },
}));
jest.mock('../db/repositories/WhiteboardRepository', () => ({ Whiteboards: mockBoards }));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return {
    ...real,
    resolvePermissions: async (id: string) => {
      if (id === 'broken') throw new Error('down');
      return mockPerms.get(id) ?? (real.PERMS.VIEW_CHANNELS | real.PERMS.READ_HISTORY | real.PERMS.SEND_MESSAGES);
    },
  };
});

import routes from '../routes/whiteboards';
import { PERMS } from '../lib/permissions';

const app = express();
app.use(express.json(), routes);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body);
};
const STROKE = { tool: 'pen', color: '#000000', size: 2, opacity: 1, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] };
const BOARD = { id: 'b', channelId: 'c', title: 'Plan', strokeCount: 1, version: 1, createdBy: 'anna', createdAt: 1, updatedAt: 1, strokes: [STROKE] };
const READER = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY;

beforeEach(() => { jest.resetAllMocks(); mockPerms.clear(); });

it('is closed to who may not read the channel, and to channels of another community', async () => {
  mockPerms.set('blind', PERMS.VIEW_CHANNELS);
  for (const who of ['stranger', 'blind', 'broken']) {
    for (const [method, path, body] of [
      ['get', '/c/whiteboards'], ['get', '/c/whiteboards/b'], ['get', '/c/whiteboards/b/svg'], ['get', '/c/whiteboards/b/versions'], ['get', '/c/whiteboards/b/versions/1'],
      ['post', '/c/whiteboards', { title: 'x', strokes: [] }], ['put', '/c/whiteboards/b', { title: 'x', version: 1 }], ['delete', '/c/whiteboards/b'],
    ] as const) {
      expect((await call(method, path, body as object | undefined, who)).status).toBe(403);
    }
  }
  expect((await call('get', '/c2/whiteboards')).status).toBe(403);
  expect((await call('get', '/nope/whiteboards')).status).toBe(404);
  for (const f of Object.values(mockBoards)) expect(f).not.toHaveBeenCalled();
});

it('lists the boards and says what the caller may do', async () => {
  mockBoards.list.mockResolvedValue([{ ...BOARD, strokes: undefined }]);
  mockPerms.set('reader', READER);
  const res = await call('get', '/c/whiteboards', undefined, 'reader');
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(res.body.may).toEqual({ save: false, manage: false });
  expect(mockBoards.list).toHaveBeenCalledWith('c');
});

it('shows one board, and sends its picture as a file that cannot run', async () => {
  mockBoards.find.mockResolvedValue(BOARD);
  expect((await call('get', '/c/whiteboards/b')).body.strokes).toEqual([STROKE]);
  const svg = await request(app).get('/c/whiteboards/b/svg').set('x-as', 'anna').buffer(true)
    .parse((r, done) => { let text = ''; r.setEncoding('utf8'); r.on('data', (c: string) => { text += c; }); r.on('end', () => done(null, text)); });
  expect(svg.status).toBe(200);
  expect(svg.headers['content-type']).toMatch(/^image\/svg\+xml/);
  expect(svg.headers['content-disposition']).toBe('attachment; filename="whiteboard.svg"');
  expect(svg.headers['content-security-policy']).toContain('sandbox');
  expect(svg.body).toContain('<polyline points="1,2 3,4"');
  mockBoards.find.mockResolvedValue(null);
  expect((await call('get', '/c/whiteboards/x')).status).toBe(404);
  expect((await call('get', '/c/whiteboards/x/svg')).status).toBe(404);
});

it('saves a board for who may write, with only what the strokes look like', async () => {
  mockBoards.create.mockResolvedValue({ ok: true, value: BOARD });
  const res = await call('post', '/c/whiteboards', { title: ' Plan ', strokes: [{ ...STROKE, userId: 'bob', displayName: 'Bob' }] });
  expect(res.status).toBe(201);
  expect(mockBoards.create).toHaveBeenCalledWith('c', 'Plan', [STROKE], 'anna');
  mockPerms.set('reader', READER);
  expect((await call('post', '/c/whiteboards', { title: 'x', strokes: [] }, 'reader')).status).toBe(403);
  for (const body of [{ title: '', strokes: [] }, { title: 'x' }, { title: 'x', strokes: [{ ...STROKE, tool: 'laser' }] }]) {
    expect((await call('post', '/c/whiteboards', body)).status).toBe(400);
  }
  mockBoards.create.mockResolvedValue({ ok: false, why: 'full' });
  expect((await call('post', '/c/whiteboards', { title: 'x', strokes: [] })).body.code).toBe('FULL');
});

it('lets who saved a board, or who manages messages, rename, redraw or remove it', async () => {
  mockBoards.find.mockResolvedValue(BOARD);
  mockBoards.change.mockResolvedValue({ ok: true, value: { ...BOARD, title: 'New', version: 2 } });
  mockBoards.remove.mockResolvedValue(true);
  expect((await call('put', '/c/whiteboards/b', { title: 'New', version: 1 })).status).toBe(200);
  expect(mockBoards.change).toHaveBeenLastCalledWith('c', 'b', 1, 'New', null);
  expect((await call('put', '/c/whiteboards/b', { title: 'New', version: 1, strokes: [STROKE] })).status).toBe(200);
  expect(mockBoards.change).toHaveBeenLastCalledWith('c', 'b', 1, 'New', [STROKE]);

  // Somebody else who may only write cannot.
  expect((await call('put', '/c/whiteboards/b', { title: 'Mine', version: 1 }, 'bob')).status).toBe(403);
  expect((await call('delete', '/c/whiteboards/b', undefined, 'bob')).status).toBe(403);
  // A moderator can.
  mockPerms.set('mod', READER | PERMS.MANAGE_MESSAGES);
  expect((await call('delete', '/c/whiteboards/b', undefined, 'mod')).status).toBe(200);
  expect(mockBoards.remove).toHaveBeenCalledWith('c', 'b');
});

it('refuses a change without its version or with bad strokes, and says when it changed meanwhile', async () => {
  mockBoards.find.mockResolvedValue(BOARD);
  for (const body of [{ title: 'x' }, { title: 'x', version: 0 }, { title: '', version: 1 }, { title: 'x', version: 1, strokes: [{ ...STROKE, size: 0 }] }]) {
    expect((await call('put', '/c/whiteboards/b', body)).status).toBe(400);
  }
  expect(mockBoards.change).not.toHaveBeenCalled();
  mockBoards.change.mockResolvedValue({ ok: false, why: 'changed', value: { ...BOARD, version: 3 } });
  const res = await call('put', '/c/whiteboards/b', { title: 'x', version: 1 });
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ code: 'CHANGED', current: { version: 3 } });
  mockBoards.find.mockResolvedValue(null);
  expect((await call('delete', '/c/whiteboards/b')).status).toBe(404);
});

it('gives who may read the channel the earlier versions of a board and one of them, not to be kept by anybody in between', async () => {
  mockPerms.set('reader', READER);
  const LIST = [{ version: 1, title: 'Plan', strokeCount: 1, savedAt: 1 }];
  mockBoards.versions.mockResolvedValue(LIST);
  const listed = await call('get', '/c/whiteboards/b/versions', undefined, 'reader');
  expect(listed.body).toEqual({ versions: LIST });
  expect(listed.headers['cache-control']).toBe('private, no-store');
  expect(mockBoards.versions).toHaveBeenCalledWith('c', 'b');
  const ONE = { version: 1, title: 'Plan', strokes: [STROKE], savedAt: 1 };
  mockBoards.version.mockResolvedValue(ONE);
  const one = await call('get', '/c/whiteboards/b/versions/1', undefined, 'reader');
  expect(one.body).toEqual(ONE);
  expect(one.headers['cache-control']).toBe('private, no-store');
  expect(mockBoards.version).toHaveBeenCalledWith('c', 'b', 1);
});

it('says when there is no such board or version, and asks nothing for a version that cannot be', async () => {
  mockBoards.versions.mockResolvedValue(null);
  expect((await call('get', '/c/whiteboards/b/versions')).status).toBe(404);
  mockBoards.version.mockResolvedValue(null);
  expect((await call('get', '/c/whiteboards/b/versions/7')).status).toBe(404);
  mockBoards.version.mockClear();
  for (const bad of ['0', '-3', 'x', '2.5']) expect((await call('get', `/c/whiteboards/b/versions/${bad}`)).status).toBe(404);
  expect(mockBoards.version).not.toHaveBeenCalled();
});
