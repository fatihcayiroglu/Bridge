// server/lib/social-world/game-host.ts
//
// Runs the ten games behind the portals of the social world. A channel has at most one match per game, which this
// node simulates; players only send intents (games/match.ts checks order, rate and form).
//
//   · a seat belongs to a connection that stands in the channel's world. Leaving the world by any path (voice left,
//     removed by a moderator, lease run out) ends the seat within one tick; losing the connection keeps it for the
//     match's grace period, and entering the portal again takes it back;
//   · a player sits at one match at a time;
//   · every player gets their own view, so hidden information never reaches a client that must not have it;
//   · a match lives in this process. While it runs, a lease in the shared store keeps other nodes from opening a
//     second one for the same channel;
//   · whoever stands in the world may watch a match instead of playing. They see what no player has to themselves, take
//     no seat, and the players are told how many watch. A game that lives from what is hidden cannot be watched;
//   · how a round ended is kept (GameResultRepository), once, with everybody who began it: who leaves has played too;
//   · a game that fails is closed; it never takes the server down with it.

import { randomInt } from 'node:crypto';
import type { HandlerSocket } from '../../socket/handler-contracts';
import { GameResults, Tournaments } from '../../db/repositories';
import { FORFEIT } from '../../db/repositories/GameResultRepository';
import logger from '../logger';
import { NODE_ID } from '../nodeLiveness';
import { cache } from '../redisAdapter';
import { GAME_MODULES } from './games/index';
import { gameModule } from './game-engine';
import { GameMatch } from './games/match';

export const TICK_MS = 50;
/**
 * Time for the matches. Not the time of day: that one can be set back, which would stop every match until it has caught
 * up, or forward, which would empty the seats.
 */
const steadyNow = (): number => performance.now();
/** Views go out on every second step: ten per second. */
const SEND_EVERY = 2;
export const MAX_TABLES = 64;
const LEASE_S = 30;
const LEASE_RENEW_MS = 10_000;
const NO_GAME = 'NOT_IN_GAME';

export type CloseReason = 'left' | 'replaced' | 'error' | 'ended';
type GameSocket = Pick<HandlerSocket, 'id' | 'rooms' | 'emit'>;
interface Seat { socket: GameSocket | null; name: string; generation: string; sent: string }
interface Watcher { socket: GameSocket; sent: string }
interface Table {
  channelId: string; room: string; game: string; match: GameMatch<unknown, unknown>;
  seats: Map<string, Seat>; watchers: Map<string, Watcher>; leasedAt: number; ticks: number;
  /** The round that is being played and was not kept yet. */
  running: { players: string[]; startedAt: number } | null;
}

/** A refusal with a code for the client. */
export class GameRefusal extends Error {}

const tables = new Map<string, Table>();
let ticker: ReturnType<typeof setInterval> | null = null;

export const isGame = (game: unknown): game is string => GAME_MODULES.some(m => m.id === game);
/** The games two people can play against each other. Who escapes, escapes together. */
export const DUELS: readonly string[] = GAME_MODULES.filter(m => m.minPlayers <= 2 && m.id !== 'escape-room').map(m => m.id);

/** Says that something changed, not what: whoever hears it asks. */
export function tournamentsChanged(io: { to(room: string): { emit(event: string, payload: unknown): void } } | undefined, serverId: string): void {
  io?.to(`server:${serverId}`).emit('tournaments:changed', { serverId });
}

let tournamentMoved: (serverId: string) => void = () => {};
/** Who is told when a round decided something in a tournament of a community. */
export function onTournamentMoved(tell: (serverId: string) => void): void { tournamentMoved = tell; }
export const openTables = (): number => tables.size;
const closed = (table: Table, socket: GameSocket | null, reason: CloseReason): void => {
  socket?.emit('world:game-closed', { channelId: table.channelId, game: table.game, reason });
};
function close(table: Table): void {
  tables.delete(`${table.channelId}:${table.game}`);
  for (const { socket } of table.watchers.values()) closed(table, socket, 'ended');
  table.watchers.clear();
}
/** Ends the watching of this user, wherever that is. */
function unwatch(userId: string, socketId?: string): boolean {
  for (const table of tables.values()) {
    const watcher = table.watchers.get(userId);
    if (!watcher || (socketId && watcher.socket.id !== socketId)) continue;
    table.watchers.delete(userId);
    closed(table, watcher.socket, 'left');
    return true;
  }
  return false;
}
const tableOf = (userId: string): Table | undefined => [...tables.values()].find(t => t.seats.has(userId));
/** Whether this user may come back to the game without standing at its portal. */
export const holdsSeat = (channelId: string, game: string, userId: string): boolean =>
  tables.get(`${channelId}:${game}`)?.seats.has(userId) ?? false;

