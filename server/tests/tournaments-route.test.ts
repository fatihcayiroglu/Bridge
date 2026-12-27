// What the route of the tournaments lets through to the database. The tables: pg-integration/game-tournaments.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockT = { listOf: jest.fn(), create: jest.fn(), remove: jest.fn(), start: jest.fn(), join: jest.fn(), leave: jest.fn() };
let mockOn = true;
jest.mock('../middleware/auth', () => ({ authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: 'x' }; next(); } }));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_q: unknown, _s: unknown, next: () => void) => next() } }));
jest.mock('../db/repositories', () => ({ get Tournaments() { return mockT; }, Members: { findOne: async (id: string) => (id === 'stranger' ? null : {}) } }));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return { ...real, resolvePermissions: async (id: string) => (id === 'boss' ? real.PERMS.MANAGE_SERVER : 0) };
});
jest.mock('../socket/handlers/social-world', () => ({ socialWorldEnabled: () => mockOn }));

import routes from '../routes/serverTournaments';
import { DUELS } from '../lib/social-world/game-host';

const told = jest.fn();
const app = express().use(express.json(), routes);
const call = (who: string, method: 'get' | 'post' | 'delete', path = '', body?: object) => request(app)[method](`/s/tournaments${path}`).set('x-as', who).send(body);
const NEW = { name: ' Winter\n cup ', game: 'mini-golf', places: 8 };
beforeEach(() => {
  jest.resetAllMocks();
  mockOn = true;
  app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => told(room, event, payload) }) });
});
afterEach(() => { expect(DUELS).toHaveLength(8); });

it('managers make, start and remove; everybody else only takes part', async () => {
  for (const f of [mockT.create, mockT.start, mockT.join, mockT.leave]) f.mockResolvedValue({ id: 't' });
  mockT.remove.mockResolvedValueOnce(true).mockResolvedValue(false);
  const managed = [['post', '', NEW], ['post', '/t/start', undefined], ['delete', '/t', undefined], ['delete', '/t/players/ben', undefined]] as const;
  for (const [method, path, body] of managed) for (const who of ['anna', 'stranger']) expect((await call(who, method, path, body)).status).toBe(403);
  expect((await call('stranger', 'post', '/t/players')).status).toBe(403);
  expect(told).not.toHaveBeenCalled();
  expect((await Promise.all(managed.map(([method, path, body]) => call('boss', method, path, body)))).map((r) => r.status)).toEqual([201, 200, 200, 200]);
  expect(mockT.create).toHaveBeenCalledWith('s', 'boss', { name: 'Winter  cup', game: 'mini-golf', places: 8 });
  expect((await call('boss', 'delete', '/t')).status).toBe(404);
  expect((await call('anna', 'post', '/t/players')).status).toBe(200);
  expect((await call('anna', 'delete', '/t/players/anna')).status).toBe(200);
  expect(mockT.leave.mock.calls).toEqual([['s', 't', 'ben'], ['s', 't', 'anna']]);
  expect(told).toHaveBeenCalledTimes(6);
  expect(told).toHaveBeenLastCalledWith('server:s', 'tournaments:changed', { serverId: 's' });
});

it('refuses what cannot be a tournament', async () => {
  for (const body of [undefined, {}, { ...NEW, name: 5 }, { ...NEW, name: '\n' }, { ...NEW, name: 'x'.repeat(61) }, { ...NEW, game: 'escape-room' }, { ...NEW, game: 'hide-and-seek' }, { ...NEW, places: 7 }]) {
    expect((await call('boss', 'post', '', body)).status).toBe(400);
  }
  expect(mockT.create).not.toHaveBeenCalled();
});

it('says why something was not done, and tells nobody', async () => {
  for (const [why, status, code] of [['not_found', 404, 'NOT_FOUND'], ['full', 409, 'FULL'], ['started', 409, 'STARTED'], ['not_started', 409, 'NOT_STARTED'], ['too_few', 409, 'TOO_FEW']] as const) {
    mockT.start.mockResolvedValue(why);
    const r = await call('boss', 'post', '/t/start');
    expect([r.status, r.body.code]).toEqual([status, code]);
  }
  expect(told).not.toHaveBeenCalled();
});

it('shows them to members, and nothing at all while the games are off', async () => {
  mockT.listOf.mockResolvedValue([]);
  expect((await call('anna', 'get')).body).toEqual({ tournaments: [], manages: false });
  expect((await call('boss', 'get')).body.manages).toBe(true);
  app.set('io', undefined);
  mockT.join.mockResolvedValue({ id: 't' });
  expect((await call('anna', 'post', '/t/players')).status).toBe(200);
  mockOn = false;
  for (const [method, path] of [['get', ''], ['post', ''], ['post', '/t/start'], ['post', '/t/players'], ['delete', '/t'], ['delete', '/t/players/anna']] as const) expect((await call('boss', method, path)).status).toBe(404);
});
