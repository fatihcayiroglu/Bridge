// Saving a drawing session as a channel's whiteboard, and opening one again (D10-11-07, draw-together.ts).
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const findChannel = jest.fn();
const canViewChannel = jest.fn();
const resolvePermissions = jest.fn();
const boards = { find: jest.fn(), create: jest.fn(), change: jest.fn(), version: jest.fn() };

jest.mock('../db/repositories', () => ({ Channels: { findById: (...a: unknown[]) => findChannel(...a) } }));
jest.mock('../db/repositories/WhiteboardRepository', () => ({ Whiteboards: boards }));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return { PERMS: real.PERMS, hasPermission: real.hasPermission, canViewChannel: (...a: unknown[]) => canViewChannel(...a), resolvePermissions: (...a: unknown[]) => resolvePermissions(...a) };
});
jest.mock('../lib/redisAdapter', () => ({
  isRedisAvailable: () => false,
  cache: { withKeyLock: async <T>(_k: string, fn: () => Promise<T>) => fn(), getAuthoritative: jest.fn(), setAuthoritative: jest.fn(), delAuthoritative: jest.fn() },
}));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import type { Server as IOServer, Socket } from 'socket.io';
import { drawSessions } from '../socket/handlers/activities/draw-store';
import { registerDrawTogetherHandlers } from '../socket/handlers/activities/draw-together';
import { PERMS } from '../lib/permissions';

type Emission = { room?: string; event: string; data: unknown };
const CH = 'canvas-b';
const SESSION = 'session-b';
const ioEmissions: Emission[] = [];
const io = { to: (room: string) => ({ emit: (event: string, data: unknown) => { ioEmissions.push({ room, event, data }); return true; } }) } as unknown as IOServer;

function makeSocket(id: string) {
  const handlers = new Map<string, (p?: unknown) => Promise<void>>();
  const self: Emission[] = [];
  const rooms = new Set<string>([`voice:${CH}`]);
  const shape = {
    id, rooms,
    on(event: string, fn: (p?: unknown) => Promise<void>) { handlers.set(event, fn); },
    join(room: string) { rooms.add(room); }, leave(room: string) { rooms.delete(room); },
    emit(event: string, data: unknown) { self.push({ event, data }); return true; },
    to(room: string) { return { emit: (event: string, data: unknown) => { ioEmissions.push({ room, event, data }); return true; } }; },
  };
  return { self, rooms, trigger: async (e: string, p?: unknown) => { await handlers.get(e)?.(p); }, asSocket: shape as unknown as Socket };
}

const host = { _id: 'host', displayName: 'Host', avatarColor: '#111111' };
const guest = { _id: 'guest', displayName: 'Guest', avatarColor: '#222222' };
const WRITER = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.SEND_MESSAGES;
const pen = (id: string, userId: string) => ({ channelId: CH, id, tool: 'pen', color: '#ff0000', size: 4, opacity: 1, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], userId });

async function session() {
  const a = makeSocket('sock-host');
  registerDrawTogetherHandlers(a.asSocket, io, host);
  await a.trigger('draw:join', { channelId: CH, sessionId: SESSION });
  const b = makeSocket('sock-guest');
  registerDrawTogetherHandlers(b.asSocket, io, guest);
  await b.trigger('draw:join', { channelId: CH, sessionId: SESSION });
  for (const [s, id] of [[a, 's1'], [b, 's2']] as const) {
    await s.trigger('draw:stroke', pen(id, ''));
    await s.trigger('draw:stroke-end', { channelId: CH, strokeId: id });
  }
  a.self.length = 0; b.self.length = 0; ioEmissions.length = 0;
  return { a, b };
}
const codes = (self: Emission[]) => self.filter((e) => e.event === 'draw:board-error').map((e) => (e.data as { code: string }).code);

beforeEach(() => {
  jest.clearAllMocks();
  drawSessions.clear();
  ioEmissions.length = 0;
  findChannel.mockResolvedValue({ _id: CH, serverId: 'srv' });
  canViewChannel.mockResolvedValue(true);
  resolvePermissions.mockResolvedValue(WRITER);
});

