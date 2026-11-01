// server/tests/message-mutations-expiry.test.ts
//
// P7 D2: lib/messageMutations.ts is the ONE owner of message edit and delete
// (socket + HTTP). An expired or tombstoned channel must refuse both exactly
// like a missing message — the shared owner is where that has to live, or one
// surface silently keeps writing.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.NODE_ENV = 'test';

import { attachPgPoolStub, createMockDb, makeChannel, makeMessage, makeServer, makeUser } from './helpers/mockDb';

const mockDb = createMockDb();
jest.mock('../db/index', () => mockDb);
jest.mock('../db/loader', () => require('../db/index'));

jest.mock('../lib/redisAdapter', () => ({
  cache: {
    invalidatePattern: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    increment: jest.fn(async () => 1),
    get: jest.fn(async () => null),
    set: jest.fn(async () => undefined),
  },
  isRedisAvailable: () => false,
}));

import { deleteChannelMessage, editChannelMessage } from '../lib/messageMutations';
import * as policy from '../lib/messageContentPolicy';
import * as messageCache from '../lib/messageCache';

function ioDouble() {
  const emitted: Array<{ room: string; event: string }> = [];
  const io = {
    to(room: string) {
      return { emit(event: string) { emitted.push({ room, event }); } };
    },
  };
  return { io: io as never, emitted };
}

let owner: ReturnType<typeof makeUser>;
let server: ReturnType<typeof makeServer>;
let channel: ReturnType<typeof makeChannel>;
let expired: ReturnType<typeof makeChannel>;
let msg: ReturnType<typeof makeMessage>;
let expiredMsg: ReturnType<typeof makeMessage>;

beforeEach(async () => {
  jest.restoreAllMocks();
  mockDb._reset();
  mockDb._pool = undefined;
  owner = makeUser({ username: 'owner' });
  server = makeServer(owner._id);
  channel = makeChannel(server._id);
  expired = makeChannel(server._id, { expiresAt: Date.now() - 1_000, expiryVersion: 1 });
  await mockDb.users.insert(owner);
  await mockDb.servers.insert(server);
  await mockDb.channels.insert(channel);
  await mockDb.channels.insert(expired);
  await mockDb.members.insert({ userId: owner._id, serverId: server._id, joinedAt: Date.now(), roles: [] });

  msg = makeMessage(channel._id, server._id, owner._id, { content: 'live content' });
  expiredMsg = makeMessage(expired._id, server._id, owner._id, { content: 'expired secret' });
  await mockDb.messages.insert(msg);
  await mockDb.messages.insert(expiredMsg);
});

describe('P7 D2 message mutations in an expired channel', () => {
  it('refuses an edit if expiry occurs while moderation is awaited', async () => {
    jest.spyOn(policy, 'checkEditedContent').mockImplementationOnce(async () => {
      await mockDb.channels.update({ _id: channel._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
      return null;
    });
    const { io, emitted } = ioDouble();
    expect(await editChannelMessage(io, { actorId: owner._id, messageId: msg._id, content: 'late edit' }))
      .toEqual({ ok: false, code: 'NOT_FOUND' });
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('live content');
    expect(emitted).toEqual([]);
  });

  it('suppresses an edited-content response and broadcast after expiry during cache invalidation', async () => {
    jest.spyOn(messageCache, 'invalidateChannelMessages').mockImplementationOnce(async () => {
      await mockDb.channels.update({ _id: channel._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
    });
    const { io, emitted } = ioDouble();
    expect(await editChannelMessage(io, { actorId: owner._id, messageId: msg._id, content: 'committed edit' }))
      .toEqual({ ok: false, code: 'NOT_FOUND' });
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('committed edit');
    expect(emitted).toEqual([]);
  });
  it('suppresses delete success and broadcast if expiry arrives during cache invalidation', async () => {
    jest.spyOn(messageCache, 'invalidateChannelMessages').mockImplementationOnce(async () => {
      await mockDb.channels.update({ _id: channel._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
    });
    const { io, emitted } = ioDouble();
    expect(await deleteChannelMessage(io, { actorId: owner._id, messageId: msg._id }))
      .toEqual({ ok: false, code: 'NOT_FOUND' });
    // The cascade committed before the post-check. There is no rollback claim.
    const stored = await mockDb.messages.findOne({ _id: msg._id });
    expect(stored?.deletedAt).toBeTruthy();
    expect(emitted).toEqual([]);
  });

  it('keeps a post-delete store outage retryable and does not publish a stale event', async () => {
    jest.spyOn(messageCache, 'invalidateChannelMessages').mockImplementationOnce(async () => {
      attachPgPoolStub(mockDb);
      mockDb._pool!.query.mockRejectedValue(new Error('connection refused'));
    });
    const { io, emitted } = ioDouble();
    expect(await deleteChannelMessage(io, { actorId: owner._id, messageId: msg._id }))
      .toEqual({ ok: false, code: 'AVAILABILITY_UNVERIFIABLE' });
    const stored = await mockDb.messages.findOne({ _id: msg._id });
    expect(stored?.deletedAt).toBeTruthy();
    expect(emitted).toEqual([]);
  });

  it('refuses an edit exactly like a missing message and stores nothing', async () => {
    const { io } = ioDouble();
    const result = await editChannelMessage(io, {
      actorId: owner._id, messageId: expiredMsg._id, content: 'resurrect me',
    });
    expect(result).toEqual({ ok: false, code: 'NOT_FOUND' });
    const stored = await mockDb.messages.findOne({ _id: expiredMsg._id });
    expect(stored?.content).toBe('expired secret');
  });

  it('refuses a delete exactly like a missing message and keeps the row', async () => {
    const { io, emitted } = ioDouble();
    const result = await deleteChannelMessage(io, {
      actorId: owner._id, messageId: expiredMsg._id,
    });
    expect(result).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(emitted).toHaveLength(0);
    expect(await mockDb.messages.findOne({ _id: expiredMsg._id })).not.toBeNull();
  });

  it('still edits and deletes in a live channel (regression control)', async () => {
    const { io } = ioDouble();
    const edited = await editChannelMessage(io, {
      actorId: owner._id, messageId: msg._id, content: 'updated',
    });
    expect(edited.ok).toBe(true);
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('updated');

    const deleted = await deleteChannelMessage(io, { actorId: owner._id, messageId: msg._id });
    expect(deleted.ok).toBe(true);
  });
});

describe('P7 D2 message mutations when liveness cannot be proven', () => {
  it('refuses as retryable AVAILABILITY_UNVERIFIABLE, never a silent write', async () => {
    attachPgPoolStub(mockDb);
    mockDb._pool!.query.mockRejectedValue(new Error('connection refused'));

    const { io } = ioDouble();
    const edit = await editChannelMessage(io, {
      actorId: owner._id, messageId: msg._id, content: 'retryable',
    });
    expect(edit).toEqual({ ok: false, code: 'AVAILABILITY_UNVERIFIABLE' });
    expect((await mockDb.messages.findOne({ _id: msg._id }))?.content).toBe('live content');

    const del = await deleteChannelMessage(io, { actorId: owner._id, messageId: msg._id });
    expect(del).toEqual({ ok: false, code: 'AVAILABILITY_UNVERIFIABLE' });
    expect(await mockDb.messages.findOne({ _id: msg._id })).not.toBeNull();
  });
});
