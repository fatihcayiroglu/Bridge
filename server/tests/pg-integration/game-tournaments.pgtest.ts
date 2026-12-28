// Tournaments over their real routes, rights and tables (migration 121). Only rounds the server kept decide.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});

// One person makes many here in a second. The limits themselves are tested where they are made.
jest.mock('../../middleware/rateLimit', () => ({ limits: { write: () => (_req: unknown, _res: unknown, next: () => void) => next() } }));

import express from 'express';
import request from 'supertest';
import type { Tournament } from '../../db/repositories/TournamentRepository';

const db = require('../../db/loader').default;
const { default: routes } = require('../../routes/serverTournaments');
const { default: GameResults } = require('../../db/repositories/GameResultRepository');
const { default: Tournaments } = require('../../db/repositories/TournamentRepository');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-tour-';
const S = `${P}s`;
const C = `${P}c`;
const PEOPLE = ['owner', 'anna', 'ben', 'cem', 'dora', 'eva'];

RUN('tournaments', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const told = jest.fn();
  const before = process.env.SOCIAL_WORLD_ENABLED;
  const clean = async () => {
    await q('DELETE FROM members WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM channels WHERE "serverId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const call = (who: string, method: 'get' | 'post' | 'delete', path = '', body: object = {}) => request(app)[method](`/servers/${S}/tournaments${path}`).set('x-as', P + who).send(body);
  const make = async (body: object = {}) => (await call('owner', 'post', '', { name: 'Cup', game: 'mini-golf', places: 4, ...body }).expect(201)).body as Tournament;
  // Read as the owner, who stays in the community whatever happens to the players (a player may be deleted below).
  const seen = async (id: string) => ((await call('owner', 'get').expect(200)).body.tournaments as Tournament[]).find((t) => t.id === id) as Tournament;
  const begun = async (...who: string[]) => {
    const { id } = await make();
    for (const w of who) await call(w, 'post', `/${id}/players`).expect(200);
    return (await call('owner', 'post', `/${id}/start`).expect(200)).body as Tournament;
  };
  const played = async (won: string[], lost: string[], { game = 'mini-golf', startedAt = Date.now() } = {}): Promise<string | null> => Tournaments.decideBy(await GameResults.keep({
    channelId: C, game, reason: 'score', startedAt, endedAt: startedAt + 1,
    players: [...won.map((userId) => ({ userId, score: 1, won: true })), ...lost.map((userId) => ({ userId, score: 0, won: false }))],
  }));
  const ready = (t: Tournament) => t.pairings.filter((p) => p.state === 'ready').map((p) => [String(p.a), String(p.b)] as [string, string]);

  beforeAll(async () => {
    process.env.SOCIAL_WORLD_ENABLED = 'true';
    await db._initSchema();
    app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => told(room, event, payload) }) });
    app.use(express.json());
    app.use('/servers', routes);
  });
  beforeEach(async () => {
    await clean();
    told.mockClear();
    for (const id of [...PEOPLE, 'outside']) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [P + id]);
    for (const s of [S, `${S}2`]) await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [s, `${P}owner`]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'voice\', 1)', [C, S]);
    for (const who of PEOPLE) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [P + who, S]);
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.SOCIAL_WORLD_ENABLED; else process.env.SOCIAL_WORLD_ENABLED = before;
    await clean(); await db._pool.end();
  });

  test('members take part, managers run it, strangers see nothing', async () => {
    const { id } = await make();
    expect(told).toHaveBeenLastCalledWith(`server:${S}`, 'tournaments:changed', { serverId: S });
    for (const [method, path] of [['get', ''], ['post', `/${id}/players`]] as const) await call('outside', method, path).expect(403);
    for (const [method, path] of [['post', ''], ['post', `/${id}/start`], ['delete', `/${id}`], ['delete', `/${id}/players/${P}ben`]] as const) await call('anna', method, path, { name: 'x', game: 'mini-golf', places: 4 }).expect(403);
    await call('anna', 'post', `/${id}/players`).expect(200);
    await call('anna', 'post', `/${id}/players`).expect(200);
    expect((await seen(id)).players).toEqual([{ userId: `${P}anna`, name: `${P}anna`, inIt: true }]);
    expect((await call('anna', 'get')).body.manages).toBe(false);
    expect((await call('owner', 'get')).body.manages).toBe(true);
    // The tournament of another community is not reached through this one.
    await request(app).delete(`/servers/${S}2/tournaments/${id}`).set('x-as', `${P}owner`).expect(403);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [`${P}owner`, `${S}2`]);
    for (const [method, path] of [['delete', ''], ['post', '/start'], ['post', '/players']] as const) await request(app)[method](`/servers/${S}2/tournaments/${id}${path}`).set('x-as', `${P}owner`).expect(404);
    await call('owner', 'delete', `/${id}`).expect(200);
    await call('owner', 'delete', `/${id}`).expect(404);
  });

  test('only a game for two, with a name and a number of places', async () => {
    for (const body of [{ name: ' ' }, { name: 'x'.repeat(61) }, { game: 'escape-room' }, { game: 'hide-and-seek' }, { game: 'chess' }, { places: 5 }, { places: '4' }]) await call('owner', 'post', '', { name: 'Cup', game: 'mini-golf', places: 4, ...body }).expect(400);
    for (let i = 0; i < 10; i++) await make();
    expect((await call('owner', 'post', '', { name: 'Cup', game: 'mini-golf', places: 4 }).expect(409)).body.code).toBe('FULL');
  });

  test('is full at its places also when everybody comes at once, and starts with two', async () => {
    const { id } = await make();
    expect((await call('owner', 'post', `/${id}/start`).expect(409)).body.code).toBe('TOO_FEW');
    const answers = await Promise.all(PEOPLE.map((who) => call(who, 'post', `/${id}/players`)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 409, 409]);
    const t = (await call('owner', 'post', `/${id}/start`).expect(200)).body as Tournament;
    expect([t.state, ready(t).length, new Set(ready(t).flat()).size]).toEqual(['running', 2, 4]);
    await call('owner', 'post', `/${id}/start`).expect(409);
    const late = PEOPLE.find((who) => !t.players.some((p) => p.userId === P + who)) as string;
    expect((await call(late, 'post', `/${id}/players`).expect(409)).body.code).toBe('STARTED');
  });

  test('rounds the server kept lead to a winner', async () => {
    const t = await begun('anna', 'ben', 'cem', 'dora');
    const [[a, b], [c, d]] = ready(t) as [[string, string], [string, string]];
    expect(await played([a], [b])).toBe(S);
    // The same two again, or somebody who is out: nothing moves any more.
    expect(await played([b], [a])).toBeNull();
    expect(await played([d], [c])).toBe(S);
    expect(ready(await seen(t.id))).toEqual([[a, d]]);
    expect(await played([d], [a])).toBe(S);
    const end = await seen(t.id);
    expect([end.state, end.winnerId, ready(end)]).toEqual(['ended', d, []]);
    await call('anna', 'delete', `/${t.id}/players/${P}anna`).expect(409);
  });

  test('a round decides nothing with others in it, without one winner, in another game, or from before the start', async () => {
    const t = await begun('anna', 'ben', 'cem', 'dora');
    const [[a, b], [c]] = ready(t) as [[string, string], [string, string]];
    expect(await played([a], [b, c])).toBeNull();
    expect(await played([a, b], [])).toBeNull();
    expect(await played([], [a, b])).toBeNull();
    expect(await played([a], [c])).toBeNull();
    expect(await played([a], [b], { game: 'tower-chaos' })).toBeNull();
    expect(await played([a], [b], { startedAt: (t.startedAt as number) - 1 })).toBeNull();
    expect(ready(await seen(t.id))).toEqual(ready(t));
    expect(await Tournaments.decideBy('nothing')).toBeNull();
  });

  test('whoever leaves, is taken out, leaves the community or deletes their account lets the other one on', async () => {
    const t = await begun('anna', 'ben', 'cem', 'dora');
    const [[a, b], [c, d]] = ready(t) as [[string, string], [string, string]];
    await call(a.slice(P.length), 'delete', `/${t.id}/players/${a}`).expect(200);
    expect((await seen(t.id)).pairings[0]).toMatchObject({ state: 'done', winner: b });
    await q('DELETE FROM users WHERE _id = $1', [c]);
    expect(ready(await seen(t.id))).toEqual([[b, d]]);
    await q('DELETE FROM members WHERE "userId" = $1', [b]);
    const end = ((await call('owner', 'get')).body.tournaments as Tournament[])[0] as Tournament;
    expect([end.state, end.winnerId]).toEqual(['ended', d]);
    await call('owner', 'delete', `/${t.id}/players/${P}owner`).expect(409);
  });

  test('before the start a place becomes free again, and who left the community is not drawn', async () => {
    const { id } = await make();
    for (const who of ['anna', 'ben', 'cem']) await call(who, 'post', `/${id}/players`).expect(200);
    await call('owner', 'delete', `/${id}/players/${P}anna`).expect(200);
    await call('anna', 'delete', `/${id}/players/${P}anna`).expect(404);
    await q('DELETE FROM members WHERE "userId" = $1', [`${P}ben`]);
    expect((await call('owner', 'post', `/${id}/start`).expect(409)).body.code).toBe('TOO_FEW');
    await call('dora', 'post', `/${id}/players`).expect(200);
    const t = (await call('owner', 'post', `/${id}/start`).expect(200)).body as Tournament;
    expect(t.players.map((p) => p.userId).sort()).toEqual([`${P}cem`, `${P}dora`]);
  });

  test('is not there while the games are switched off, and goes with its community', async () => {
    const t = await begun('anna', 'ben');
    process.env.SOCIAL_WORLD_ENABLED = '';
    await call('owner', 'get').expect(404);
    await call('owner', 'delete', `/${t.id}`).expect(404);
    process.env.SOCIAL_WORLD_ENABLED = 'true';
    await require('../../db/repositories').Servers.deleteGraphAtomic(S);
    expect(await q('SELECT 1 FROM game_tournaments WHERE _id = $1', [t.id])).toEqual([]);
    expect(await q('SELECT 1 FROM game_tournament_players WHERE "tournamentId" = $1', [t.id])).toEqual([]);
  });
});
