// Dashboards of a community over their real routes, rights and table (migration 141, D10-20-07).
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({ limits: { write: () => (_req: unknown, _res: unknown, next: () => void) => next() } }));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: routes } = require('../../routes/dashboards');
const { Servers } = require('../../db/repositories');
const { DASHBOARDS_MAX } = require('../../lib/dashboards');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-dash-';
const [S, S2, C, OTHER_C] = [`${P}s`, `${P}s2`, `${P}c`, `${P}c2`];

RUN('dashboards of a community', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM community_dashboards WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM channels WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const call = (who: string, method: 'get' | 'post' | 'put' | 'delete', path = '', body: object = {}, server = S) =>
    request(app)[method](`/servers/${server}/dashboards${path}`).set('x-as', P + who).send(body);
  const BOARD = { name: 'Weekly', tiles: [{ id: 'm', kind: 'members' }, { id: 'g', kind: 'growth', days: 7 }, { id: 't', kind: 'tasks', channelId: C }, { id: 'n', kind: 'note', text: 'Look here first' }] };

  beforeAll(async () => {
    await db._initSchema();
    app.use(express.json());
    app.use('/servers', routes);
  });
  beforeEach(async () => {
    await clean();
    for (const id of ['owner', 'anna', 'outside']) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [P + id]);
    for (const s of [S, S2]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [s, `${P}owner`]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [C, S]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [OTHER_C, S2]);
    for (const who of ['owner', 'anna']) for (const s of [S, S2]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [P + who, s]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('managers put them together; members and strangers see none of them', async () => {
    const made = (await call('owner', 'post', '', BOARD).expect(201)).body;
    expect(made).toMatchObject({ name: 'Weekly', version: 1, tiles: BOARD.tiles });
    for (const who of ['anna', 'outside']) {
      await call(who, 'get').expect(403);
      await call(who, 'post', '', BOARD).expect(403);
      await call(who, 'delete', `/${made.id}`).expect(403);
    }
    expect((await call('owner', 'get').expect(200)).body.dashboards).toEqual([made]);
    // Not of another community, not with its channels.
    expect((await call('owner', 'get', '', {}, S2).expect(200)).body.dashboards).toEqual([]);
    await call('owner', 'delete', `/${made.id}`, {}, S2).expect(404);
    await call('owner', 'post', '', { ...BOARD, tiles: [{ id: 't', kind: 'tasks', channelId: OTHER_C }] }).expect(400);
    const [row] = await q('SELECT * FROM community_dashboards WHERE _id = $1', [made.id]);
    expect(Object.keys(row!).sort()).toEqual(['_id', 'createdAt', 'name', 'serverId', 'tiles', 'updatedAt', 'version']);
  });

  test('a name is the community’s once, whatever its case; changes go from the version they were made from', async () => {
    const made = (await call('owner', 'post', '', BOARD).expect(201)).body;
    expect((await call('owner', 'post', '', { ...BOARD, name: 'WEEKLY' }).expect(409)).body.code).toBe('NAME_TAKEN');
    await call('owner', 'post', '', { ...BOARD, tiles: [] }, S2).expect(201);
    const changed = (await call('owner', 'put', `/${made.id}`, { name: 'Daily', tiles: [], version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ name: 'Daily', tiles: [], version: 2 });
    const late = (await call('owner', 'put', `/${made.id}`, { ...BOARD, version: 1 }).expect(409)).body;
    expect(late).toMatchObject({ code: 'CHANGED', current: { name: 'Daily', version: 2 } });
    const other = (await call('owner', 'post', '', { name: 'Other', tiles: [] }).expect(201)).body;
    expect((await call('owner', 'put', `/${other.id}`, { name: 'daily', tiles: [], version: 1 }).expect(409)).body.code).toBe('NAME_TAKEN');
    await call('owner', 'delete', `/${made.id}`).expect(200);
    await call('owner', 'delete', `/${made.id}`).expect(404);
  });

  test('so many for a community, even when made at once; they go with the community', async () => {
    const all = await Promise.all(Array.from({ length: DASHBOARDS_MAX + 3 }, (_, i) => call('owner', 'post', '', { name: `D${i}`, tiles: [] })));
    expect(all.filter((r) => r.status === 201)).toHaveLength(DASHBOARDS_MAX);
    expect(all.filter((r) => r.body.code === 'FULL')).toHaveLength(3);
    await call('owner', 'post', '', { ...BOARD, tiles: [] }, S2).expect(201);
    expect(await Servers.deleteGraphAtomic(S)).toBe('deleted');
    expect(await q('SELECT "serverId" FROM community_dashboards WHERE "serverId" LIKE $1', [`${P}%`])).toEqual([{ serverId: S2 }]);
    // The database refuses what the routes would: a name too long and too many tiles.
    await expect(q('INSERT INTO community_dashboards (_id, "serverId", name, tiles, "createdAt", "updatedAt") VALUES ($1, $2, $3, \'[]\'::jsonb, 1, 1)', [`${P}x`, S2, 'x'.repeat(61)])).rejects.toThrow();
    await expect(q('INSERT INTO community_dashboards (_id, "serverId", name, tiles, "createdAt", "updatedAt") VALUES ($1, $2, \'y\', $3::jsonb, 1, 1)', [`${P}y`, S2, JSON.stringify(Array(25).fill({}))])).rejects.toThrow();
  });
});