function guard<T>(table: Table, body: () => T): T {
  try {
    return body();
  } catch (err) {
    // The match and the games refuse with a plain Error(code); anything else is a defect in a game.
    if (err instanceof Error && err.constructor === Error && /^[a-z_]{1,40}$/.test(err.message)) throw new GameRefusal(err.message.toUpperCase());
    logger.error({ event: 'socialworld.game_failed', game: table.game, channelId: table.channelId, err }, '[socialworld] game closed after an error');
    for (const userId of [...table.seats.keys()]) forget(table, userId, 'error');
    close(table);
    throw new GameRefusal('GAME_FAILED');
  }
}

function forget(table: Table, userId: string, reason: CloseReason): void {
  const seat = table.seats.get(userId);
  if (!seat) return;
  table.seats.delete(userId);
  closed(table, seat.socket, reason);
}

/** Keeps how the round ended, if it has. A game goes on whether or not that could be written. */
function keepRound(table: Table): void {
  const { running, match, channelId, game } = table;
  const { result } = match;
  if (!running || match.phase !== 'finished' || !result) return;
  table.running = null;
  const players = running.players.map((userId) => {
    const score = result.scores[userId];
    return { userId, score: typeof score === 'number' && Number.isFinite(score) ? Math.round(score) : null, won: result.winners.includes(userId) };
  });
  // Many games end by their own rules when all but one have gone. That is nobody's victory either.
  const alone = running.players.filter((userId) => match.isMember(userId)).length < 2;
  GameResults.keep({ channelId, game, reason: alone ? FORFEIT : result.reason ?? null, startedAt: running.startedAt, endedAt: Date.now(), players })
    .then(async (id) => { const serverId = id && await Tournaments.decideBy(id); if (serverId) tournamentMoved(serverId); })
    .catch((err: unknown) =>
    logger.error({ event: 'socialworld.result_lost', game, channelId, err }, '[socialworld] the result of a round was not kept'));
}

function unseat(table: Table, userId: string, reason: CloseReason): void {
  const seat = table.seats.get(userId);
  if (!seat) return;
  forget(table, userId, reason);
  if (table.match.isMember(userId)) guard(table, () => table.match.leave(userId, seat.generation));
  keepRound(table);
  if (table.match.empty) close(table);
}

function send(table: Table): void {
  const m = table.match;
  const tell = (to: { socket: GameSocket | null; sent: string }, you: string, state: ReturnType<typeof m.publicState>, watching: boolean): void => {
    if (!to.socket) return;
    const players = state.players.map(p => ({ ...p, name: table.seats.get(p.id)?.name ?? '' }));
    const payload = {
      channelId: table.channelId, game: table.game, phase: m.phase, round: m.round, host: m.host, you,
      minPlayers: m.module.minPlayers, maxPlayers: m.module.maxPlayers, watching, watchers: table.watchers.size, ...state, players,
    };
    const text = JSON.stringify(payload);
    if (text === to.sent) return;
    to.sent = text;
    to.socket.emit('world:game', payload);
  };
  for (const [userId, seat] of table.seats) if (seat.socket) tell(seat, userId, m.publicState(userId), false);
  if (table.watchers.size === 0) return;
  const seen = m.watched();
  for (const [userId, watcher] of table.watchers) tell(watcher, userId, seen, true);
}

/** One simulation step of every match. Exported for tests; the server runs it every TICK_MS. */
export function tickGames(): void {
  const now = steadyNow();
  for (const table of [...tables.values()]) {
    try {
      for (const [userId, seat] of [...table.seats]) {
        if (!table.match.isMember(userId)) forget(table, userId, 'left');
        else if (seat.socket && !seat.socket.rooms.has(table.room)) unseat(table, userId, 'left');
        else if (seat.socket) guard(table, () => table.match.heartbeat(userId, seat.generation));
      }
      for (const [userId, { socket }] of [...table.watchers]) if (!socket.rooms.has(table.room)) unwatch(userId);
      guard(table, () => table.match.advance());
      keepRound(table);
      if (table.match.empty) {
        close(table);
        continue;
      }
      if (table.ticks++ % SEND_EVERY === 0) guard(table, () => send(table));
    } catch (err) {
      if (!(err instanceof GameRefusal)) throw err;
      continue; // Already reported and closed.
    }
    if (now - table.leasedAt >= LEASE_RENEW_MS) {
      table.leasedAt = now;
      cache.setAuthoritative(leaseKey(table.channelId, table.game), NODE_ID, LEASE_S).catch((err: unknown) =>
        logger.warn({ event: 'socialworld.game_lease_failed', channelId: table.channelId, err }, '[socialworld] game lease not renewed'));
    }
  }
  if (tables.size === 0 && ticker) { clearInterval(ticker); ticker = null; }
}

const leaseKey = (channelId: string, game: string): string => `socialworld:game:${channelId}:${game}`;

/**
 * Shows the channel's match of `game` to somebody who does not play it. Sitting at another match ends with it: one
 * person is at one game.
 */
