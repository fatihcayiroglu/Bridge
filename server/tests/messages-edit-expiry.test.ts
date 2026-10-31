// server/tests/messages-edit-expiry.test.ts
//
// P7 D2: pin and react mutate channel content and must refuse an expired
// channel; edit/delete ride the shared owner (see message-mutations-expiry)
// but the socket refusal CODES must keep the retryable/terminal split.
import { EmittedLog, SocketDouble, findEmitted, requireEmitted } from './helpers/socketDoubles';

'use strict';
process.env.NODE_ENV = 'test';

import { attachPgPoolStub, createMockDb, makeChannel, makeMessage, makeServer, makeUser } from './helpers/mockDb';

const mockDb = createMockDb();
const mockValidateSocketPayload = jest.fn();
const mockGetCachedPerms = jest.fn();
const mockHasPermission = jest.fn();
const mockCacheIncrement = jest.fn();
const mockInvalidatePerms = jest.fn();

jest.mock('../db/loader', () => mockDb);

jest.mock('../middleware/validate', () => ({
  validateSocketPayload: (...args: unknown[]) => mockValidateSocketPayload(...args),
  socketSchemas: {
    pinMessage: {}, deleteMessage: {}, editMessage: {}, reactMessage: {},
  },
}));

jest.mock('../routes/roles', () => ({
  hasPermission: (...args: unknown[]) => mockHasPermission(...args),
  resolvePermissions: jest.fn(),
  PERMS: { VIEW_CHANNELS: 0x01, SEND_MESSAGES: 0x10, MANAGE_MESSAGES: 0x20, ADD_REACTIONS: 0x1000 },
}));

jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  hasPermission: (...args: unknown[]) => mockHasPermission(...args),
}));

jest.mock('../lib/permCache', () => ({
  getCachedPerms: (...args: unknown[]) => mockGetCachedPerms(...args),
  invalidatePerms: (...args: unknown[]) => mockInvalidatePerms(...args),
}));

jest.mock('../lib/redisAdapter', () => ({
  cache: {
    invalidatePattern: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    increment: (...args: unknown[]) => mockCacheIncrement(...args),
  },
}));

import { registerEditHandlers } from '../socket/handlers/messages-edit';

