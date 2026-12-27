// Who is shown the ranking of the games, and one's own games. Counting on real PostgreSQL: pg-integration/game-results.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockResults = { channelsOf: jest.fn(), standings: jest.fn(), recordsOf: jest.fn() };
jest.mock('../middleware/auth', () => ({ authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'anna', username: 'anna' }; next(); } }));
jest.mock('../db/repositories', () => ({
  get GameResults() { return mockResults; },
  Members: { findOne: async (_id: string, serverId: string) => (serverId === 's' ? {} : null) },
}));
jest.mock('../lib/permissions', () => ({ viewableChannelIds: async (_u: string, _s: string, ids: string[]) => new Set(ids.filter((id) => id !== 'hidden')) }));
jest.mock('../lib/social-world/game-host', () => ({ isGame: (game: unknown) => game === 'mini-golf' }));
jest.mock('../socket/handlers/social-world', () => ({ socialWorldEnabled: () => mockOn }));
let mockOn = true;

import games from '../routes/games';
import serverGames from '../routes/serverGames';

const app = express().use('/games', games).use('/servers', serverGames);
beforeEach(() => { jest.resetAllMocks(); mockOn = true; mockResults.channelsOf.mockResolvedValue(['open', 'hidden']); mockResults.standings.mockResolvedValue([]); mockResults.recordsOf.mockResolvedValue([]); });

it('counts only over channels the caller may see, for one game or all of them', async () => {
  await request(app).get('/servers/s/games').expect(200, { standings: [] });
  expect(mockResults.standings).toHaveBeenLastCalledWith('s', ['open'], null, 50);
  const { headers } = await request(app).get('/servers/s/games?game=mini-golf').expect(200);
  expect(mockResults.standings).toHaveBeenLastCalledWith('s', ['open'], 'mini-golf', 50);
  expect(headers['cache-control']).toBe('private, no-store');
});

it('refuses strangers and games that do not exist, and is not there while the world is off', async () => {
  await request(app).get('/servers/other/games').expect(403);
  await request(app).get('/servers/s/games?game=chess').expect(400);
  await request(app).get('/servers/s/games?game=a&game=b').expect(400);
  mockOn = false;
  await request(app).get('/servers/s/games').expect(404);
  await request(app).get('/games/me').expect(404);
  for (const f of [mockResults.standings, mockResults.recordsOf]) expect(f).not.toHaveBeenCalled();
});

it('counts what was reached, never beyond the goal', async () => {
  mockResults.recordsOf.mockResolvedValue([{ game: 'mini-golf', played: 12, won: 11, lastAt: 1 }, { game: 'pool', played: 1, won: 0, lastAt: 1 }]);
  const { body } = await request(app).get('/games/me').expect(200);
  expect(mockResults.recordsOf).toHaveBeenCalledWith('anna');
  const of = (id: string) => body.achievements.find((a: { id: string }) => a.id === id);
  expect([of('wins_10'), of('wins_50'), of('all_games')]).toEqual([
    { id: 'wins_10', need: 10, have: 10, reached: true }, { id: 'wins_50', need: 50, have: 11, reached: false }, { id: 'all_games', need: 10, have: 2, reached: false }]);
});
