// server/tests/activities-chess-cleanup.test.ts
// Round 9: chess game state is channel-scoped (chessStore) but the activity
// lifecycle owner never deleted it. After the last participant left, a finished
// activity left a stale game behind; the next activity in the same channel could
// inherit other players' seats. These tests exercise the REAL activity handler
// and the REAL in-memory chess store.

'use strict';
process.env.NODE_ENV = 'test';

const mockValidate = jest.fn(() => ({ valid: true }));
const mockResolvePerms = jest.fn(async () => 0x500);
const mockHasPerm = jest.fn(() => true);
const mockFindChannel = jest.fn();

jest.mock('../middleware/validate', () => ({
  validateSocketPayload: (...a: unknown[]) => mockValidate(...(a as [])),
  socketSchemas: { activityStart: {}, activityJoin: {}, activityChannelId: {} },
}));

jest.mock('../lib/permissions', () => ({
  resolvePermissions: (...a: unknown[]) => mockResolvePerms(...(a as [])),
  hasPermission: (...a: unknown[]) => mockHasPerm(...(a as [])),
  PERMS: { VIEW_CHANNELS: 0x400, CONNECT: 0x100 },
}));

jest.mock('../db/repositories', () => ({
  Channels: { findById: (...a: unknown[]) => mockFindChannel(...(a as [])) },
}));

jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../socket/handlers/activities/watch-together', () => ({
  detachWatchSocket: jest.fn(async () => {}),
  endWatchSession: jest.fn(async () => {}),
}));
jest.mock('../socket/handlers/activities/draw-together', () => ({
  detachDrawSocket: jest.fn(async () => {}),
  endDrawSession: jest.fn(async () => {}),
}));

import { registerActivityHandlers } from '../socket/handlers/activities';
import { chessStore } from '../socket/handlers/activities/chess-store';
import { newGame, getChessGame } from '../socket/handlers/activities/chess-arbiter';

type Emitted = { ev: string; data: unknown; room?: string };

let _socketN = 0;
function makeSocket() {
  const handlers: Record<string, (p: unknown) => unknown> = {};
  const emitted: Emitted[] = [];
  return {
    id: `chess-cleanup-socket-${++_socketN}`,
    rooms: { has: jest.fn(() => true) },
    on(ev: string, fn: (p: unknown) => unknown) { handlers[ev] = fn; },
    emit(ev: string, data?: unknown) { emitted.push({ ev, data }); },
    join() {}, leave() {},
    _emitted: emitted,
    async _trigger(ev: string, payload: unknown) { return handlers[ev]?.(payload); },
  };
}

function makeIo() {
  const emitted: Emitted[] = [];
  return {
    _emitted: emitted,
    to(room: string) {
      return { emit(ev: string, data: unknown) { emitted.push({ ev, data, room }); } };
    },
  };
}

let _n = 0;
const uniqueChannel = () => `ch-chess-clean-${Date.now()}-${++_n}`;
const HOST = 'chess-host';

function wire(userId: string, io: ReturnType<typeof makeIo>) {
  const socket = makeSocket();
  registerActivityHandlers(socket as never, io as never, userId);
  return socket;
}

describe('activity lifecycle cleans channel-scoped chess state', () => {
  beforeEach(() => {
    chessStore._clearMemGames_TEST_ONLY();
    mockFindChannel.mockResolvedValue({ serverId: 'srv-1' });
  });

  test('last participant leaving deletes the chess game (no orphan state for the next activity)', async () => {
    const ch = uniqueChannel();
    const io = makeIo();
    const host = wire(HOST, io);

    await host._trigger('activity:start', { activityId: 'chess', channelId: ch, serverId: 'srv-1' });
    // A game was actually created/played in the channel.
    await chessStore.set(ch, newGame(HOST, null));
    expect(await getChessGame(ch)).not.toBeNull();

    await host._trigger('activity:leave', { channelId: ch });

    expect(io._emitted.some(e => e.ev === 'activity:ended' && e.data && (e.data as { channelId: string }).channelId === ch)).toBe(true);
    expect(await getChessGame(ch)).toBeNull();
  });

  test('starting a new activity clears a stale chess game from the previous one', async () => {
    const ch = uniqueChannel();
    const io = makeIo();
    // Stale game left by a previous activity in this channel.
    await chessStore.set(ch, newGame('old-white', 'old-black'));

    const host = wire(HOST, io);
    await host._trigger('activity:start', { activityId: 'watch-together', channelId: ch, serverId: 'srv-1' });

    expect(await getChessGame(ch)).toBeNull();
  });
});