function makeSocket(id: string = 'sock-exp-edit-1') {
  const handlers: Record<string, unknown> = {};
  const emitted: EmittedLog = [];
  const rooms = new Set<string>();
  const socket = {
    id,
    on(event: string, fn: unknown) { handlers[event] = fn; },
    emit(ev: string, ...args: unknown[]) { emitted.push({ ev, data: args[0] }); },
    to(room: string) {
      return { emit(ev: string, ...args: unknown[]) { emitted.push({ ev, data: args[0], _room: room }); } };
    },
    rooms,
    join(room: string) { rooms.add(room); },
    leave(room: string) { rooms.delete(room); },
    _handlers: handlers,
    _emitted: emitted,
    async _trigger(event: string, data?: unknown) {
      const handler = handlers[event];
      if (typeof handler === 'function') await handler(data);
    },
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

describe('message:pin / message:react / message:edit — P7 D2 channel expiry write fence', () => {
  let owner: ReturnType<typeof makeUser>;
  let server: ReturnType<typeof makeServer>;
  let channel: ReturnType<typeof makeChannel>;
  let expired: ReturnType<typeof makeChannel>;
  let msg: ReturnType<typeof makeMessage>;
  let expiredMsg: ReturnType<typeof makeMessage>;
  let socket: ReturnType<typeof makeSocket>;
  let io: ReturnType<typeof makeIo>;

  beforeEach(async () => {
    mockDb._reset();
    mockDb._pool = undefined;
    jest.clearAllMocks();

    mockValidateSocketPayload.mockReturnValue({ valid: true });
    mockCacheIncrement.mockResolvedValue(1);
    mockGetCachedPerms.mockResolvedValue(0xffffffff);
    mockHasPermission.mockReturnValue(true);

    owner   = makeUser({ username: 'owner' });
    server  = makeServer(owner._id);
    channel = makeChannel(server._id);
    expired = makeChannel(server._id, { expiresAt: Date.now() - 1_000, expiryVersion: 1 });

    await mockDb.users.insert(owner);
    await mockDb.servers.insert(server);
    await mockDb.channels.insert(channel);
    await mockDb.channels.insert(expired);
    await mockDb.members.insert({
      userId: owner._id, serverId: server._id, joinedAt: Date.now(), roles: '[]',
    });

    msg = makeMessage(channel._id, server._id, owner._id, { content: 'live', pinned: false, reactions: {} });
    expiredMsg = makeMessage(expired._id, server._id, owner._id, { content: 'expired', pinned: false, reactions: {} });
    await mockDb.messages.insert(msg);
    await mockDb.messages.insert(expiredMsg);

    socket = makeSocket();
    io     = makeIo();
    registerEditHandlers(socket as never, io as never, owner, new Map());
  });

  it('refuses to pin into an expired channel and never broadcasts', async () => {
    await socket._trigger('message:pin', {
      messageId: expiredMsg._id, channelId: expired._id, serverId: server._id,
    });
    expect(findEmitted(io._emitted, 'message:pinned')).toBeUndefined();
    expect((await mockDb.messages.findOne({ _id: expiredMsg._id }))?.pinned).toBe(false);
  });

  it('refuses a reaction into an expired channel with the bounded terminal code', async () => {
    await socket._trigger('message:react', {
      messageId: expiredMsg._id, channelId: expired._id, emoji: '👍', active: true, clientNonce: 'nonce-exp-1',
    });
    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal.data).toMatchObject({ event: 'message:react', code: 'MUTATION_REJECTED', clientNonce: 'nonce-exp-1' });
    expect(findEmitted(io._emitted, 'message:reaction')).toBeUndefined();
    expect((await mockDb.messages.findOne({ _id: expiredMsg._id }))?.reactions ?? {}).toEqual({});
  });

  it('refuses an edit into an expired channel as a terminal rejection', async () => {
    await socket._trigger('message:edit', {
      messageId: expiredMsg._id, channelId: expired._id, content: 'resurrect', clientNonce: 'nonce-exp-2',
    });
    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal.data).toMatchObject({ event: 'message:edit', code: 'MUTATION_REJECTED', clientNonce: 'nonce-exp-2' });
    expect((await mockDb.messages.findOne({ _id: expiredMsg._id }))?.content).toBe('expired');
  });

  it('keeps pin/react/edit working in a live channel (regression control)', async () => {
    await socket._trigger('message:pin', {
      messageId: msg._id, channelId: channel._id, serverId: server._id,
    });
    expect(requireEmitted(io._emitted, 'message:pinned')).toBeDefined();
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.pinned).toBe(true);

    await socket._trigger('message:react', {
      messageId: msg._id, channelId: channel._id, emoji: '👍', active: true, clientNonce: 'nonce-live-1',
    });
    expect(requireEmitted(io._emitted, 'message:reaction')).toBeDefined();

    await socket._trigger('message:edit', {
      messageId: msg._id, channelId: channel._id, content: 'edited', clientNonce: 'nonce-live-2',
    });
    expect(requireEmitted(io._emitted, 'message:edited')).toBeDefined();
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('edited');
    expect(findEmitted(socket._emitted, 'error:message')).toBeUndefined();
  });

  it('surfaces an unprovable liveness as retryable AVAILABILITY_UNVERIFIABLE on edit', async () => {
    attachPgPoolStub(mockDb);
    mockDb._pool!.query.mockRejectedValue(new Error('connection refused'));

    await socket._trigger('message:edit', {
      messageId: msg._id, channelId: channel._id, content: 'retry', clientNonce: 'nonce-exp-3',
    });
    const refusal = requireEmitted(socket._emitted, 'error:message');
    expect(refusal.data).toMatchObject({ code: 'AVAILABILITY_UNVERIFIABLE', clientNonce: 'nonce-exp-3' });
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('live');
  });

  it('keeps an unprovable reaction retryable instead of permanently rejecting its nonce', async () => {
    attachPgPoolStub(mockDb);
    mockDb._pool!.query.mockRejectedValue(new Error('connection refused'));
    await socket._trigger('message:react', { messageId: msg._id, channelId: channel._id, emoji: '👍', active: true, clientNonce: 'retry-reaction' });
    expect(requireEmitted(socket._emitted, 'error:message').data)
      .toMatchObject({ event: 'message:react', code: 'AVAILABILITY_UNVERIFIABLE', clientNonce: 'retry-reaction' });
    expect(findEmitted(io._emitted, 'message:reaction')).toBeUndefined();
  });
});
