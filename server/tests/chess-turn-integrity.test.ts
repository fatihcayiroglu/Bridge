// X-P10-G — chess turn integrity: only the seated player whose turn it is may move (an empty seat is nobody's),
// a draw needs the OTHER player's offer, and promotion is limited to Q/R/B/N.
const canViewChannel = jest.fn(async () => true);
const findChannelById = jest.fn(async () => ({ _id: 'ch-turn', serverId: 'srv-1' }));
jest.mock('../lib/permissions', () => ({ canViewChannel: (...a: unknown[]) => canViewChannel(...(a as [])) }));
jest.mock('../db/repositories', () => ({ Channels: { findById: (...a: unknown[]) => findChannelById(...(a as [])) } }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { registerChessHandlers, getChessGame, endChessSession, _clearAllGames_TEST_ONLY, _internal } from '../socket/handlers/activities/chess-arbiter';
import { chessStore } from '../socket/handlers/activities/chess-store';
import { activityStore } from '../socket/handlers/activity-store';

const CH = 'ch-turn';
const WHITE = 'user-white';
const BLACK = 'user-black';
const GUEST = 'user-guest';
type Emit = { event: string; payload: Record<string, unknown> };

function player(userId: string) {
  const handlers = new Map<string, (p: unknown) => Promise<void> | void>();
  const own: Emit[] = [];
  const room: Emit[] = [];
  const socket = {
    id: `s-${userId}`, rooms: new Set<string>([`voice:${CH}`, `channel:${CH}`]),
    on: (e: string, h: (p: unknown) => Promise<void>) => { handlers.set(e, h); },
    emit: (event: string, payload: Record<string, unknown>) => { own.push({ event, payload }); },
    join: () => {}, leave: () => {},
    to: () => ({ emit: () => {} }),
  };
  const io = { to: () => ({ emit: (event: string, payload: Record<string, unknown>) => { room.push({ event, payload }); } }) };
  registerChessHandlers(socket as never, io as never, userId);
  const send = async (event: string, payload: unknown) => { await handlers.get(event)!(payload); };
  return { own, room, send, join: () => send('chess:join', { channelId: CH }),
    move: (from: string, to: string, promoteTo?: unknown) => send('chess:move', { channelId: CH, from, to, promoteTo }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  _clearAllGames_TEST_ONLY();
  activityStore._localSessions_TEST_ONLY.clear();
});

function activeChess(sessionId: string) {
  return activityStore.set(CH, {
    activityId: 'chess', channelId: CH, serverId: 'srv-1', hostUserId: WHITE,
    startedAt: 1, participants: new Set([WHITE, BLACK, GUEST]), sessionId,
  });
}

describe('activity session authority', () => {
  it('uses the current session scope on player and spectator responses and committed moves', async () => {
    await activeChess('current');
    const white = player(WHITE);
    const black = player(BLACK);
    const guest = player(GUEST);
    const scope = { channelId: CH, sessionId: 'current' };
    await white.send('chess:join', scope);
    await black.send('chess:join', scope);
    await guest.send('chess:join', scope);
    expect(white.own.at(-1)).toMatchObject({ event: 'chess:joined', payload: { ...scope, color: 'w' } });
    expect(black.room.at(-1)).toMatchObject({ event: 'chess:started', payload: scope });
    expect(guest.own.at(-1)).toMatchObject({ event: 'chess:state', payload: { ...scope, color: null } });
    await white.send('chess:draw_offer', scope);
    expect(white.room.at(-1)).toMatchObject({ event: 'chess:draw_offered', payload: { ...scope, by: WHITE } });
    await black.send('chess:join', scope);
    expect(black.own.at(-1)).toMatchObject({ payload: { ...scope, state: { drawOfferedBy: WHITE } } });
    await white.send('chess:move', { ...scope, from: 'e2', to: 'e4' });
    expect(white.room.at(-1)).toMatchObject({ event: 'chess:move_applied', payload: { ...scope, state: { drawOfferedBy: null } } });
  });

  it('rejects joins and mutations from an earlier session in the same voice room', async () => {
    await activeChess('current');
    const white = player(WHITE);
    const black = player(BLACK);
    const guest = player(GUEST);
    const old = { channelId: CH, sessionId: 'old' };
    await guest.send('chess:join', old);
    expect(guest.own).toEqual([]);
    expect(await getChessGame(CH)).toBeNull();

    const current = { channelId: CH, sessionId: 'current' };
    await white.send('chess:join', current);
    await black.send('chess:join', current);
    await white.send('chess:draw_offer', current);
    const expected = structuredClone(await getChessGame(CH));
    expect(expected).toMatchObject({ activitySessionId: 'current', drawOfferedBy: WHITE, gameOver: false });

    await white.send('chess:move', { ...old, from: 'e2', to: 'e4' });
    await black.send('chess:draw_offer', old);
    await black.send('chess:draw_accept', old);
    await white.send('chess:resign', old);
    expect(await getChessGame(CH)).toEqual(expected);
    expect(white.room.map(event => event.event)).toEqual(['chess:draw_offered']);
    expect(black.room.map(event => event.event)).toEqual(['chess:started']);
  });

  it('refuses unscoped moves when a non-Chess activity owns the channel and a bound game exists', async () => {
    await activityStore.set(CH, {
      activityId: 'watch-together', channelId: CH, serverId: 'srv-1', hostUserId: WHITE,
      startedAt: 1, participants: new Set([WHITE, BLACK]), sessionId: 'watch-1',
    });
    await chessStore.set(CH, { ..._internal.newGame(WHITE, BLACK), activitySessionId: 'old' });
    const white = player(WHITE);
    const before = structuredClone(await getChessGame(CH));
    await white.send('chess:move', { channelId: CH, from: 'e2', to: 'e4' });
    expect(white.own).toEqual([]);
    expect(await getChessGame(CH)).toEqual(before);
  });

  it('refuses unscoped moves during the cleanup window after the activity ended', async () => {
    await activeChess('old');
    await chessStore.set(CH, { ..._internal.newGame(WHITE, BLACK), activitySessionId: 'old' });
    // Simulate endChessSession being delayed: activity removed, game still bound.
    await activityStore.del(CH);
    const white = player(WHITE);
    const before = structuredClone(await getChessGame(CH));
    await white.send('chess:move', { channelId: CH, from: 'e2', to: 'e4' });
    expect(white.own).toEqual([]);
    expect(await getChessGame(CH)).toEqual(before);
  });

  it('still allows unscoped legacy moves on an empty channel with no activity or bound game', async () => {
    const white = player(WHITE);
    const black = player(BLACK);
    await white.join();
    await black.join();
    await white.move('e2', 'e4');
    expect((await getChessGame(CH))!.moveHistory).toHaveLength(1);
  });

  it('serializes activity cleanup with a Chess move already being committed', async () => {
    await activeChess('ending');
    const white = player(WHITE);
    const black = player(BLACK);
    const scope = { channelId: CH, sessionId: 'ending' };
    await white.send('chess:join', scope);
    await black.send('chess:join', scope);

    let entered!: () => void;
    const committing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const set = chessStore.set.bind(chessStore);
    const delayedSet = jest.spyOn(chessStore, 'set').mockImplementationOnce(async (channelId, game) => {
      entered();
      await barrier;
      await set(channelId, game);
    });
    const move = white.send('chess:move', { ...scope, from: 'e2', to: 'e4' });
    try {
      await committing;
      await activityStore.del(CH);
      const cleanup = endChessSession(CH);
      release();
      await Promise.all([move, cleanup]);
      expect(await getChessGame(CH)).toBeNull();
    } finally {
      release();
      await move;
      delayedSet.mockRestore();
    }
  });

  it('preserves a board already bound to the replacement activity when cleanup arrives', async () => {
    await activeChess('replacement');
    const white = player(WHITE);
    await white.send('chess:join', { channelId: CH, sessionId: 'replacement' });
    expect(await getChessGame(CH)).toMatchObject({ activitySessionId: 'replacement', whiteUserId: WHITE });
    await endChessSession(CH);
    expect(await getChessGame(CH)).toMatchObject({ activitySessionId: 'replacement', whiteUserId: WHITE });
  });
});

describe('turns', () => {
  it('nobody can move for an empty seat: not White playing both sides, not a guest', async () => {
    const white = player(WHITE);
    await white.join();
    await white.move('e2', 'e4');            // White may not even move before there is an opponent
    expect(white.room).toEqual([]);
    expect(white.own.at(-1)).toMatchObject({ event: 'chess:invalid' });
    const game = (await getChessGame(CH))!;
    expect(game.moveHistory).toHaveLength(0);

    // Even if a game is at Black's turn with no Black seated, neither White nor a guest may move Black.
    await chessStore.set(CH, { ...game, turn: 'b' });
    const guest = player(GUEST);
    await white.move('e7', 'e5');
    await guest.move('e7', 'e5');
    expect((await getChessGame(CH))!.moveHistory).toHaveLength(0);
  });

  it('with both seated, only the player to move is accepted; guests are refused', async () => {
    const white = player(WHITE); await white.join();
    const black = player(BLACK); await black.join();
    const guest = player(GUEST); await guest.join();
    expect(guest.own.at(-1)).toMatchObject({ event: 'chess:state', payload: { color: null } });
    await black.move('e7', 'e5');
    await guest.move('e2', 'e4');
    expect((await getChessGame(CH))!.moveHistory).toHaveLength(0);
    await white.move('e2', 'e4');
    await black.move('e7', 'e5');
    expect((await getChessGame(CH))!.moveHistory.map((m) => m.notation)).toEqual(['e2e4', 'e7e5']);
  });
});

describe('draws', () => {
  async function seated() {
    const white = player(WHITE); await white.join();
    const black = player(BLACK); await black.join();
    return { white, black };
  }

  it('accepting without an offer, or accepting your own offer, does nothing', async () => {
    const { white, black } = await seated();
    await black.send('chess:draw_accept', { channelId: CH });
    expect(await getChessGame(CH)).toBeTruthy();
    await white.send('chess:draw_offer', { channelId: CH });
    await white.send('chess:draw_accept', { channelId: CH });
    expect(await getChessGame(CH)).toBeTruthy();
    expect(white.room.filter((e) => e.event === 'chess:game_over')).toEqual([]);
  });

  it("the opponent's offer can be accepted, and a move withdraws it", async () => {
    const { white, black } = await seated();
    await white.send('chess:draw_offer', { channelId: CH });
    await white.move('e2', 'e4');
    await black.send('chess:draw_accept', { channelId: CH });
    expect(await getChessGame(CH)).toBeTruthy();       // the move ended the offer
    await black.send('chess:draw_offer', { channelId: CH });
    await white.send('chess:draw_accept', { channelId: CH });
    expect(white.room.at(-1)).toMatchObject({ event: 'chess:game_over', payload: { result: 'draw' } });
    expect(await getChessGame(CH)).toBeFalsy();
  });
});

describe('promotion', () => {
  const empty = (): (string | null)[][] => Array.from({ length: 8 }, () => Array<string | null>(8).fill(null));
  async function promotionPosition() {
    const board = empty();
    board[1]![0] = 'wP'; board[7]![7] = 'wK'; board[0]![7] = 'bK';
    await chessStore.set(CH, { ..._internal.newGame(WHITE, BLACK), board: board as never });
  }

  it.each(['K', 'P', 'X', 'q', {}])('refuses promoting to %p and leaves the board unchanged', async (piece) => {
    await promotionPosition();
    const white = player(WHITE);
    await white.move('a7', 'a8', piece);
    expect(white.own.at(-1)).toMatchObject({ event: 'chess:invalid' });
    expect((await getChessGame(CH))!.board[1]![0]).toBe('wP');
  });

  it.each([[undefined, 'wQ'], ['Q', 'wQ'], ['R', 'wR'], ['B', 'wB'], ['N', 'wN']])('promotes %p to %s', async (piece, expected) => {
    await promotionPosition();
    const white = player(WHITE);
    await white.move('a7', 'a8', piece);
    expect(white.room[0]).toMatchObject({ event: 'chess:move_applied' });
    expect((await getChessGame(CH))?.board[0]![0] ?? (white.room[0]!.payload.state as { board: string[][] }).board[0]![0]).toBe(expected);
  });
});
