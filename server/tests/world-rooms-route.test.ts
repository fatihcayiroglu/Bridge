// Unit tests covering all branches of server/routes/worldRooms.ts (D10-09-03, D10-09-09, D10-20-04).
import express from 'express';
import request from 'supertest';

const mockAuditLog = jest.fn();
const mockChannelsFindById = jest.fn();
const mockMembersFindOne = jest.fn();
const mockResolvePermissions = jest.fn();
const mockWorldRooms = {
  of: jest.fn(),
  versions: jest.fn(),
  version: jest.fn(),
  keep: jest.fn(),
};
const mockParseRoom = jest.fn();
const mockRoomChanged = jest.fn();
const mockLoggerWarn = jest.fn();
let mockWorldOn = true;
let mockUser: { id: string; username?: string } = { id: 'u1', username: 'ada' };

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = mockUser;
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: { write: () => (_req: unknown, _res: unknown, next: () => void) => next() },
}));
jest.mock('../db/repositories', () => ({
  Auth: { insertAuditLog: (...args: unknown[]) => mockAuditLog(...args) },
  Channels: { findById: (...args: unknown[]) => mockChannelsFindById(...args) },
  Members: { findOne: (...args: unknown[]) => mockMembersFindOne(...args) },
}));
jest.mock('../db/repositories/WorldRoomRepository', () => ({
  get WorldRooms() { return mockWorldRooms; },
}));
jest.mock('../lib/permissions', () => ({
  PERMS: { VIEW_CHANNELS: 1 << 0, MANAGE_CHANNELS: 1 << 1 },
  hasPermission: (perms: number, bit: number) => (perms & bit) !== 0,
  resolvePermissions: (...args: unknown[]) => mockResolvePermissions(...args),
}));
jest.mock('../lib/social-world/room-decor', () => ({
  parseRoom: (...args: unknown[]) => mockParseRoom(...args),
}));
jest.mock('../socket/handlers/social-world', () => ({
  socialWorldEnabled: () => mockWorldOn,
  roomChanged: (...args: unknown[]) => mockRoomChanged(...args),
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { warn: (...args: unknown[]) => mockLoggerWarn(...args) },
}));

import worldRoomsRouter from '../routes/worldRooms';

const VIEW = 1 << 0;
const MANAGE = 1 << 1;

function makeApp(withIo = true) {
  const app = express().use(express.json()).use('/channels', worldRoomsRouter);
  if (withIo) app.set('io', { to: jest.fn() });
  return app;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockWorldOn = true;
  mockUser = { id: 'u1', username: 'ada' };
  mockChannelsFindById.mockResolvedValue({ id: 'ch1', serverId: 's1', type: 'voice' });
  mockMembersFindOne.mockResolvedValue({ userId: 'u1', serverId: 's1' });
  mockResolvePermissions.mockResolvedValue(VIEW | MANAGE);
  mockAuditLog.mockResolvedValue(undefined);
  mockRoomChanged.mockResolvedValue(undefined);
});

