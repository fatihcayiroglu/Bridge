// server/tests/messages-send-expiry.test.ts
//
// P7 D2: a socket send IS a channel-content write — including a replay from a
// resumed offline outbox. It must refuse an expired channel exactly like a
// missing one (terminal CHANNEL_NOT_FOUND, nothing persisted) and refuse a
// channel whose liveness cannot be proven as retryable, never by writing.
import { EmittedLog, SocketDouble, findEmitted, requireEmitted } from './helpers/socketDoubles';

'use strict';
process.env.NODE_ENV = 'test';

import { attachPgPoolStub, createMockDb, makeUser, makeServer, makeChannel } from './helpers/mockDb';

const mockDb = createMockDb();
const mockGetAckRecord = jest.fn();
const mockSetAckRecord = jest.fn();
const mockSendAck = jest.fn();
const mockSendTmpAck = jest.fn();
const mockCheckSpamAsync = jest.fn();
const mockValidateSocketPayload = jest.fn();
const mockGetCachedPerms = jest.fn();
const mockHasPermission = jest.fn();
const mockIsChannelE2EEEnabled = jest.fn();

jest.mock('../db/loader', () => mockDb);

jest.mock('../middleware/validate', () => ({
  validateSocketPayload: (...args: unknown[]) => mockValidateSocketPayload(...args),
  socketSchemas: { sendMessage: {}, fileSend: {} },
}));

jest.mock('../routes/roles', () => ({
  hasPermission: (...args: unknown[]) => mockHasPermission(...args),
  resolvePermissions: jest.fn(),
  PERMS: { VIEW_CHANNELS: 0x01, SEND_MESSAGES: 0x10, MANAGE_MESSAGES: 0x20, ATTACH_FILES: 0x800, USE_BOT_COMMANDS: 0x8000000 },
}));

jest.mock('../lib/permCache', () => ({
  getCachedPerms: (...args: unknown[]) => mockGetCachedPerms(...args),
}));

jest.mock('../lib/security', () => ({
  checkSpamAsync: (...args: unknown[]) => mockCheckSpamAsync(...args),
  sanitizeMessage: (s: string) => s,
}));

jest.mock('../lib/channelE2EE', () => ({
  isChannelE2EEEnabled: (...args: unknown[]) => mockIsChannelE2EEEnabled(...args),
}));

jest.mock('../lib/deliveryAck', () => ({
  getAckRecord: (...args: unknown[]) => mockGetAckRecord(...args),
  setAckRecord: (...args: unknown[]) => mockSetAckRecord(...args),
  sendAck: (...args: unknown[]) => mockSendAck(...args),
  sendTmpAck: (...args: unknown[]) => mockSendTmpAck(...args),
}));

const mockInvalidatePattern = jest.fn().mockResolvedValue(undefined);
jest.mock('../lib/redisAdapter', () => ({
  cache: {
    del: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockRejectedValue(new Error('redis unavailable')),
    set: jest.fn().mockRejectedValue(new Error('redis unavailable')),
    increment: jest.fn().mockResolvedValue(1),
    claimCooldown: jest.fn().mockResolvedValue(0),
    invalidatePattern: (...args: unknown[]) => mockInvalidatePattern(...args),
  },
  isRedisAvailable: () => false,
}));

jest.mock('../lib/notifications', () => ({
  processNotifications: jest.fn().mockResolvedValue(undefined),
  incrementUnread: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../lib/linkPreview', () => ({
  extractUrls: () => [],
  fetchLinkPreview: jest.fn(),
}));

jest.mock('../lib/_optional-require', () => ({
  tryRequire: () => null,
}));

import { sendChannelMessage } from '../socket/handlers/messages-send';
import { Messages } from '../db/repositories';

function makeSocket(id: string = 'sock-exp-1') {
  const handlers: Record<string, unknown> = {};
  const emitted: EmittedLog = [];
  const rooms = new Set<string>();
  const socket = {
    id,
    rooms,
    on(event: string, fn: unknown) { handlers[event] = fn; },
    emit(ev: string, ...args: unknown[]) { emitted.push({ ev, data: args[0] }); },
    to(room: string) {
      return { emit(ev: string, ...args: unknown[]) { emitted.push({ ev, data: args[0], _room: room }); } };
    },
    join(room: string) { rooms.add(room); },
    leave(room: string) { rooms.delete(room); },
    _handlers: handlers,
    _emitted: emitted,
  } satisfies SocketDouble;
  return socket;
}

function makeIo() {
  const emitted: { ev: string; data: unknown; _target?: string }[] = [];
  return {
    _emitted: emitted,
    to(target: string) {
      return {
        emit(ev: string, data: unknown) { emitted.push({ ev, data, _target: target }); },
      };
    },
  };
}

