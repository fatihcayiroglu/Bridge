// Whiteboards a channel keeps, over their real routes, rights and table (migration 143, D10-11-07).
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({ limits: { write: () => (_req: unknown, _res: unknown, next: () => void) => next() } }));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: routes } = require('../../routes/whiteboards');
const { Servers } = require('../../db/repositories');
const { BOARDS_PER_CHANNEL_MAX } = require('../../lib/whiteboards');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-wb-';
const [S, S2, C, C2, OTHER_C] = [`${P}s`, `${P}s2`, `${P}c`, `${P}c2`, `${P}oc`];

RUN('whiteboards of a channel', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM channel_whiteboards WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM channels WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const call = (who: string, method: 'get' | 'post' | 'put' | 'delete', path = '', body: object = {}, channel = C) =>
    request(app)[method](`/channels/${channel}/whiteboards${path}`).set('x-as', P + who).send(body);
  const STROKE = { tool: 'pen', color: '#123456', size: 3, opacity: 1, points: [{ x: 1, y: 1 }, { x: 4, y: 5 }] };
  const BOARD = { title: 'Plan', strokes: [STROKE, { tool: 'text', color: '#000', size: 2, points: [{ x: 2, y: 2 }], text: 'Hi' }] };

  beforeAll(async () => {
    await db._initSchema();
    app.use(express.json());
    app.use('/channels', routes);
  });
  beforeEach(async () => {
    await clean();
    for (const id of ['owner', 'anna', 'outside']) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [P + id]);
    for (const s of [S, S2]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [s, `${P}owner`]);
    for (const [c, s] of [[C, S], [C2, S], [OTHER_C, S2]]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'v\', \'voice\', 1)', [c, s]);
    for (const who of ['owner', 'anna']) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [P + who, S]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('saved boards keep what was drawn and nobody who drew it; strangers see none of them', async () => {
    const made = (await call('owner', 'post', '', BOARD).expect(201)).body;
    expect(made).toMatchObject({ title: 'Plan', version: 1, strokeCount: 2, createdBy: `${P}owner` });
    expect(made.strokes[1]).toEqual({ tool: 'text', color: '#000', size: 2, opacity: 1, points: [{ x: 2, y: 2 }], text: 'Hi' });
    const list = (await call('anna', 'get').expect(200)).body;
    expect(list.boards).toEqual([{ id: made.id, channelId: C, title: 'Plan', strokeCount: 2, version: 1, createdBy: `${P}owner`, createdAt: made.createdAt, updatedAt: made.updatedAt }]);
    expect((await call('anna', 'get', `/${made.id}`).expect(200)).body.strokes).toEqual(made.strokes);
    await call('outside', 'get').expect(403);
    await call('outside', 'get', `/${made.id}`).expect(403);
    // Not through another channel, nor one of another community.
    expect((await call('owner', 'get', '', {}, C2).expect(200)).body.boards).toEqual([]);
    await call('owner', 'get', `/${made.id}`, {}, C2).expect(404);
    await call('owner', 'get', '', {}, OTHER_C).expect(403);
    const [row] = await q('SELECT * FROM channel_whiteboards WHERE _id = $1', [made.id]);
    expect(Object.keys(row!).sort()).toEqual(['_id', 'channelId', 'createdAt', 'createdBy', 'strokes', 'title', 'updatedAt', 'version']);
    expect(JSON.stringify(row!.strokes)).not.toMatch(/owner|anna|displayName|userId/);
  });

  test('who saved one, or the owner, renames or redraws it from the version they saw; others cannot', async () => {
    const made = (await call('anna', 'post', '', BOARD).expect(201)).body;
    const renamed = (await call('anna', 'put', `/${made.id}`, { title: 'Plan v2', version: 1 }).expect(200)).body;
    expect(renamed).toMatchObject({ title: 'Plan v2', version: 2, strokeCount: 2 });
    const late = (await call('anna', 'put', `/${made.id}`, { title: 'Old', version: 1 }).expect(409)).body;
    expect(late).toMatchObject({ code: 'CHANGED', current: { title: 'Plan v2', version: 2 } });
    const redrawn = (await call('owner', 'put', `/${made.id}`, { title: 'Plan v2', version: 2, strokes: [STROKE] }).expect(200)).body;
    expect(redrawn).toMatchObject({ version: 3, strokeCount: 1 });
    const own = (await call('owner', 'post', '', BOARD).expect(201)).body;
    await call('anna', 'put', `/${own.id}`, { title: 'Mine', version: 1 }).expect(403);
    await call('anna', 'delete', `/${own.id}`).expect(403);
    await call('owner', 'delete', `/${made.id}`).expect(200);
    await call('owner', 'delete', `/${made.id}`).expect(404);
  });

  test('each change keeps the board as it was, the newest twenty, for whoever may look at it (D10-20-10)', async () => {
    const made = (await call('anna', 'post', '', BOARD).expect(201)).body;
    expect((await call('anna', 'get', `/${made.id}/versions`).expect(200)).body.versions).toEqual([]);
    // The same again keeps nothing, nor does a late change.
    await call('anna', 'put', `/${made.id}`, { title: 'Plan', version: 1 }).expect(200);
    await call('anna', 'put', `/${made.id}`, { title: 'Plan v2', version: 1, strokes: [STROKE] }).expect(200);
    await call('anna', 'put', `/${made.id}`, { title: 'Late', version: 1 }).expect(409);
    expect((await call('owner', 'get', `/${made.id}/versions`).expect(200)).body.versions)
      .toEqual([{ version: 1, title: 'Plan', strokeCount: 2, savedAt: made.updatedAt }]);
    expect((await call('anna', 'get', `/${made.id}/versions/1`).expect(200)).body)
      .toEqual({ version: 1, title: 'Plan', strokes: made.strokes, savedAt: made.updatedAt });
    await call('anna', 'get', `/${made.id}/versions/2`).expect(404);
    await call('anna', 'get', `/${made.id}/versions/x`).expect(404);
    await call('outside', 'get', `/${made.id}/versions`).expect(403);
    await call('outside', 'get', `/${made.id}/versions/1`).expect(403);
    await call('owner', 'get', `/${made.id}/versions`, {}, C2).expect(404);
    await call('owner', 'get', `/${made.id}/versions/1`, {}, C2).expect(404);
    let version = 2;
    for (let i = 0; i < 25; i += 1) version = (await call('anna', 'put', `/${made.id}`, { title: `P${i}`, version }).expect(200)).body.version;
    const kept = (await call('anna', 'get', `/${made.id}/versions`)).body.versions as Array<{ version: number }>;
    expect(kept).toHaveLength(20);
    expect([kept[0]!.version, kept.at(-1)!.version]).toEqual([version - 1, version - 20]);
    await call('anna', 'delete', `/${made.id}`).expect(200);
    expect(await q('SELECT 1 FROM whiteboard_versions WHERE "boardId" = $1', [made.id])).toEqual([]);
    // Those of a board go with its channel too.
    const other = (await call('anna', 'post', '', BOARD, C2).expect(201)).body;
    await call('anna', 'put', `/${other.id}`, { title: 'Again', version: 1 }, C2).expect(200);
    expect(await q('SELECT version FROM whiteboard_versions WHERE "boardId" = $1', [other.id])).toEqual([{ version: 1 }]);
    await q('DELETE FROM channels WHERE _id = $1', [C2]);
    expect(await q('SELECT 1 FROM whiteboard_versions WHERE "boardId" = $1', [other.id])).toEqual([]);
  });

  test('so many for a channel, even when saved at once; they go with the channel and keep no name of a closed account', async () => {
    const all = await Promise.all(Array.from({ length: BOARDS_PER_CHANNEL_MAX + 3 }, (_, i) => call('owner', 'post', '', { title: `B${i}`, strokes: [] })));
    expect(all.filter((r) => r.status === 201)).toHaveLength(BOARDS_PER_CHANNEL_MAX);
    expect(all.filter((r) => r.body.code === 'FULL')).toHaveLength(3);
    const annas = (await call('anna', 'post', '', BOARD, C2).expect(201)).body;
    await q('DELETE FROM members WHERE "userId" = $1', [`${P}anna`]);
    await q('DELETE FROM users WHERE _id = $1', [`${P}anna`]);
    expect(await q('SELECT "createdBy" FROM channel_whiteboards WHERE _id = $1', [annas.id])).toEqual([{ createdBy: null }]);
    await q('DELETE FROM channels WHERE _id = $1', [C2]);
    expect(await q('SELECT _id FROM channel_whiteboards WHERE _id = $1', [annas.id])).toEqual([]);
    expect(await Servers.deleteGraphAtomic(S)).toBe('deleted');
    expect(await q('SELECT _id FROM channel_whiteboards WHERE "channelId" LIKE $1', [`${P}%`])).toEqual([]);
    // The database refuses what the routes would: a title too long and too many strokes.
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'v\', \'voice\', 1)', [`${P}c3`, S2]);
    await expect(q('INSERT INTO channel_whiteboards (_id, "channelId", title, strokes, "createdAt", "updatedAt") VALUES ($1, $2, $3, \'[]\'::jsonb, 1, 1)', [`${P}x`, `${P}c3`, 'x'.repeat(81)])).rejects.toThrow();
    await expect(q('INSERT INTO channel_whiteboards (_id, "channelId", title, strokes, "createdAt", "updatedAt") VALUES ($1, $2, \'y\', $3::jsonb, 1, 1)', [`${P}y`, `${P}c3`, JSON.stringify(Array(1001).fill({}))])).rejects.toThrow();
  });
});
