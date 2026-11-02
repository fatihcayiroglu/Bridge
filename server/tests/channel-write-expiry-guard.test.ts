// server/tests/channel-write-expiry-guard.test.ts
//
// P7 D2: the WRITE preflight must carry the same expiry semantics as the
// merged read preflight — one policy, three surfaces (HTTP, socket, worker) —
// and must fail closed on everything it cannot prove.
process.env.NODE_ENV = 'test';

import { attachPgPoolStub, createMockDb, makeChannel, makeServer } from './helpers/mockDb';

const mockDb = createMockDb();
jest.mock('../db/loader', () => mockDb);

import { preflightChannelWrite } from '../lib/channelWriteExpiryGuard';

const NOW = Date.now();

describe('P7 D2 channel write preflight — unit-test store classification', () => {
  let server: ReturnType<typeof makeServer>;

  beforeEach(async () => {
    mockDb._reset();
    mockDb._pool = undefined; // this store has no PostgreSQL: classification path
    server = makeServer('owner-1');
    await mockDb.servers.insert(server);
  });

  it('accepts a legacy permanent channel (no expiry columns at all)', async () => {
    const channel = makeChannel(server._id);
    await mockDb.channels.insert(channel);
    expect(await preflightChannelWrite(channel._id, server._id)).toBe('live');
  });

  it('accepts an active versioned channel and denies exactly at expiry', async () => {
    const active = makeChannel(server._id, { expiresAt: NOW + 60_000, expiryVersion: 1 });
    await mockDb.channels.insert(active);
    expect(await preflightChannelWrite(active._id, server._id)).toBe('live');

    const expired = makeChannel(server._id, { expiresAt: NOW - 1, expiryVersion: 1 });
    await mockDb.channels.insert(expired);
    expect(await preflightChannelWrite(expired._id, server._id)).toBe('denied');

    // Migration-084 shape: NULL expiry with version 0 is permanent, not expired.
    const permanent = makeChannel(server._id, { expiresAt: null, expiryVersion: 0 });
    await mockDb.channels.insert(permanent);
    expect(await preflightChannelWrite(permanent._id, server._id)).toBe('live');
  });

  it.each([
    ['expiry without version evidence', { expiresAt: NOW - 1 }],
    ['version without expiry evidence', { expiryVersion: 1 }],
    ['zero expiry', { expiresAt: 0, expiryVersion: 1 }],
    ['corrupt expiry', { expiresAt: 'garbage', expiryVersion: 1 }],
    ['corrupt version', { expiresAt: NOW + 60_000, expiryVersion: 'x' }],
  ])('fails closed: %s', async (_label, overrides) => {
    const channel = makeChannel(server._id, overrides as Record<string, unknown>);
    await mockDb.channels.insert(channel);
    expect(await preflightChannelWrite(channel._id, server._id)).toBe('denied');
  });

  it('denies a channel the caller names under the wrong tenant', async () => {
    const channel = makeChannel(server._id);
    await mockDb.channels.insert(channel);
    expect(await preflightChannelWrite(channel._id, 'another-server')).toBe('denied');
    expect(await preflightChannelWrite('missing-channel', server._id)).toBe('denied');
  });

  it('denies untrusted ids before touching the store', async () => {
    expect(await preflightChannelWrite('', server._id)).toBe('denied');
    expect(await preflightChannelWrite('channel-one', '')).toBe('denied');
    expect(await preflightChannelWrite('a'.repeat(257), server._id)).toBe('denied');
    expect(await preflightChannelWrite(null, server._id)).toBe('denied');
    expect(await preflightChannelWrite(undefined, undefined)).toBe('denied');
  });
});

// The SQL path is what production takes: one statement, tenant-scoped row +
// durable tombstone + database clock. The tri-state mapping must not blur
// "denied" into "unverifiable" — a store outage is retryable, an expiry is not.
describe('P7 D2 channel write preflight — authoritative SQL path', () => {
  function liveRow(overrides: Record<string, unknown> = {}) {
    return {
      _id: 'channel-one', serverId: 'tenant-one', expiresAt: null,
      expiryVersion: '0', hasTombstone: false, nowMs: String(NOW), ...overrides,
    };
  }

  beforeEach(() => {
    mockDb._reset();
    attachPgPoolStub(mockDb);
    mockDb._pool!.query.mockReset();
    mockDb._pool!.query.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  it('maps an affirmative row to live and every refusal state to denied', async () => {
    mockDb._pool!.query.mockResolvedValueOnce({ rows: [liveRow()] });
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('live');

    mockDb._pool!.query.mockResolvedValueOnce({ rows: [liveRow({ hasTombstone: true })] });
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('denied');

    mockDb._pool!.query.mockResolvedValueOnce({ rows: [liveRow({ expiresAt: String(NOW - 1), expiryVersion: '1' })] });
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('denied');

    mockDb._pool!.query.mockResolvedValueOnce({ rows: [] });
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('denied');

    mockDb._pool!.query.mockResolvedValueOnce({ rows: [liveRow({ serverId: 'tenant-two' })] });
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('denied');
  });

  it('reports a store outage as unverifiable, never as live and never as denied', async () => {
    mockDb._pool!.query.mockRejectedValueOnce(new Error('connection refused'));
    expect(await preflightChannelWrite('channel-one', 'tenant-one')).toBe('unverifiable');
  });
});