describe('sendChannelMessage — P7 D2 channel expiry write fence', () => {
  let user: ReturnType<typeof makeUser>;
  let server: ReturnType<typeof makeServer>;
  let live: ReturnType<typeof makeChannel>;
  let expired: ReturnType<typeof makeChannel>;
  let socket: ReturnType<typeof makeSocket>;
  let io: ReturnType<typeof makeIo>;

  beforeEach(async () => {
    jest.restoreAllMocks();
    mockDb._reset();
    mockDb._pool = undefined;
    jest.clearAllMocks();

    mockValidateSocketPayload.mockReturnValue({ valid: true });
    mockGetCachedPerms.mockResolvedValue(0xffffffff);
    mockHasPermission.mockReturnValue(true);
    mockCheckSpamAsync.mockResolvedValue({ blocked: false });
    mockGetAckRecord.mockResolvedValue(null);
    mockIsChannelE2EEEnabled.mockResolvedValue(true);

    user    = makeUser();
    server  = makeServer(user._id);
    live    = makeChannel(server._id);
    expired = makeChannel(server._id, { expiresAt: Date.now() - 1_000, expiryVersion: 1 });

    await mockDb.users.insert(user);
    await mockDb.servers.insert(server);
    await mockDb.channels.insert(live);
    await mockDb.channels.insert(expired);
    await mockDb.members.insert({
      userId: user._id, serverId: server._id, joinedAt: Date.now(), roles: '[]',
    });

    socket = makeSocket();
    io     = makeIo();
  });

  it('refuses a send into an expired channel like a missing one and stores nothing', async () => {
    await sendChannelMessage(
      { channelId: expired._id, serverId: server._id, content: 'resurrect me' },
      socket as never, io as never, user, new Map(),
    );

    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal!.data).toMatchObject({ event: 'message:send', code: 'CHANNEL_NOT_FOUND' });
    expect(io._emitted.filter((e) => e.ev === 'message:new')).toHaveLength(0);
    expect(await mockDb.messages.findOne({ channelId: expired._id })).toBeNull();
  });

  it('carries the ackId on the refusal so the pending outbox entry resolves terminally', async () => {
    await sendChannelMessage(
      { channelId: expired._id, serverId: server._id, content: 'outbox replay', ackId: 'ack-exp-1', _tmpId: 'tmp-1' },
      socket as never, io as never, user, new Map(),
    );

    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal!.data).toMatchObject({ code: 'CHANNEL_NOT_FOUND', ackId: 'ack-exp-1', tmpId: 'tmp-1' });
    expect(mockSendAck).not.toHaveBeenCalled();
    expect(await mockDb.messages.findOne({ channelId: expired._id })).toBeNull();
  });

  it('still sends into a live channel (regression control)', async () => {
    await sendChannelMessage(
      { channelId: live._id, serverId: server._id, content: 'hello' },
      socket as never, io as never, user, new Map(),
    );
    expect(findEmitted(io._emitted, 'message:new')).toBeDefined();
    expect(await mockDb.messages.findOne({ channelId: live._id })).not.toBeNull();
    expect(findEmitted(socket._emitted, 'error:message')).toBeUndefined();
  });

  it('refuses as retryable AVAILABILITY_UNVERIFIABLE when liveness cannot be proven', async () => {
    attachPgPoolStub(mockDb);
    mockDb._pool!.query.mockRejectedValue(new Error('connection refused'));

    await sendChannelMessage(
      { channelId: live._id, serverId: server._id, content: 'retry me', ackId: 'ack-exp-2' },
      socket as never, io as never, user, new Map(),
    );

    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal!.data).toMatchObject({ event: 'message:send', code: 'AVAILABILITY_UNVERIFIABLE', ackId: 'ack-exp-2' });
    expect(await mockDb.messages.findOne({ channelId: live._id })).toBeNull();
  });

  it('rechecks after asynchronous spam enforcement before inserting', async () => {
    mockCheckSpamAsync.mockImplementationOnce(async () => {
      await mockDb.channels.update({ _id: live._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
      return { blocked: false };
    });
    await sendChannelMessage({ channelId: live._id, serverId: server._id, content: 'delayed', ackId: 'delay-send' }, socket as never, io as never, user, new Map());
    expect(requireEmitted(socket._emitted, 'error:message').data).toMatchObject({ code: 'CHANNEL_NOT_FOUND', ackId: 'delay-send' });
    expect(await mockDb.messages.findOne({ channelId: live._id })).toBeNull();
    expect(io._emitted).toEqual([]); expect(mockSendAck).not.toHaveBeenCalled();
  });

  it('never returns a cached acknowledgement after expiry during its lookup', async () => {
    mockGetAckRecord.mockImplementationOnce(async () => {
      await mockDb.channels.update({ _id: live._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
      return { messageId: 'existing', channelId: live._id, userId: user._id, ts: 1 };
    });
    await sendChannelMessage({ channelId: live._id, serverId: server._id, content: 'replay', ackId: 'delay-ack' }, socket as never, io as never, user, new Map());
    expect(requireEmitted(socket._emitted, 'error:message').data).toMatchObject({ code: 'CHANNEL_NOT_FOUND', ackId: 'delay-ack' });
    expect(mockSendAck).not.toHaveBeenCalled(); expect(io._emitted).toEqual([]);
  });

  it('suppresses publication after expiry at an already-committed insert, without pretending rollback', async () => {
    const original = Messages.create.bind(Messages);
    jest.spyOn(Messages, 'create').mockImplementationOnce(async data => {
      const result = await original(data);
      await mockDb.channels.update({ _id: live._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
      return result;
    });
    await sendChannelMessage({ channelId: live._id, serverId: server._id, content: 'persisted', ackId: 'delay-commit' }, socket as never, io as never, user, new Map());
    expect(requireEmitted(socket._emitted, 'error:message').data).toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
    expect(await mockDb.messages.findOne({ channelId: live._id })).not.toBeNull();
    expect(io._emitted).toEqual([]); expect(mockSendAck).not.toHaveBeenCalled();
  });
});
