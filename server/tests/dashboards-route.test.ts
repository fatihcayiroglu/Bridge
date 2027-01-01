// Who may put the dashboards of a community together, and what is refused before anything is written (D10-20-07).
import express from 'express';
import request from 'supertest';

const mockPerms = new Map<string, number>();
const mockDashboards = { list: jest.fn(), find: jest.fn(), create: jest.fn(), change: jest.fn(), remove: jest.fn(), versions: jest.fn(), version: jest.fn() };

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_q: unknown, _s: unknown, next: () => void) => next() } }));
jest.mock('../db/repositories', () => ({
  Members: { findOne: async (id: string, sid: string) => (id === 'stranger' || sid !== 's' ? null : { userId: id }) },
  Channels: { findByServer: async (sid: string) => (sid === 's' ? [{ _id: 'c1' }, { _id: 'c2' }] : []) },
}));
jest.mock('../db/repositories/DashboardRepository', () => ({ Dashboards: mockDashboards }));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return { ...real, resolvePermissions: async (id: string) => { if (id === 'broken') throw new Error('down'); return mockPerms.get(id) ?? real.PERMS.MANAGE_SERVER; } };
});

import dashboards from '../routes/dashboards';
import { PERMS } from '../lib/permissions';

const app = express();
app.use(express.json(), dashboards);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body);
};
const BOARD = { name: 'Weekly', tiles: [{ id: 'a', kind: 'members' }, { id: 't', kind: 'tasks', channelId: 'c1' }] };
const SAVED = { id: 'd', serverId: 's', ...BOARD, version: 1, createdAt: 1, updatedAt: 1 };

beforeEach(() => { jest.resetAllMocks(); mockPerms.clear(); });

it('is only for who may see the figures of the community', async () => {
  mockPerms.set('member', PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES);
  for (const who of ['stranger', 'member', 'broken']) {
    for (const [method, path, body] of [['get', '/s/dashboards'], ['post', '/s/dashboards', BOARD], ['put', '/s/dashboards/d', { ...BOARD, version: 1 }], ['delete', '/s/dashboards/d'], ['get', '/s/dashboards/d/versions'], ['get', '/s/dashboards/d/versions/1']] as const) {
      expect((await call(method, path, body as object | undefined, who)).status).toBe(403);
    }
  }
  expect((await call('get', '/other/dashboards')).status).toBe(403);
  for (const f of Object.values(mockDashboards)) expect(f).not.toHaveBeenCalled();
});

it('lists them, not to be kept by anybody in between', async () => {
  mockDashboards.list.mockResolvedValue([SAVED]);
  const res = await call('get', '/s/dashboards');
  expect(res.body).toEqual({ dashboards: [SAVED] });
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(mockDashboards.list).toHaveBeenCalledWith('s');
});

it('makes and changes one from what is sent, checked, with channels of this community only', async () => {
  mockDashboards.create.mockResolvedValue({ ok: true, value: SAVED });
  const made = await call('post', '/s/dashboards', { ...BOARD, name: ' Weekly ', extra: true });
  expect([made.status, made.body]).toEqual([201, SAVED]);
  expect(mockDashboards.create).toHaveBeenCalledWith('s', 'Weekly', BOARD.tiles);
  mockDashboards.change.mockResolvedValue({ ok: true, value: { ...SAVED, version: 2 } });
  expect((await call('put', '/s/dashboards/d', { ...BOARD, version: 1 })).body.version).toBe(2);
  expect(mockDashboards.change).toHaveBeenCalledWith('s', 'd', 1, 'Weekly', BOARD.tiles);
  const bad = [{}, { ...BOARD, name: '' }, { ...BOARD, tiles: [{ id: 'a', kind: 'script' }] }, { ...BOARD, tiles: [{ id: 't', kind: 'tasks', channelId: 'elsewhere' }] }, { name: 'x', tiles: 'all' }];
  for (const body of bad) {
    expect((await call('post', '/s/dashboards', body)).status).toBe(400);
    expect((await call('put', '/s/dashboards/d', { ...body, version: 1 })).status).toBe(400);
  }
  for (const version of [undefined, 0, '1', 1.5]) expect((await call('put', '/s/dashboards/d', { ...BOARD, version })).status).toBe(400);
  expect(mockDashboards.create).toHaveBeenCalledTimes(1);
  expect(mockDashboards.change).toHaveBeenCalledTimes(1);
  // No channel named: the channels are not even asked for.
  mockDashboards.create.mockResolvedValue({ ok: true, value: SAVED });
  expect((await call('post', '/s/dashboards', { name: 'Notes', tiles: [{ id: 'n', kind: 'note', text: 'Hi' }] })).status).toBe(201);
});

it('says why one was not kept', async () => {
  for (const [why, status, code] of [['full', 409, 'FULL'], ['name_taken', 409, 'NAME_TAKEN'], ['not_found', 404, undefined]] as const) {
    mockDashboards.create.mockResolvedValueOnce({ ok: false, why });
    const res = await call('post', '/s/dashboards', BOARD);
    expect([res.status, res.body.code]).toEqual([status, code]);
  }
  mockDashboards.change.mockResolvedValueOnce({ ok: false, why: 'changed', value: { ...SAVED, version: 3 } });
  const changed = await call('put', '/s/dashboards/d', { ...BOARD, version: 1 });
  expect([changed.status, changed.body.code, changed.body.current.version]).toEqual([409, 'CHANGED', 3]);
});

it('removes one, and says when there is none', async () => {
  mockDashboards.remove.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call('delete', '/s/dashboards/d')).body).toEqual({ ok: true });
  expect(mockDashboards.remove).toHaveBeenCalledWith('s', 'd');
  expect((await call('delete', '/s/dashboards/x')).status).toBe(404);
});

it('gives the earlier versions of one and one of them, not to be kept by anybody in between', async () => {
  const LIST = [{ version: 1, name: 'Weekly', tiles: 2, savedAt: 1 }];
  mockDashboards.versions.mockResolvedValue(LIST);
  const listed = await call('get', '/s/dashboards/d/versions');
  expect(listed.body).toEqual({ versions: LIST });
  expect(listed.headers['cache-control']).toBe('private, no-store');
  expect(mockDashboards.versions).toHaveBeenCalledWith('s', 'd');
  const ONE = { version: 1, name: 'Weekly', tiles: BOARD.tiles, savedAt: 1 };
  mockDashboards.version.mockResolvedValue(ONE);
  const one = await call('get', '/s/dashboards/d/versions/1');
  expect(one.body).toEqual(ONE);
  expect(one.headers['cache-control']).toBe('private, no-store');
  expect(mockDashboards.version).toHaveBeenCalledWith('s', 'd', 1);
});

it('says when there is no such dashboard or version, and asks nothing for a version that cannot be', async () => {
  mockDashboards.versions.mockResolvedValue(null);
  expect((await call('get', '/s/dashboards/d/versions')).status).toBe(404);
  mockDashboards.version.mockResolvedValue(null);
  expect((await call('get', '/s/dashboards/d/versions/4')).status).toBe(404);
  mockDashboards.version.mockClear();
  for (const bad of ['0', '-2', 'x', '1.5']) expect((await call('get', `/s/dashboards/d/versions/${bad}`)).status).toBe(404);
  expect(mockDashboards.version).not.toHaveBeenCalled();
});
