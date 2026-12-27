// server/db/repositories/GameResultRepository.ts
// How the rounds of the ten games ended (migration 120). Only the server that ran a round writes here
// (lib/social-world/game-host.ts); no client can report a result.
//
// A win because everybody else left is kept, but neither ranks nor earns anything: two people could give it to each other.

import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';

export const FORFEIT = 'forfeit';
export interface EndedRound {
  channelId: string; game: string; reason: string | null; startedAt: number; endedAt: number;
  players: { userId: string; score: number | null; won: boolean }[];
}
export interface Standing { userId: string; name: string; played: number; won: number }
export interface GameRecord { game: string; played: number; won: number; lastAt: number }

/** A win that counts. */
const WON = `(p.won AND r.reason IS DISTINCT FROM '${FORFEIT}')`;

class GameResultRepository {
  /** Keeps a round. Whoever deleted their account meanwhile is left out; without the channel there is nothing to keep. */
  async keep(round: EndedRound): Promise<string | null> {
    const id = uuidv4();
    return withTransaction(async (client) => {
      const { rowCount } = await client.query(
        `INSERT INTO game_results (_id, "serverId", "channelId", game, reason, "startedAt", "endedAt")
         SELECT $1, c."serverId", c._id, $3, $4, $5, $6 FROM channels c JOIN servers s ON s._id = c."serverId" WHERE c._id = $2`,
        [id, round.channelId, round.game, round.reason, round.startedAt, round.endedAt]);
      if (!rowCount) return null;
      await client.query(
        `INSERT INTO game_result_players ("resultId", "userId", score, won)
         SELECT $1, u._id, x.score, x.won FROM unnest($2::text[], $3::int[], $4::boolean[]) AS x(id, score, won) JOIN users u ON u._id = x.id`,
        [id, round.players.map((p) => p.userId), round.players.map((p) => p.score), round.players.map((p) => p.won)]);
      return id;
    });
  }

  /** The channels of a community in which rounds were played. */
  async channelsOf(serverId: string): Promise<string[]> {
    const { rows } = await pool.query('SELECT DISTINCT "channelId" FROM game_results WHERE "serverId" = $1', [serverId]);
    return rows.map((r) => String(r.channelId));
  }

  /** Who won how often in these channels, among those who are still members. */
  async standings(serverId: string, channelIds: string[], game: string | null, limit: number): Promise<Standing[]> {
    const { rows } = await pool.query(
      `SELECT p."userId", COALESCE(NULLIF(m.nickname, ''), NULLIF(u."displayName", ''), u.username) AS name,
              count(*)::int AS played, (count(*) FILTER (WHERE ${WON}))::int AS won
         FROM game_results r JOIN game_result_players p ON p."resultId" = r._id
         JOIN users u ON u._id = p."userId" JOIN members m ON m."userId" = p."userId" AND m."serverId" = r."serverId"
        WHERE r."serverId" = $1 AND r."channelId" = ANY($2::text[]) AND ($3::text IS NULL OR r.game = $3)
        GROUP BY p."userId", 2 ORDER BY won DESC, played, name, p."userId" LIMIT $4`, [serverId, channelIds, game, limit]);
    return rows.map((r) => ({ userId: String(r.userId), name: String(r.name), played: Number(r.played), won: Number(r.won) }));
  }

  /** What one person played, in every community. */
  async recordsOf(userId: string): Promise<GameRecord[]> {
    const { rows } = await pool.query(
      `SELECT r.game, count(*)::int AS played, (count(*) FILTER (WHERE ${WON}))::int AS won, max(r."endedAt") AS "lastAt"
         FROM game_result_players p JOIN game_results r ON r._id = p."resultId" WHERE p."userId" = $1 GROUP BY r.game ORDER BY r.game`, [userId]);
    return rows.map((r) => ({ game: String(r.game), played: Number(r.played), won: Number(r.won), lastAt: Number(r.lastAt) }));
  }
}

export default new GameResultRepository();
