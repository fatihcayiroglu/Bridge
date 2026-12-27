// server/db/repositories/TournamentRepository.ts
// Tournaments of the games (migration 121). A place in the next round comes from a round the server ran (decideBy), or from
// an opponent who is no longer in it; there is no way to write down a result.

import type { PoolClient } from 'pg';
import { randomInt } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { type Decided, type Entrant, type Pairing, bracketOf, bracketSize, championOf } from '../../lib/social-world/bracket';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';

export const MAX_RUNNING = 10;
const SHOWN = 20;
export interface TournamentPlayer { userId: string; name: string; inIt: boolean }
export interface Tournament {
  id: string; name: string; game: string; places: number; state: 'open' | 'running' | 'ended'; createdBy: string | null;
  createdAt: number; startedAt: number | null; endedAt: number | null; winnerId: string | null; players: TournamentPlayer[]; pairings: Pairing[];
}
export type Refused = 'not_found' | 'full' | 'started' | 'not_started' | 'too_few';
type Row = Record<string, unknown>;
type Db = Pick<PoolClient, 'query'>;
const timeOf = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Whoever left the community is no longer in it. */
const PLAYERS = `SELECT p."tournamentId", p."userId", p.seed, (p."outAt" IS NULL AND m."userId" IS NOT NULL) AS "inIt",
    COALESCE(NULLIF(m.nickname, ''), NULLIF(u."displayName", ''), u.username) AS name
  FROM game_tournament_players p JOIN game_tournaments t ON t._id = p."tournamentId" JOIN users u ON u._id = p."userId"
  LEFT JOIN members m ON m."userId" = p."userId" AND m."serverId" = t."serverId"
  WHERE p."tournamentId" = ANY($1::text[]) ORDER BY p.seed NULLS LAST, p."joinedAt", p."userId"`;

async function read(db: Db, rows: Row[]): Promise<Tournament[]> {
  const ids = rows.map((r) => String(r._id));
  const { rows: players } = await db.query(PLAYERS, [ids]);
  const { rows: wins } = await db.query('SELECT "tournamentId", round, slot, "winnerId" FROM game_tournament_wins WHERE "tournamentId" = ANY($1::text[])', [ids]);
  return rows.map((r) => {
    const of = (x: Row): boolean => x.tournamentId === r._id;
    const mine = players.filter(of);
    const entrants: Entrant[] = mine.filter((p) => p.seed !== null).map((p) => ({ userId: String(p.userId), seed: Number(p.seed), inIt: p.inIt === true }));
    const decided: Decided[] = wins.filter(of).map((w) => ({ round: Number(w.round), slot: Number(w.slot), winnerId: String(w.winnerId) }));
    return {
      id: String(r._id), name: String(r.name), game: String(r.game), places: Number(r.places),
      state: r.endedAt !== null ? 'ended' : r.startedAt !== null ? 'running' : 'open',
      createdBy: r.createdBy === null ? null : String(r.createdBy), createdAt: Number(r.createdAt), startedAt: timeOf(r.startedAt), endedAt: timeOf(r.endedAt),
      winnerId: r.winnerId === null ? null : String(r.winnerId),
      players: mine.map((p) => ({ userId: String(p.userId), name: String(p.name), inIt: p.inIt === true })),
      pairings: r.bracket === null ? [] : bracketOf(Number(r.bracket), entrants, decided),
    };
  });
}

/** Ends a tournament whose last round is decided. */
async function settle(db: Db, t: Tournament): Promise<Tournament> {
  const winnerId = t.state === 'running' ? championOf(t.pairings) : undefined;
  if (winnerId === undefined) return t;
  const endedAt = Date.now();
  await db.query('UPDATE game_tournaments SET "endedAt" = $2, "winnerId" = $3 WHERE _id = $1 AND "endedAt" IS NULL', [t.id, endedAt, winnerId]);
  return { ...t, state: 'ended', endedAt, winnerId };
}

class TournamentRepository {
  async listOf(serverId: string): Promise<Tournament[]> {
    const { rows } = await pool.query('SELECT * FROM game_tournaments WHERE "serverId" = $1 ORDER BY "endedAt" IS NOT NULL, "createdAt" DESC, _id LIMIT $2', [serverId, SHOWN]);
    const all: Tournament[] = [];
    for (const t of await read(pool, rows)) all.push(await settle(pool, t));
    return all;
  }

  /** Runs `change` while nobody else changes this tournament, and returns it as it is then. */
  private change(serverId: string, id: string, change: (db: PoolClient, t: Tournament) => Promise<Refused | null>): Promise<Tournament | Refused> {
    return withTransaction(async (client) => {
      const row = async () => (await client.query('SELECT * FROM game_tournaments WHERE _id = $1 AND "serverId" = $2 FOR UPDATE', [id, serverId])).rows;
      const [now] = await read(client, await row());
      if (!now) return 'not_found';
      const refused = await change(client, now);
      if (refused) return refused;
      const [then] = await read(client, await row());
      return then ? settle(client, then) : 'not_found';
    });
  }

