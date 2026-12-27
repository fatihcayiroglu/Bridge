// Results of games, rankings and achievements over their real routes and rights, on real PostgreSQL (migration 120).
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});

import express from 'express';
import request from 'supertest';
import type { TransactionRunner } from '../../lib/accountDeletion';

const db = require('../../db/loader').default;
const { default: games } = require('../../routes/games');
const { default: serverGames } = require('../../routes/serverGames');
const { default: GameResults } = require('../../db/repositories/GameResultRepository');
const { eraseAccountData } = require('../../lib/accountDeletion');
const { PERMS } = require('../../lib/permissions');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-games-';
const [OWNER, ANNA, BEN, OUTSIDE, S, OPEN, HIDDEN] = ['owner', 'anna', 'ben', 'outside', 's', 'open', 'hidden'].map((n) => P + n) as [string, string, string, string, string, string, string];

RUN('results of games', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const before = process.env.SOCIAL_WORLD_ENABLED;
  const clean = async () => {
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, path: string) => request(app).get(path).set('x-as', who);
  const played = (channelId: string, game: string, won: string, lost: string, reason = 'survival') => GameResults.keep({
    channelId, game, reason, startedAt: 1, endedAt: 2, players: [{ userId: won, score: 9, won: true }, { userId: lost, score: null, won: false }],
  });
  const standings = async (who: string, query = '') => ((await as(who, `/servers/${S}/games${query}`).expect(200)).body.standings as { userId: string; played: number; won: number }[])
    .map((s) => [s.userId.slice(P.length), s.played, s.won]);

  beforeAll(async () => {
    process.env.SOCIAL_WORLD_ENABLED = 'true';
    await db._initSchema();
    await clean();
    app.use('/servers', serverGames);
    app.use('/games', games);
    for (const id of [OWNER, ANNA, BEN, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    for (const c of [OPEN, HIDDEN]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'voice\', 1)', [c, S]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}o`, HIDDEN, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => { await q('DELETE FROM game_results WHERE "serverId" = $1', [S]); });
  afterAll(async () => {
    if (before === undefined) delete process.env.SOCIAL_WORLD_ENABLED; else process.env.SOCIAL_WORLD_ENABLED = before;
    await clean(); await db._pool.end();
  });

  test('who won more stands above; a win because everybody left is played, not won', async () => {
    await played(OPEN, 'mini-golf', ANNA, BEN);
    await played(OPEN, 'tower-chaos', ANNA, BEN);
    await played(OPEN, 'tower-chaos', BEN, ANNA);
    await played(OPEN, 'tower-chaos', BEN, ANNA, 'forfeit');
    expect(await standings(ANNA)).toEqual([['anna', 4, 2], ['ben', 4, 1]]);
    expect(await standings(ANNA, '?game=mini-golf')).toEqual([['anna', 1, 1], ['ben', 1, 0]]);
    await as(ANNA, `/servers/${S}/games?game=chess`).expect(400);
    await as(ANNA, `/servers/${S}/games?game=mini-golf&game=tower-chaos`).expect(400);
  });

  test('a channel one does not see is not counted for one, and outsiders are told nothing', async () => {
    await played(HIDDEN, 'mini-golf', ANNA, OWNER);
    expect(await standings(ANNA)).toEqual([['anna', 1, 1], ['owner', 1, 0]]);
    expect(await standings(BEN)).toEqual([]);
    await as(OUTSIDE, `/servers/${S}/games`).expect(403);
  });

  test('achievements are counted from what was played', async () => {
    const mine = async (who: string) => (await as(who, '/games/me').expect(200)).body as { games: { game: string }[]; achievements: { id: string; have: number; reached: boolean }[] };
    expect((await mine(ANNA)).achievements.some((a) => a.reached)).toBe(false);
    for (let i = 0; i < 12; i++) await played(OPEN, i % 2 ? 'mini-golf' : 'tower-chaos', ANNA, BEN);
    const { games: list, achievements } = await mine(ANNA);
    expect(list.map((g) => g.game)).toEqual(['mini-golf', 'tower-chaos']);
    const of = (id: string) => achievements.find((a) => a.id === id);
    expect([of('first_round'), of('first_win'), of('wins_10')].map((a) => a?.reached)).toEqual([true, true, true]);
    expect(of('wins_50')).toMatchObject({ have: 12, need: 50, reached: false });
    expect(of('all_games')).toMatchObject({ have: 2, reached: false });
    expect((await mine(BEN)).achievements.filter((a) => a.reached).map((a) => a.id)).toEqual(['first_round']);
  });

  test('switched off there is nothing to ask', async () => {
    process.env.SOCIAL_WORLD_ENABLED = 'false';
    try { await as(ANNA, '/games/me').expect(404); await as(ANNA, `/servers/${S}/games`).expect(404); } finally { process.env.SOCIAL_WORLD_ENABLED = 'true'; }
  });

  test('a channel that is gone keeps nothing, and a deleted account leaves the others their round', async () => {
    expect(await played(`${P}gone`, 'mini-golf', ANNA, BEN)).toBeNull();
    const id = await played(OPEN, 'mini-golf', BEN, ANNA);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, BEN);
    expect(await q('SELECT "userId" FROM game_result_players WHERE "resultId" = $1', [id])).toEqual([{ userId: ANNA }]);
    // Somebody who deleted their account before the round ended is left out; the round is kept.
    const other = await played(OPEN, 'mini-golf', `${P}nobody`, ANNA);
    expect(await q('SELECT "userId" FROM game_result_players WHERE "resultId" = $1', [other])).toEqual([{ userId: ANNA }]);
    await q('DELETE FROM channels WHERE _id = $1', [OPEN]);
    expect(await q('SELECT 1 FROM game_results WHERE "channelId" = $1', [OPEN])).toEqual([]);
  });
});
