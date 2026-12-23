// server/tests/jobs-scheduledMessages.test.ts
// Scheduled-message dispatcher contract tests (timer-free through fake timers).
process.env.NODE_ENV = 'test';

import { v4 as uuidv4 } from 'uuid';
import { requireDoc } from './helpers/mockDb';
import type { ScheduledDraft } from '../db/repositories/ScheduledMessageRepository';

let mockDbInstance: any;
let mockCreateFailure: Error | null = null;
let mockMarkFailedFailure: Error | null = null;
let mockPermissionMask = (1 << 0) | (1 << 8); // VIEW_CHANNELS | SEND_MESSAGES

jest.mock('../lib/permissions', () => ({
  PERMS: { VIEW_CHANNELS: 1 << 0, SEND_MESSAGES: 1 << 8 },
  hasPermission: (perms: number, flag: number) => (perms & flag) === flag,
  resolvePermissions: jest.fn(async () => mockPermissionMask),
}));

// The content checks at posting time are lib/messageContentPolicy.ts, covered
// with the real modules in scheduled-send-policy.test.ts. This file is about
// claims, leases and retries, so the policy allows everything here.
jest.mock('../lib/messageContentPolicy', () => ({ checkMessageContent: jest.fn(async () => null) }));

jest.mock('../db/repositories', () => {
  const { createMockDb } = require('./helpers/mockDb');
  mockDbInstance = createMockDb();

  const ScheduledMessages = {
    claimDueBefore: async (ts: number, claimOwner: string, leaseMs: number, limit: number) => {
      const due = await mockDbInstance.scheduledMsgs
        .find({ sent: false, failedAt: null, cancelledAt: null, sendAt: { $lte: ts } })
        .sort({ sendAt: 1 })
        .limit(limit);
      const out: any[] = [];
      for (const row of due) {
        if (Number(row.claimUntil ?? 0) > ts) continue;
        const dispatchAttempts = Number(row.dispatchAttempts ?? 0) + 1;
        await mockDbInstance.scheduledMsgs.update(
          { _id: row._id },
          { $set: { claimOwner, claimUntil: ts + leaseMs, dispatchAttempts, lastError: null } },
        );
        out.push({ ...row, claimOwner, claimUntil: ts + leaseMs, dispatchAttempts });
      }
      return out;
    },
    finalizeSent: async (id: string, claimOwner: string, sentAt: number) => {
      const row = await mockDbInstance.scheduledMsgs.findOne({ _id: id, claimOwner, sent: false, cancelledAt: null });
      if (!row) return false;
      await mockDbInstance.scheduledMsgs.update(
        { _id: id },
        { $set: { sent: true, sentAt, claimOwner: null, claimUntil: null, lastError: null } },
      );
      return true;
    },
    completeDispatch: async (id: string, claimOwner: string, scope: { userId: string; serverId: string; channelId: string }, draft: ScheduledDraft | null) => {
      const row = await mockDbInstance.scheduledMsgs.findOne({ _id: id, claimOwner, sent: false, cancelledAt: null });
      if (!row || row.claimUntil <= Date.now()) return null;
      const previous = await Messages.findByScheduledId(id);
      const message = previous ?? await Messages.create({
        ...draft, scheduledId: id, channelId: scope.channelId, serverId: scope.serverId, userId: scope.userId,
        type: 'normal', contentFormat: 1, createdAt: Date.now(), reactions: {},
      });
      await ScheduledMessages.finalizeSent(id, claimOwner, Date.now());
      return message;
    },
    releaseClaim: async (id: string, claimOwner: string, error: string, retryAt: number) => {
      const row = await mockDbInstance.scheduledMsgs.findOne({ _id: id, claimOwner, sent: false });
      if (!row) return false;
      await mockDbInstance.scheduledMsgs.update(
        { _id: id },
        { $set: { claimOwner: null, claimUntil: retryAt, lastError: error } },
      );
      return true;
    },
    markFailed: async (id: string, claimOwner: string, reason: string, failedAt: number) => {
      if (mockMarkFailedFailure) {
        const err = mockMarkFailedFailure;
        mockMarkFailedFailure = null;
        throw err;
      }
      const row = await mockDbInstance.scheduledMsgs.findOne({ _id: id, claimOwner, sent: false });
      if (!row) return false;
      await mockDbInstance.scheduledMsgs.update(
        { _id: id },
        { $set: { claimOwner: null, claimUntil: null, failedAt, failureReason: reason, lastError: reason } },
      );
      return true;
    },
  };
  const Users = {
    findById: (id: string) => mockDbInstance.users.findOne({ _id: id }),
  };
  const Members = {
    findOne: (userId: string, serverId: string) => mockDbInstance.members.findOne({ userId, serverId, banned: false }),
  };
  const Channels = {
    findById: (id: string) => mockDbInstance.channels.findOne({ _id: id }),
  };
  const Messages = {
    findByScheduledId: (scheduledId: string) => mockDbInstance.messages.findOne({ scheduledId }),
    create: async (doc: Record<string, unknown>) => {
      if (mockCreateFailure) throw mockCreateFailure;
      return mockDbInstance.messages.insert(doc);
    },
  };

  return { ScheduledMessages, Users, Members, Channels, Messages, _db: mockDbInstance };
});

