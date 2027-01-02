// The room of a voice channel's world (D10-09-03, migration 142) on real PostgreSQL: seen by whoever may see the channel,
// changed only by whoever may manage it, checked before it is kept, one change at a time, in the audit log, and shown
// in the world at once.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));
const mockShown = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../socket/handlers/social-world', () => ({
  socialWorldEnabled: () => process.env.SOCIAL_WORLD_ENABLED === 'true',
  roomChanged: (...args: unknown[]) => mockShown(...args),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: worldRoomsRouter } = require('../../routes/worldRooms');
const { WorldRooms, ROOM_VERSIONS_KEPT: WorldRoomsVersionsKept } = require('../../db/repositories/WorldRoomRepository');
const { PERMS } = require('../../lib/permissions');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-wr-';
const [OWNER, ANNA, BEN, OUTSIDE, S, VOICE, TEXT] = ['owner', 'anna', 'ben', 'outside', 's', 'voice', 'text'].map((n) => P + n) as
  [string, string, string, string, string, string, string];

RUN('the room of a voice channel', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM audit_logs WHERE "serverId" = $1', [S]).catch(() => undefined);
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM world_room_versions WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM world_rooms WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channels WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'put', channel: string, body?: object) =>
    request(app)[method](`/api/channels/${channel}/world-room`).set('x-as', who).send(body);
  const ROOM = { theme: 'night', items: [{ kind: 'bench', x: 11.5, z: -2, turned: false }, { kind: 'rug', x: 0, z: 0 }] };

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: () => ({ emit: () => undefined }) });
    app.use('/api/channels', worldRoomsRouter);
    for (const id of [OWNER, ANNA, BEN, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'lounge\', \'voice\', 1), ($3, $2, \'general\', \'text\', 1)', [VOICE, S, TEXT]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    // Anna may manage this channel; Ben may not even see it.
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", allow) VALUES ($1, $2, $3, \'user\', $4)', [`${P}a`, VOICE, ANNA, PERMS.MANAGE_CHANNELS]);
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}b`, VOICE, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => {
    process.env.SOCIAL_WORLD_ENABLED = 'true';
    mockShown.mockClear();
    await q('DELETE FROM world_room_versions WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM world_rooms WHERE "channelId" LIKE $1', [`${P}%`]);
  });
  afterAll(async () => { delete process.env.SOCIAL_WORLD_ENABLED; await clean(); await db._pool.end(); });

  test('a plain square at first; kept with its version, shown in the world and written in the audit log', async () => {
    expect((await as(ANNA, 'get', VOICE).expect(200)).body).toEqual({ theme: 'classic', items: [], version: 0, updatedAt: null, may: { change: true } });
    const kept = (await as(ANNA, 'put', VOICE, { ...ROOM, version: 0 }).expect(200)).body;
    expect(kept).toMatchObject({ theme: 'night', version: 1, items: [ROOM.items[0], { ...ROOM.items[1], turned: false }] });
    expect(mockShown).toHaveBeenCalledWith(expect.anything(), VOICE, expect.objectContaining({ theme: 'night', version: 1 }));
    const audit = await q('SELECT action, "targetId", "actorId" FROM audit_logs WHERE "serverId" = $1', [S]);
    expect(audit).toEqual([{ action: 'WORLD_ROOM_CHANGED', targetId: VOICE, actorId: ANNA }]);
    // The owner sees it; a stale version is refused with the room as it is.
    expect((await as(OWNER, 'get', VOICE).expect(200)).body).toMatchObject({ theme: 'night', version: 1, may: { change: true } });
    const stale = (await as(OWNER, 'put', VOICE, { theme: 'winter', items: [], version: 0 }).expect(409)).body;
    expect(stale).toMatchObject({ code: 'CHANGED', current: { theme: 'night', version: 1 } });
    expect((await as(OWNER, 'put', VOICE, { theme: 'winter', items: [], version: 1 }).expect(200)).body).toMatchObject({ version: 2 });
  });

  test('each change keeps the room as it was before it, the newest twenty, and one is brought back by keeping it again (D10-20-10)', async () => {
    const get = (who: string, path: string) => request(app).get(`/api/channels/${VOICE}/world-room${path}`).set('x-as', who);
    expect((await get(ANNA, '/versions').expect(200)).body).toEqual({ versions: [] });
    await as(ANNA, 'put', VOICE, { ...ROOM, version: 0 }).expect(200);
    // The first room had nothing before it.
    expect((await get(ANNA, '/versions').expect(200)).body.versions).toEqual([]);
    await as(OWNER, 'put', VOICE, { theme: 'winter', items: [], version: 1 }).expect(200);
    const [one] = (await get(OWNER, '/versions').expect(200)).body.versions;
    expect(one).toMatchObject({ version: 1, theme: 'night', items: 2 });
    const earlier = (await get(OWNER, '/versions/1').expect(200)).body;
    expect(earlier).toMatchObject({ version: 1, theme: 'night', items: [ROOM.items[0], { ...ROOM.items[1], turned: false }] });
    expect((await get(OWNER, '/versions/9').expect(404)).body.code).toBe('NOT_FOUND');
    expect((await get(OWNER, '/versions/x').expect(404)).body.code).toBe('NOT_FOUND');
    // Who may not see the channel sees none of its versions.
    expect((await get(BEN, '/versions').expect(403)).body.code).toBe('FORBIDDEN');
    expect((await get(BEN, '/versions/1').expect(403)).body.code).toBe('FORBIDDEN');
    // Brought back: kept again as any room, a new version on top.
    const back = (await as(OWNER, 'put', VOICE, { theme: earlier.theme, items: earlier.items, version: 2 }).expect(200)).body;
    expect(back).toMatchObject({ theme: 'night', version: 3 });
    expect((await get(OWNER, '/versions').expect(200)).body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    // A refused or stale change keeps nothing.
    await as(OWNER, 'put', VOICE, { theme: 'winter', items: [], version: 1 }).expect(409);
    expect((await get(OWNER, '/versions').expect(200)).body.versions).toHaveLength(2);
    for (let v = 3; v < 25; v += 1) await as(OWNER, 'put', VOICE, { theme: v % 2 ? 'garden' : 'night', items: [], version: v }).expect(200);
    const all = (await get(OWNER, '/versions').expect(200)).body.versions.map((v: { version: number }) => v.version);
    expect(all).toHaveLength(WorldRoomsVersionsKept);
    expect(all[0]).toBe(24);
    expect(await q('SELECT count(*)::int AS n FROM world_room_versions WHERE "channelId" = $1', [VOICE])).toEqual([{ n: WorldRoomsVersionsKept }]);
  });

  test('what cannot be is refused before anything is kept', async () => {
    const ring = [];
    for (let x = 7; x <= 11; x += 1) ring.push({ kind: 'crate', x, z: 7 }, { kind: 'crate', x, z: 11 });
    for (let z = 8; z <= 10; z += 1) ring.push({ kind: 'crate', x: 7, z }, { kind: 'crate', x: 11, z });
    for (const [body, code] of [
      [{ theme: 'night', items: ring, version: 0 }, 'SHUTS_IN'],
      [{ theme: 'night', items: [{ kind: 'crate', x: 0, z: 0 }], version: 0 }, 'ON_SPAWN'],
      [{ theme: 'night', items: [{ kind: 'crate', x: 15, z: 0 }], version: 0 }, 'OUTSIDE'],
      [{ theme: 'pink', items: [], version: 0 }, 'INVALID'],
      [{ theme: 'night', items: [] }, 'INVALID'],
    ] as const) expect((await as(ANNA, 'put', VOICE, body).expect(400)).body.code).toBe(code);
    expect(await q('SELECT 1 FROM world_rooms WHERE "channelId" = $1', [VOICE])).toEqual([]);
    expect(mockShown).not.toHaveBeenCalled();
  });

  test('who may not: a member who cannot manage, one who cannot see, an outsider; no room for a text channel; nothing with the world off', async () => {
    await q(`UPDATE channel_overrides SET allow = 0 WHERE _id = $1`, [`${P}a`]);
    try {
      expect((await as(ANNA, 'get', VOICE).expect(200)).body.may).toEqual({ change: false });
      expect((await as(ANNA, 'put', VOICE, { ...ROOM, version: 0 }).expect(403)).body.code).toBe('FORBIDDEN');
    } finally {
      await q(`UPDATE channel_overrides SET allow = $2 WHERE _id = $1`, [`${P}a`, PERMS.MANAGE_CHANNELS]);
    }
    expect((await as(BEN, 'get', VOICE).expect(403)).body.code).toBe('FORBIDDEN');
    expect((await as(OUTSIDE, 'get', VOICE).expect(403)).body.code).toBe('FORBIDDEN');
    expect((await as(OWNER, 'get', TEXT).expect(404)).body.code).toBe('NOT_FOUND');
    process.env.SOCIAL_WORLD_ENABLED = 'false';
    expect((await as(OWNER, 'get', VOICE).expect(404)).body.code).toBe('WORLD_OFF');
  });

  test('a row changed by hand into what cannot be is read as the plain square; a removed channel takes its room along', async () => {
    await as(ANNA, 'put', VOICE, { ...ROOM, version: 0 }).expect(200);
    await q(`UPDATE world_rooms SET decor = '[{"kind":"crate","x":0,"z":0}]'::jsonb WHERE "channelId" = $1`, [VOICE]);
    expect(await WorldRooms.of(VOICE)).toMatchObject({ theme: 'classic', items: [], version: 1 });
    await expect(q('UPDATE world_rooms SET theme = \'pink\' WHERE "channelId" = $1', [VOICE])).rejects.toThrow(/check/);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'gone\', \'voice\', 1)', [`${P}gone`, S]);
    await as(OWNER, 'put', `${P}gone`, { ...ROOM, version: 0 }).expect(200);
    await as(OWNER, 'put', `${P}gone`, { theme: 'winter', items: [], version: 1 }).expect(200);
    await q('DELETE FROM channels WHERE _id = $1', [`${P}gone`]);
    expect(await q('SELECT 1 FROM world_rooms WHERE "channelId" = $1', [`${P}gone`])).toEqual([]);
    expect(await q('SELECT 1 FROM world_room_versions WHERE "channelId" = $1', [`${P}gone`])).toEqual([]);
    // Removing the account of whoever changed it keeps the room and forgets who.
    await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [`${P}temp`]);
    await q('UPDATE world_rooms SET "updatedBy" = $2 WHERE "channelId" = $1', [VOICE, `${P}temp`]);
    await q('DELETE FROM users WHERE _id = $1', [`${P}temp`]);
    expect(await q('SELECT "updatedBy", theme FROM world_rooms WHERE "channelId" = $1', [VOICE])).toEqual([{ updatedBy: null, theme: 'night' }]);
  });
});