describe('draw:save-board', () => {
  it('keeps every finished stroke without who drew it, and tells everybody in the session', async () => {
    const { b } = await session();
    boards.create.mockImplementation(async (channelId: string, title: string, strokes: unknown[], by: string) =>
      ({ ok: true, value: { id: 'w1', channelId, title, strokeCount: strokes.length, version: 1, createdBy: by, createdAt: 1, updatedAt: 1, strokes } }));
    await b.trigger('draw:save-board', { channelId: CH, title: ' Plan ' });
    expect(boards.create).toHaveBeenCalledTimes(1);
    const [channelId, title, strokes, by] = boards.create.mock.calls[0]!;
    expect([channelId, title, by]).toEqual([CH, 'Plan', 'guest']);
    expect(strokes).toEqual([
      { tool: 'pen', color: '#ff0000', size: 4, opacity: 1, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
      { tool: 'pen', color: '#ff0000', size: 4, opacity: 1, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
    ]);
    const saved = ioEmissions.find((e) => e.event === 'draw:board-saved');
    expect(saved?.room).toBe(`draw:${CH}`);
    // The summary goes out, never the strokes again.
    expect(saved?.data).toMatchObject({ board: { id: 'w1', title: 'Plan', strokeCount: 2 }, byUserId: 'guest' });
    expect((saved?.data as { board: object }).board).not.toHaveProperty('strokes');
  });

  it('is refused to who may only read, and without a title', async () => {
    const { b } = await session();
    resolvePermissions.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    await b.trigger('draw:save-board', { channelId: CH, title: 'x' });
    await b.trigger('draw:save-board', { channelId: CH, title: '' });
    expect(codes(b.self)).toEqual(['FORBIDDEN', 'TITLE']);
    expect(boards.create).not.toHaveBeenCalled();
  });

  it('is not heard from a socket outside the drawing', async () => {
    const outsider = makeSocket('sock-out');
    registerDrawTogetherHandlers(outsider.asSocket, io, guest);
    await outsider.trigger('draw:save-board', { channelId: CH, title: 'x' });
    expect(boards.create).not.toHaveBeenCalled();
    expect(outsider.self).toEqual([]);
  });

  it('saves over a board only for who saved it or a moderator, from the version they saw', async () => {
    const { b } = await session();
    boards.find.mockResolvedValue({ id: 'w1', createdBy: 'host', version: 2, strokes: [] });
    await b.trigger('draw:save-board', { channelId: CH, title: 'x', boardId: 'w1', version: 2 });
    expect(codes(b.self)).toEqual(['FORBIDDEN']);
    resolvePermissions.mockResolvedValue(WRITER | PERMS.MANAGE_MESSAGES);
    boards.change.mockResolvedValue({ ok: false, why: 'changed', value: {} });
    await b.trigger('draw:save-board', { channelId: CH, title: 'x', boardId: 'w1', version: 2 });
    expect(boards.change).toHaveBeenCalledWith(CH, 'w1', 2, 'x', expect.any(Array));
    expect(codes(b.self)).toEqual(['FORBIDDEN', 'CHANGED']);
    await b.trigger('draw:save-board', { channelId: CH, title: 'x', boardId: 'w1' });
    expect(codes(b.self)).toEqual(['FORBIDDEN', 'CHANGED', 'INVALID']);
  });

  it('says when the channel keeps no more boards', async () => {
    const { a } = await session();
    boards.create.mockResolvedValue({ ok: false, why: 'full' });
    await a.trigger('draw:save-board', { channelId: CH, title: 'x' });
    expect(codes(a.self)).toEqual(['FULL']);
  });
});

describe('draw:open-board', () => {
  const BOARD = { id: 'w1', title: 'Plan', version: 4, createdBy: 'guest', strokes: [
    { tool: 'line', color: '#00ff00', size: 2, opacity: 1, points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] },
    { tool: 'text', color: '#000000', size: 2, opacity: 1, points: [{ x: 5, y: 5 }], text: 'Hi' },
  ] };

  it('lets the host put a saved board in place of the drawing, for everybody', async () => {
    const { a } = await session();
    boards.find.mockResolvedValue(BOARD);
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1' });
    expect(boards.find).toHaveBeenCalledWith(CH, 'w1');
    const opened = ioEmissions.find((e) => e.event === 'draw:board-opened');
    expect(opened?.data).toEqual({ boardId: 'w1', title: 'Plan', version: 4, byUserId: 'host' });
    const state = ioEmissions.find((e) => e.event === 'draw:state');
    expect(state?.room).toBe(`draw:${CH}`);
    const strokes = (state?.data as { strokes: Array<Record<string, unknown>> }).strokes;
    expect(strokes).toHaveLength(2);
    expect(strokes[0]).toMatchObject({ tool: 'line', userId: '', displayName: '', complete: true });
    expect(strokes[1]).toMatchObject({ tool: 'text', text: 'Hi' });
    expect(drawSessions.get(CH)?.strokes).toHaveLength(2);
  });

  it('leaves nobody able to undo a stroke of the board away', async () => {
    const { a } = await session();
    boards.find.mockResolvedValue(BOARD);
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1' });
    ioEmissions.length = 0;
    await a.trigger('draw:undo', { channelId: CH });
    expect(ioEmissions.filter((e) => e.event === 'draw:undo')).toEqual([]);
    expect(drawSessions.get(CH)?.strokes).toHaveLength(2);
  });

  it('is the host\'s alone, needs the right to read, and a board of this channel', async () => {
    const { a, b } = await session();
    boards.find.mockResolvedValue(BOARD);
    await b.trigger('draw:open-board', { channelId: CH, boardId: 'w1' });
    expect(codes(b.self)).toEqual(['HOST_ONLY']);
    resolvePermissions.mockResolvedValue(PERMS.VIEW_CHANNELS);
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1' });
    resolvePermissions.mockResolvedValue(WRITER);
    boards.find.mockResolvedValue(null);
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'other' });
    await a.trigger('draw:open-board', { channelId: CH, boardId: '' });
    expect(codes(a.self)).toEqual(['FORBIDDEN', 'NOT_FOUND', 'INVALID']);
    expect(ioEmissions.filter((e) => e.event === 'draw:state')).toEqual([]);
    expect(drawSessions.get(CH)?.strokes).toHaveLength(2);
  });

  it('puts an earlier version of a board in place of the drawing, to be kept by saving it again from the board as it is (D10-20-10)', async () => {
    const { a } = await session();
    boards.find.mockResolvedValue(BOARD);
    boards.version.mockResolvedValue({ version: 2, title: 'Old plan', strokes: [BOARD.strokes[0]], savedAt: 5 });
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1', version: 2 });
    expect(boards.version).toHaveBeenCalledWith(CH, 'w1', 2);
    const opened = ioEmissions.find((e) => e.event === 'draw:board-opened');
    // The version to save from is the board's own, so that saving brings the earlier one back.
    expect(opened?.data).toEqual({ boardId: 'w1', title: 'Old plan', version: 4, earlier: 2, byUserId: 'host' });
    expect(drawSessions.get(CH)?.strokes).toHaveLength(1);
  });

  it('opens no earlier version that is not there or cannot be, and asks nothing for one that cannot be', async () => {
    const { a } = await session();
    boards.find.mockResolvedValue(BOARD);
    boards.version.mockResolvedValue(null);
    await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1', version: 3 });
    boards.version.mockClear();
    for (const version of [0, -1, 1.5, '2', null]) await a.trigger('draw:open-board', { channelId: CH, boardId: 'w1', version });
    expect(boards.version).not.toHaveBeenCalled();
    expect(codes(a.self)).toEqual(['NOT_FOUND', 'INVALID', 'INVALID', 'INVALID', 'INVALID', 'INVALID']);
    expect(ioEmissions.filter((e) => e.event === 'draw:state' || e.event === 'draw:board-opened')).toEqual([]);
  });
});