import { startScheduledJob, stopScheduledJob } from '../jobs/scheduledMessages';

async function seedAuthority(userId = 'u1', serverId = 's1', channelId = 'ch1') {
  await mockDbInstance.users.insert({
    _id: userId, username: 'tester', displayName: 'Tester', avatarColor: '#2d9cdb',
  });
  await mockDbInstance.members.insert({
    _id: `${userId}:${serverId}`, userId, serverId, banned: false,
  });
  await mockDbInstance.channels.insert({
    _id: channelId, serverId, name: 'general', type: 'text',
  });
}

async function seedScheduledMsg(overrides: Record<string, unknown> = {}) {
  const doc = {
    _id: uuidv4(),
    userId: 'u1',
    channelId: 'ch1',
    serverId: 's1',
    username: 'tester',
    displayName: 'Tester',
    avatarColor: '#2d9cdb',
    content: 'hello scheduled world',
    sendAt: Date.now() - 1000,
    createdAt: Date.now() - 5000,
    sent: false,
    dispatchAttempts: 0,
    ...overrides,
  };
  await mockDbInstance.scheduledMsgs.insert(doc);
  return doc;
}

async function tick() {
  await jest.advanceTimersByTimeAsync(31_000);
}

describe('scheduled message dispatcher', () => {
  beforeEach(async () => {
    mockDbInstance._reset();
    mockCreateFailure = null;
    mockMarkFailedFailure = null;
    mockPermissionMask = (1 << 0) | (1 << 8);
    await seedAuthority();
  });

  afterEach(() => {
    stopScheduledJob();
    jest.useRealTimers();
  });

  it('does not throw when called with null io', () => {
    jest.useFakeTimers();
    expect(() => startScheduledJob(null)).not.toThrow();
  });

  it('does not schedule duplicate intervals', () => {
    jest.useFakeTimers();
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    startScheduledJob(null);
    startScheduledJob(null);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    setIntervalSpy.mockRestore();
  });

  it('dispatches a due message and finalizes only after persistence', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    startScheduledJob(null);
    await tick();

    const msgs = await mockDbInstance.messages.find({ scheduledId: scheduled._id });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('hello scheduled world');

    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(true);
    expect(row.sentAt).toBeGreaterThan(0);
    expect(row.claimOwner).toBeNull();
  });

  it('never dispatches a cancelled scheduled row', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg({ cancelledAt: Date.now() - 1000 });
    startScheduledJob(null);
    await tick();

    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);
    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.cancelledAt).toBeGreaterThan(0);
  });

  it('does not dispatch messages that are not due or already sent', async () => {
    jest.useFakeTimers();
    await seedScheduledMsg({ sendAt: Date.now() + 60_000 });
    await seedScheduledMsg({ sent: true, sentAt: Date.now() - 5000 });
    startScheduledJob(null);
    await tick();
    expect(await mockDbInstance.messages.find({})).toHaveLength(0);
  });

  it('emits only after durable finalization', async () => {
    jest.useFakeTimers();
    await seedScheduledMsg({ channelId: 'ch1' });
    const emitSpy = jest.fn();
    const mockIo = { to: jest.fn().mockReturnValue({ emit: emitSpy }) } as any;
    startScheduledJob(mockIo);
    await tick();
    expect(mockIo.to).toHaveBeenCalledWith('channel:ch1');
    expect(emitSpy).toHaveBeenCalledWith('message:new', expect.objectContaining({ scheduledId: expect.any(String) }));
  });

  it('uses the current user profile rather than stale scheduled display data', async () => {
    jest.useFakeTimers();
    await mockDbInstance.users.update(
      { _id: 'u1' },
      { $set: { username: 'realuser', displayName: 'Real User', avatarColor: '#ff0000' } },
    );
    await seedScheduledMsg({ username: 'old-name', displayName: 'Old Name' });
    startScheduledJob(null);
    await tick();
    const msgs = await mockDbInstance.messages.find({ userId: 'u1' });
    expect(msgs[0].username).toBe('realuser');
    expect(msgs[0].displayName).toBe('Real User');
  });

  it('fails closed when membership was revoked after scheduling', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    await mockDbInstance.members.remove({ userId: 'u1', serverId: 's1' });
    startScheduledJob(null);
    await tick();

    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);
    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.failedAt).toBeGreaterThan(0);
    expect(row.failureReason).toBe('membership_revoked');
  });

  it('tells the author, and nobody else, that a message was given up on', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    await mockDbInstance.members.remove({ userId: 'u1', serverId: 's1' });
    const emit = jest.fn();
    const io = { to: jest.fn().mockReturnValue({ emit }) };
    startScheduledJob(io as any);
    await tick();
    expect(io.to.mock.calls).toEqual([['user:u1']]);
    expect(emit.mock.calls).toEqual([['scheduled:failed', { id: scheduled._id, serverId: 's1', channelId: 'ch1' }]]);
  });

  it('fails closed when channel send permission was revoked after scheduling', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    mockPermissionMask = 1 << 0; // VIEW only; SEND_MESSAGES revoked
    startScheduledJob(null);
    await tick();

    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);
    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.failureReason).toBe('send_permission_revoked');
  });

  it('recovers a message committed before a worker crash without duplicating it', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    await mockDbInstance.messages.insert({
      _id: uuidv4(), channelId: 'ch1', serverId: 's1', userId: 'u1',
      username: 'tester', displayName: 'Tester', avatarColor: '#2d9cdb',
      content: 'already persisted', type: 'normal', reactions: {},
      createdAt: Date.now() - 100, scheduledId: scheduled._id,
    });

    startScheduledJob(null);
    await tick();

    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(1);
    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(true);
  });

  it('releases the lease with backoff when persistence fails instead of marking sent', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    mockCreateFailure = new Error('db unavailable');
    const before = Date.now();

    startScheduledJob(null);
    await tick();

    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.claimOwner).toBeNull();
    expect(row.claimUntil).toBeGreaterThan(before);
    expect(row.lastError).toContain('db unavailable');
  });

  it('marks a PostgreSQL BX001 channel expiry denial terminal on the first attempt', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    mockCreateFailure = Object.assign(new Error('channel_unavailable'), { code: 'BX001' });
    startScheduledJob(null);
    await tick();

    const row = await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.dispatchAttempts).toBe(1);
    expect(row.failedAt).toBeGreaterThan(0);
    expect(row.failureReason).toBe('channel_unavailable');
    expect(row.lastError).toBe('channel_unavailable');
    expect(row.claimUntil).toBeNull();
    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);

    await tick();
    expect((await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id })).dispatchAttempts).toBe(1);
  });

  it('does not treat an unrelated SQLSTATE as a terminal channel denial', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    mockCreateFailure = Object.assign(new Error('temporary database error'), { code: '40001' });
    const before = Date.now();
    startScheduledJob(null);
    await tick();

    const row = await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.failedAt).toBeUndefined();
    expect(row.claimUntil).toBeGreaterThan(before);
    expect(row.lastError).toContain('temporary database error');
  });

  it('corrupt dispatchAttempts fails closed instead of creating a NaN endless retry lease', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg({ dispatchAttempts: 'corrupt' });
    mockCreateFailure = new Error('persistent db failure');

    startScheduledJob(null);
    await tick();

    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.failedAt).toBeGreaterThan(0);
    expect(row.failureReason).toContain('dispatch_retry_exhausted:persistent db failure');
    expect(Number.isNaN(Number(row.claimUntil))).toBe(false);
  });

  it('a terminal-failure persistence outage does not abort other claimed rows in the batch', async () => {
    jest.useFakeTimers();
    const poisoned = await seedScheduledMsg({ dispatchAttempts: 7, content: 'poisoned' });
    const healthy = await seedScheduledMsg({ content: 'healthy' });
    mockCreateFailure = new Error('first dispatch fails');
    mockMarkFailedFailure = new Error('failure store unavailable');

    // Fail only the first message create; subsequent create succeeds.
    const repos = require('../db/repositories');
    const create = repos.Messages.create;
    let first = true;
    repos.Messages.create = async (doc: Record<string, unknown>) => {
      if (first) { first = false; throw new Error('first dispatch fails'); }
      mockCreateFailure = null;
      return mockDbInstance.messages.insert(doc);
    };
    try {
      startScheduledJob(null);
      await tick();
    } finally {
      repos.Messages.create = create;
    }

    expect(await mockDbInstance.messages.find({ scheduledId: healthy._id })).toHaveLength(1);
    expect((await requireDoc(mockDbInstance.scheduledMsgs, { _id: healthy._id })).sent).toBe(true);
    expect((await requireDoc(mockDbInstance.scheduledMsgs, { _id: poisoned._id })).sent).toBe(false);
  });

  it('bounded retry limitinde kalıcı hatayı failed durumuna taşır ve tekrar claim edilmesini durdurur', async () => {
    jest.useFakeTimers();
    // claimDueBefore bu değeri 8'e yükseltecek: son izin verilen deneme.
    const scheduled = await seedScheduledMsg({ dispatchAttempts: 7 });
    mockCreateFailure = new Error('persistent db failure');

    startScheduledJob(null);
    await tick();

    const row = await mockDbInstance.scheduledMsgs.findOne({ _id: scheduled._id });
    expect(row.sent).toBe(false);
    expect(row.claimOwner).toBeNull();
    expect(row.claimUntil).toBeNull();
    expect(row.failedAt).toBeGreaterThan(0);
    expect(row.failureReason).toContain('dispatch_retry_exhausted:persistent db failure');

    // failedAt != null rows due-query dışında kalır; sonraki tick mesaj üretmez.
    mockCreateFailure = null;
    await tick();
    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);
  });
});

