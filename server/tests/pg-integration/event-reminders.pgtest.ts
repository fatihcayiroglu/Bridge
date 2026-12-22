import { randomUUID } from 'node:crypto';
import { occurrenceStart } from '../../lib/eventRecurrence';
import type { PushPayload } from '../../lib/pushSender';

const mockDispatch = jest.fn<Promise<void>, [string, PushPayload]>().mockResolvedValue(undefined);
jest.mock('../../lib/pushSender', () => ({
  sendPushToUser: (userId: string, payload: PushPayload) => mockDispatch(userId, payload),
}));

if (!process.env.PG_TEST_URL || !process.env.REDIS_TEST_URL) {
  throw new Error('Reminder integration requires disposable PostgreSQL and shared Redis');
}
process.env.REDIS_URL = process.env.REDIS_TEST_URL;

const adapter = require('../../lib/redisAdapter') as typeof import('../../lib/redisAdapter');
const job = require('../../jobs/eventReminders') as typeof import('../../jobs/eventReminders');
const { pool } = require('../../db/postgres/pool') as typeof import('../../db/postgres/pool');
const { ServerEvents } = require('../../db/repositories/ServerEventRepository') as typeof import('../../db/repositories/ServerEventRepository');
const { Notifications } = require('../../db/repositories') as typeof import('../../db/repositories');

const sid = randomUUID();
const owner = randomUUID();
const muted = randomUUID();
const removed = randomUUID();
const declined = randomUUID();
const users = [owner, muted, removed, declined];
const keys = new Set<string>();

async function addSeries(anchor: Date, count: number) {
  const event = await ServerEvents.create({
    serverId: sid, creatorId: owner, title: 'Recurring fixture', startsAt: anchor,
    description: null, location: null, channelId: null, endsAt: null, coverImage: null,
    recurrenceFreq: 'monthly', recurrenceCount: count,
  });
  for (const user of users) {
    await ServerEvents.upsertRsvp(event.id, user, user === declined ? 'not_going' : 'interested');
  }
  return event.id;
}

beforeAll(async () => {
  await adapter.applyAdapter({});
  expect(adapter.isRedisAvailable()).toBe(true);
  for (const user of users) {
    await pool.query('INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1,$1,\'test\',\'test\',1)', [user]);
  }
  await pool.query('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1,\'Reminder fixture\',$2,1)', [sid, owner]);
  for (const user of [owner, muted, declined]) {
    await pool.query('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1,$2,\'[]\',1)', [user, sid]);
  }
  await Notifications.upsertPref(muted, `server:${sid}`, { level: 'mute', updatedAt: Date.now() });
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM notification_prefs WHERE "userId" = ANY($1::text[])', [users]);
    await pool.query('DELETE FROM servers WHERE _id = $1', [sid]);
    await pool.query('DELETE FROM users WHERE _id = ANY($1::text[])', [users]);
    for (const key of keys) await adapter.cache.delAuthoritative(key);
  } finally {
    await adapter.disconnect();
    await pool.end();
  }
});

it('dispatches exactly once per live occurrence and window across two independent Redis clients and a reconnect', async () => {
  const start = new Date('2028-01-31T09:30:00Z');
  const id = await addSeries(start, 4);
  const expected: Array<{ startsAt: string; body: string }> = [];
  await jest.isolateModulesAsync(async () => {
    const workerAdapter = require('../../lib/redisAdapter') as typeof import('../../lib/redisAdapter');
    const workerJob = require('../../jobs/eventReminders') as typeof import('../../jobs/eventReminders');
    const workerPool = (require('../../db/postgres/pool') as typeof import('../../db/postgres/pool')).pool;
    try {
      await workerAdapter.applyAdapter({});
      expect(workerAdapter.isRedisAvailable()).toBe(true);
      expect(workerAdapter.redisClient()).not.toBe(adapter.redisClient());
      for (let n = 0; n < 4; n++) {
        const occurrence = occurrenceStart(start, 'monthly', n);
        for (const window of [15, 5]) {
          const prefix = n === 0 ? id : `${id}:${occurrence.toISOString()}`;
          keys.add(`evtremind:${prefix}:${window}:${owner}`);
          const now = new Date(occurrence.getTime() - window * 60_000);
          await Promise.all([job.sendEventReminders(now), workerJob.sendEventReminders(now)]);
          expected.push({ startsAt: occurrence.toISOString(), body: `Etkinlik ${window} dakika içinde başlıyor!` });
          if (expected.length === 1) {
            await workerAdapter.disconnect();
            await workerAdapter.applyAdapter({});
            expect(workerAdapter.isRedisAvailable()).toBe(true);
          }
          await workerJob.sendEventReminders(new Date(now.getTime() + 60_000));
        }
      }
    } finally {
      await workerAdapter.disconnect();
      await workerPool.end();
    }
  });
  const calls = mockDispatch.mock.calls.filter(([, payload]) => payload.data?.eventId === id);
  expect(calls.every(([user]) => user === owner)).toBe(true);
  expect(calls.map(([, payload]) => ({ startsAt: payload.data?.startsAt, body: payload.body }))).toEqual(expected);
});

it('honors an old-worker claim and catches an unclaimed second date after a missed poll', async () => {
  const start = new Date('2028-05-31T09:30:00Z');
  const id = await addSeries(start, 2);
  const legacy = `evtremind:${id}:5:${owner}`;
  keys.add(legacy);
  expect(await adapter.cache.setIfAbsentAuthoritative(legacy, '1', 300)).toBe(true);
  await job.sendEventReminders(new Date(start.getTime() - 5 * 60_000));
  const next = occurrenceStart(start, 'monthly', 1);
  keys.add(`evtremind:${id}:${next.toISOString()}:5:${owner}`);
  await job.sendEventReminders(new Date(next.getTime() - 4 * 60_000));
  const calls = mockDispatch.mock.calls.filter(([, payload]) => payload.data?.eventId === id);
  expect(calls).toEqual([[owner, expect.objectContaining({ data: expect.objectContaining({ startsAt: next.toISOString() }) })]]);
});

it('keeps a replacement Redis claim when the previous owner reports a delivery failure', async () => {
  const start = new Date('2028-07-31T09:30:00Z');
  const id = await addSeries(start, 2);
  const key = `evtremind:${id}:5:${owner}`;
  const now = new Date(start.getTime() - 5 * 60_000);
  const replacement = { owner: randomUUID() };
  keys.add(key);

  mockDispatch.mockImplementationOnce(async () => {
    // Simulate the original owner's claim disappearing while delivery is pending.
    await adapter.cache.delAuthoritative(key);
    await adapter.cache.setIfAbsentAuthoritative(key, replacement, 300);
    throw new Error('temporary delivery failure');
  });

  await job.sendEventReminders(now);
  expect(await adapter.cache.get(key)).toEqual(replacement);
  await job.sendEventReminders(new Date(now.getTime() + 60_000));
  expect(mockDispatch.mock.calls.filter(([, payload]) => payload.data?.eventId === id)).toHaveLength(1);
});