export async function watchGame(channelId: string, room: string, game: string, userId: string, socket: GameSocket): Promise<void> {
  if (GAME_MODULES.find(m => m.id === game)?.secret) throw new GameRefusal('SECRET');
  const key = `${channelId}:${game}`;
  if (!tables.has(key)) {
    const at = await cache.getAuthoritative<string>(leaseKey(channelId, game));
    if (at !== null && at !== NODE_ID) throw new GameRefusal('OTHER_NODE');
  }
  const table = tables.get(key);
  if (!table) throw new GameRefusal('NOBODY_PLAYS');
  if (!socket.rooms.has(room)) throw new GameRefusal('NOT_IN_WORLD');
  if (table.seats.has(userId)) throw new GameRefusal('PLAYING');
  const other = tableOf(userId);
  if (other) unseat(other, userId, 'left');
  unwatch(userId);
  table.watchers.set(userId, { socket, sent: '' });
  send(table);
}

/** Takes a seat at the channel's match of `game`, opening the match if there is none, or takes the old seat back. */
export async function enterGame(channelId: string, room: string, game: string, user: { id: string; name: string }, socket: GameSocket): Promise<void> {
  const lease = leaseKey(channelId, game);
  if (!(await cache.setIfAbsentAuthoritative(lease, NODE_ID, LEASE_S)) && (await cache.getAuthoritative<string>(lease)) !== NODE_ID) {
    throw new GameRefusal('OTHER_NODE');
  }
  // The world may have been left while this waited.
  if (!socket.rooms.has(room)) throw new GameRefusal('NOT_IN_WORLD');
  // The rules that decide here: TypeScript, or the Rust core beside them or in their place (game-engine.ts).
  const module = gameModule(GAME_MODULES, game);
  if (!module) throw new GameRefusal('INVALID');
  const key = `${channelId}:${game}`;
  let table = tables.get(key);
  if (!table) {
    if (tables.size >= MAX_TABLES) throw new GameRefusal('BUSY');
    table = {
      channelId, room, game, seats: new Map(), watchers: new Map(), leasedAt: steadyNow(), ticks: 0, running: null,
      match: new GameMatch<unknown, unknown>(module, 'match', steadyNow, () => randomInt(2 ** 32), { tickMs: TICK_MS }),
    };
  }
  const target = table;
  const generation = guard(target, () => target.match.join(user.id)); // Refused when full or already playing.
  const current = tableOf(user.id);
  if (current && current !== target) unseat(current, user.id, 'left');
  target.watchers.delete(user.id);
  unwatch(user.id);
  const previous = target.seats.get(user.id);
  if (previous?.socket && previous.socket.id !== socket.id) forget(target, user.id, 'replaced');
  target.seats.set(user.id, { socket, name: user.name, generation, sent: '' });
  tables.set(key, target);
  if (!ticker) {
    ticker = setInterval(tickGames, TICK_MS);
    ticker.unref();
  }
  send(target);
}

/** The match this very connection plays in, in this channel. */
function mine(channelId: string, userId: string, socket: GameSocket): { table: Table; seat: Seat } {
  const table = tableOf(userId);
  const seat = table?.seats.get(userId);
  if (!table || !seat || table.channelId !== channelId || seat.socket?.id !== socket.id || !socket.rooms.has(table.room)) throw new GameRefusal(NO_GAME);
  return { table, seat };
}

/**
 * Starts the first round, or another one after a finished round. Only the match's host may. `setup` is the host's choice
 * (a community's course) read again by the game: left out, the last choice stays; null, the game plays without one.
 */
export function startGame(channelId: string, userId: string, socket: GameSocket, setup?: unknown): void {
  const { table, seat } = mine(channelId, userId, socket);
  keepRound(table);
  guard(table, () => (table.match.phase === 'finished'
    ? table.match.restart(userId, seat.generation, setup)
    : table.match.start(userId, seat.generation, setup)));
  table.running = { players: table.match.playerIds, startedAt: Date.now() };
  send(table);
}

export function playGame(channelId: string, userId: string, socket: GameSocket, sequence: unknown, input: unknown): void {
  const { table, seat } = mine(channelId, userId, socket);
  guard(table, () => table.match.input(userId, seat.generation, sequence, input));
  keepRound(table); // Before anybody can leave a round that is lost.
}

export function leaveGame(channelId: string, userId: string, socket: GameSocket): void {
  if (unwatch(userId, socket.id)) return;
  unseat(mine(channelId, userId, socket).table, userId, 'left');
}

/** The connection is gone; its seat waits for the match's grace period. */
export function disconnectGame(userId: string, socket: GameSocket): void {
  unwatch(userId, socket.id);
  const seat = tableOf(userId)?.seats.get(userId);
  if (seat?.socket?.id === socket.id) seat.socket = null;
}