  async create(serverId: string, by: string, of: { name: string; game: string; places: number }): Promise<Tournament | Refused> {
    return withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`game_tournaments:${serverId}`]);
      const { rows: [n] } = await client.query('SELECT count(*)::int AS n FROM game_tournaments WHERE "serverId" = $1 AND "endedAt" IS NULL', [serverId]);
      if (Number(n?.n) >= MAX_RUNNING) return 'full';
      const { rows } = await client.query(
        `INSERT INTO game_tournaments (_id, "serverId", "createdBy", name, game, places, "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [uuidv4(), serverId, by, of.name, of.game, of.places, Date.now()]);
      return (await read(client, rows))[0] ?? 'not_found';
    });
  }

  async join(serverId: string, id: string, userId: string): Promise<Tournament | Refused> {
    return this.change(serverId, id, async (db, t) => {
      if (t.state !== 'open') return 'started';
      if (t.players.some((p) => p.userId === userId)) return null;
      if (t.players.length >= t.places) return 'full';
      await db.query('INSERT INTO game_tournament_players ("tournamentId", "userId", "joinedAt") VALUES ($1, $2, $3)', [id, userId, Date.now()]);
      return null;
    });
  }

  /** Before the start the place is free again; after it the opponent goes on. */
  async leave(serverId: string, id: string, userId: string): Promise<Tournament | Refused> {
    return this.change(serverId, id, async (db, t) => {
      if (t.state === 'ended') return 'started';
      const { rowCount } = t.state === 'open'
        ? await db.query('DELETE FROM game_tournament_players WHERE "tournamentId" = $1 AND "userId" = $2', [id, userId])
        : await db.query('UPDATE game_tournament_players SET "outAt" = COALESCE("outAt", $3) WHERE "tournamentId" = $1 AND "userId" = $2', [id, userId, Date.now()]);
      return rowCount ? null : 'not_found';
    });
  }

  /** Draws the places by lot among those who are still members. */
  async start(serverId: string, id: string): Promise<Tournament | Refused> {
    return this.change(serverId, id, async (db, t) => {
      if (t.state !== 'open') return 'started';
      const lots = t.players.filter((p) => p.inIt).map((p) => p.userId);
      if (lots.length < 2) return 'too_few';
      for (let i = lots.length - 1; i > 0; i--) { const j = randomInt(i + 1); [lots[i], lots[j]] = [lots[j] as string, lots[i] as string]; }
      await db.query('DELETE FROM game_tournament_players WHERE "tournamentId" = $1 AND "userId" <> ALL($2::text[])', [id, lots]);
      await db.query(
        `UPDATE game_tournament_players p SET seed = x.seed - 1 FROM unnest($2::text[]) WITH ORDINALITY AS x("userId", seed)
         WHERE p."tournamentId" = $1 AND p."userId" = x."userId"`, [id, lots]);
      await db.query('UPDATE game_tournaments SET "startedAt" = $2, bracket = $3 WHERE _id = $1', [id, Date.now(), bracketSize(lots.length)]);
      return null;
    });
  }

  async remove(serverId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM game_tournaments WHERE _id = $1 AND "serverId" = $2', [id, serverId])).rowCount ?? 0) > 0;
  }

  /**
   * A round that was kept decides the pairing of its two players, in every running tournament of its game in that community
   * where they meet now. It counts only when exactly these two played, it began after the start, and one of them won.
   */
  async decideBy(resultId: string): Promise<string | null> {
    const { rows } = await pool.query(
      `SELECT r."serverId", r.game, r."startedAt", p."userId", p.won FROM game_results r JOIN game_result_players p ON p."resultId" = r._id WHERE r._id = $1`, [resultId]);
    const winners = rows.filter((r) => r.won === true);
    const [round] = rows;
    if (!round || rows.length !== 2 || winners.length !== 1) return null;
    const [serverId, winnerId] = [String(round.serverId), String(winners[0]?.userId)];
    const met = rows.map((r) => String(r.userId));
    const { rows: running } = await pool.query(
      `SELECT _id FROM game_tournaments t WHERE "serverId" = $1 AND game = $2 AND "endedAt" IS NULL AND "startedAt" <= $3
         AND 2 = (SELECT count(*) FROM game_tournament_players p WHERE p."tournamentId" = t._id AND p."userId" = ANY($4::text[]))`,
      [serverId, round.game, round.startedAt, met]);
    let any = false;
    for (const { _id } of running) {
      await this.change(serverId, String(_id), async (db, t) => {
        const pairing = t.pairings.find((p) => p.state === 'ready' && met.includes(String(p.a)) && met.includes(String(p.b)));
        if (t.state !== 'running' || !pairing) return 'not_started';
        await db.query('INSERT INTO game_tournament_wins ("tournamentId", round, slot, "winnerId", "resultId") VALUES ($1, $2, $3, $4, $5)',
          [t.id, pairing.round, pairing.slot, winnerId, resultId]);
        any = true;
        return null;
      });
    }
    return any ? serverId : null;
  }
}

export default new TournamentRepository();