// ── Authority and lease edges the cases above do not reach ─────────────────
// A scheduled message is posted minutes or days after it was written. Between
// the two, the author's account, the channel and the worker's own lease can
// all change. None of these may produce a post, a post in the wrong place, or
// a second copy.
describe('scheduled message dispatcher — what changed since scheduling', () => {
  const repos = require('../db/repositories');
  const logger = require('../lib/logger').default;
  const failureOf = async (id: string) => (await requireDoc(mockDbInstance.scheduledMsgs, { _id: id })).failureReason;

  beforeEach(async () => {
    mockDbInstance._reset();
    mockCreateFailure = null;
    mockMarkFailedFailure = null;
    mockPermissionMask = (1 << 0) | (1 << 8);
    await seedAuthority();
  });
  afterEach(() => {
    stopScheduledJob();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('the author\'s account was deleted: nothing is posted, the row fails as user_not_found', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    await mockDbInstance.users.remove({ _id: 'u1' });
    startScheduledJob(null);
    await tick();
    expect(await mockDbInstance.messages.find({})).toHaveLength(0);
    expect(await failureOf(scheduled._id)).toBe('user_not_found');
  });

  it('the channel was deleted, or now belongs to another server: nothing is posted anywhere', async () => {
    jest.useFakeTimers();
    const deleted = await seedScheduledMsg({ channelId: 'gone' });
    await mockDbInstance.channels.insert({ _id: 'moved', serverId: 'other-server', name: 'moved', type: 'text' });
    const moved = await seedScheduledMsg({ channelId: 'moved' });
    startScheduledJob(null);
    await tick();
    expect(await mockDbInstance.messages.find({})).toHaveLength(0);
    expect(await failureOf(deleted._id)).toBe('channel_scope_invalid');
    expect(await failureOf(moved._id)).toBe('channel_scope_invalid');
  });

  it('profile fields missing on the current account fall back to the values saved at scheduling', async () => {
    jest.useFakeTimers();
    await mockDbInstance.users.update({ _id: 'u1' }, { $set: { username: '', displayName: '', avatarColor: '' } });
    await seedScheduledMsg({ username: 'saved-name', displayName: 'Saved Name', avatarColor: '#123456' });
    startScheduledJob(null);
    await tick();
    expect(await mockDbInstance.messages.find({ userId: 'u1' })).toEqual([
      expect.objectContaining({ username: 'saved-name', displayName: 'Saved Name', avatarColor: '#123456' }),
    ]);
  });

  it('a lease taken over before the atomic write leaves no message or broadcast from the stale worker', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    const emit = jest.fn();
    const io = { to: jest.fn().mockReturnValue({ emit }) };
    const completeDispatch = repos.ScheduledMessages.completeDispatch;
    repos.ScheduledMessages.completeDispatch = async (...args: Parameters<typeof completeDispatch>) => {
      await mockDbInstance.scheduledMsgs.update({ _id: scheduled._id }, { $set: { claimOwner: 'other-worker' } });
      return completeDispatch(...args);
    };
    const warn = jest.spyOn(logger, 'warn');
    try {
      startScheduledJob(io as never);
      await tick();
    } finally {
      repos.ScheduledMessages.completeDispatch = completeDispatch;
    }
    expect(emit).not.toHaveBeenCalled();
    const row = await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id });
    expect(row).toMatchObject({ sent: false, claimOwner: 'other-worker' });
    expect(await mockDbInstance.messages.find({ scheduledId: scheduled._id })).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'scheduled_msg_dispatch_stale', id: scheduled._id }),
      'Scheduled message claim no longer permits a write',
    );
  });

  it('an error without a message is recorded as dispatch_failed, not as an empty reason', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg();
    mockCreateFailure = new Error('');
    startScheduledJob(null);
    await tick();
    expect((await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id })).lastError).toBe('dispatch_failed');
  });

  it('a lease that cannot be released after a failure is logged, and the next row is still dispatched', async () => {
    jest.useFakeTimers();
    const failing = await seedScheduledMsg({ content: 'fails' });
    const healthy = await seedScheduledMsg({ content: 'healthy', sendAt: Date.now() - 500 });
    const create = repos.Messages.create;
    const release = repos.ScheduledMessages.releaseClaim;
    repos.Messages.create = async (doc: Record<string, unknown>) => {
      if (doc.scheduledId === failing._id) throw new Error('db unavailable');
      return mockDbInstance.messages.insert(doc);
    };
    repos.ScheduledMessages.releaseClaim = async () => { throw new Error('lease store unavailable'); };
    const error = jest.spyOn(logger, 'error');
    try {
      startScheduledJob(null);
      await tick();
    } finally {
      repos.Messages.create = create;
      repos.ScheduledMessages.releaseClaim = release;
    }
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'scheduled_msg_release_fail', id: failing._id, err: 'lease store unavailable' }),
      expect.any(String),
    );
    expect((await requireDoc(mockDbInstance.scheduledMsgs, { _id: healthy._id })).sent).toBe(true);
  });

  it('a corrupt negative attempt counter fails the row terminally instead of retrying forever', async () => {
    jest.useFakeTimers();
    const scheduled = await seedScheduledMsg({ dispatchAttempts: -1 }); // the claim makes it 0
    mockCreateFailure = new Error('db unavailable');
    startScheduledJob(null);
    await tick();
    const row = await requireDoc(mockDbInstance.scheduledMsgs, { _id: scheduled._id });
    expect(row.failedAt).toBeGreaterThan(0);
    expect(row.failureReason).toBe('dispatch_retry_exhausted:db unavailable');
  });
});