describe('worldRooms routes', () => {
  it('returns the room and permissions, and guards world-off / channel / membership / view perm', async () => {
    const app = makeApp();
    mockWorldRooms.of.mockResolvedValueOnce({ theme: 'plaza', items: [], version: 2, updatedAt: 100 });
    await request(app).get('/channels/ch1/world-room').expect(200, {
      theme: 'plaza', items: [], version: 2, updatedAt: 100, may: { change: true },
    });

    mockWorldOn = false;
    await request(app).get('/channels/ch1/world-room').expect(404);
    mockWorldOn = true;

    mockChannelsFindById.mockResolvedValueOnce(null);
    await request(app).get('/channels/ch1/world-room').expect(404);

    mockChannelsFindById.mockResolvedValueOnce({ id: 'ch1', serverId: 's1', type: 'text' });
    await request(app).get('/channels/ch1/world-room').expect(404);

    mockMembersFindOne.mockResolvedValueOnce(null);
    await request(app).get('/channels/ch1/world-room').expect(403);

    mockResolvePermissions.mockResolvedValueOnce(0);
    await request(app).get('/channels/ch1/world-room').expect(403);
  });

  it('lists versions and fetches a single earlier version', async () => {
    const app = makeApp();
    mockWorldRooms.versions.mockResolvedValueOnce([{ version: 2 }, { version: 1 }]);
    await request(app).get('/channels/ch1/world-room/versions').expect(200, { versions: [{ version: 2 }, { version: 1 }] });

    mockMembersFindOne.mockResolvedValueOnce(null);
    await request(app).get('/channels/ch1/world-room/versions').expect(403);

    mockWorldRooms.version.mockResolvedValueOnce({ version: 1, theme: 'plaza', items: [] });
    await request(app).get('/channels/ch1/world-room/versions/1').expect(200, { version: 1, theme: 'plaza', items: [] });

    mockWorldRooms.version.mockResolvedValueOnce(null);
    await request(app).get('/channels/ch1/world-room/versions/5').expect(404);

    await request(app).get('/channels/ch1/world-room/versions/0').expect(404);
    await request(app).get('/channels/ch1/world-room/versions/bad').expect(404);

    mockMembersFindOne.mockResolvedValueOnce(null);
    await request(app).get('/channels/ch1/world-room/versions/1').expect(403);
  });

  it('updates a room, writes audit log, broadcasts via io, logs warn on broadcast failure, and handles errors', async () => {
    const app = makeApp(true);
    mockParseRoom.mockReturnValueOnce({ theme: 'garden', items: [{ id: 'tree' }] });
    mockWorldRooms.keep.mockResolvedValueOnce(3);
    const ok = await request(app).put('/channels/ch1/world-room')
      .send({ version: 2, theme: 'garden', items: [{ id: 'tree' }] })
      .expect(200);
    expect(ok.body).toMatchObject({ theme: 'garden', items: [{ id: 'tree' }], version: 3, may: { change: true } });
    expect(mockAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'WORLD_ROOM_CHANGED', targetId: 'ch1' }));
    expect(mockRoomChanged).toHaveBeenCalledTimes(1);

    // Broadcast failure is logged as warning and still succeeds
    mockUser = { id: 'u1' }; // missing username branch
    mockParseRoom.mockReturnValueOnce({ theme: 'garden', items: [] });
    mockWorldRooms.keep.mockResolvedValueOnce(4);
    mockRoomChanged.mockRejectedValueOnce(new Error('socket fail'));
    await request(app).put('/channels/ch1/world-room').send({ version: 3, theme: 'garden', items: [] }).expect(200);
    expect(mockLoggerWarn).toHaveBeenCalled();

    // Without io attached on app
    const appNoIo = makeApp(false);
    mockParseRoom.mockReturnValueOnce({ theme: 'plaza', items: [] });
    mockWorldRooms.keep.mockResolvedValueOnce(5);
    await request(appNoIo).put('/channels/ch1/world-room').send({ version: 4, theme: 'plaza', items: [] }).expect(200);

    // Version conflict returns 409 with current room
    mockParseRoom.mockReturnValueOnce({ theme: 'plaza', items: [] });
    mockWorldRooms.keep.mockResolvedValueOnce(null);
    mockWorldRooms.of.mockResolvedValueOnce({ theme: 'garden', items: [], version: 6, updatedAt: 200 });
    const conflict = await request(app).put('/channels/ch1/world-room').send({ version: 4, theme: 'plaza', items: [] }).expect(409);
    expect(conflict.body).toMatchObject({ code: 'CHANGED', current: { version: 6, may: { change: true } } });

    // Validation failures: parseRoom string error, bad version, array body
    mockParseRoom.mockReturnValueOnce('OUTSIDE_SQUARE');
    await request(app).put('/channels/ch1/world-room').send({ version: 0, theme: 'plaza', items: [] }).expect(400, {
      error: 'OUTSIDE_SQUARE', code: 'OUTSIDE_SQUARE',
    });
    await request(app).put('/channels/ch1/world-room').send({ version: -1 }).expect(400);
    await request(app).put('/channels/ch1/world-room').send(['bad']).expect(400);

    // Without MANAGE_CHANNELS or non-member
    mockResolvePermissions.mockResolvedValueOnce(VIEW);
    await request(app).put('/channels/ch1/world-room').send({ version: 0 }).expect(403);
    mockMembersFindOne.mockResolvedValueOnce(null);
    await request(app).put('/channels/ch1/world-room').send({ version: 0 }).expect(403);
  });
});
