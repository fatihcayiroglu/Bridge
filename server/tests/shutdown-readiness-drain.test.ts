// server/tests/shutdown-readiness-drain.test.ts
//
// X-P9-E zero-downtime deploys: a node told to stop must leave load-balancer rotation BEFORE it stops accepting
// connections. Until now SIGTERM closed Socket.IO and the HTTP server at once while /health/ready kept answering
// 200 up to that moment, so a balancer that had not yet seen the endpoint removal sent new requests to a closed port.
//
//   · the shutdown marks the node draining at the signal, before anything closes;
//   · /health/ready answers 503 from then on (generic body; the log names dependency "shutdown" once);
//   · an optional readiness drain (BRIDGE_SHUTDOWN_READINESS_DRAIN_MS, default 0 = unchanged behaviour,
//     0..60000) keeps serving that long before closing, so probes can observe the 503;
//   · the forced-exit timeout starts after that drain, so the drain never eats the close budget.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';

import request from 'supertest';
import express from 'express';

jest.mock('../db/postgres/versionedMigrations', () => ({ countPendingMigrations: async () => 0 }));
jest.mock('../db/loader', () => require('../db/index'));
jest.mock('../db/index', () => {
  const { createMockDb } = require('./helpers/mockDb');
  return createMockDb({ withPgPool: true });
});
jest.mock('../socket', () => ({ getSocketStats: () => ({}) }));
jest.mock('../socket/handlers/mediasoup', () => ({ isSFUReady: () => false }));
jest.mock('../socket/handlers/mediasoup/workers', () => ({ getWorkerStats: async () => ({ workers: 0, healthy: 0 }) }));
const mockStorageHealth = jest.fn(async (): Promise<boolean> => true);
jest.mock('../lib/storageAdapter', () => ({
  getStorageAdapter: () => ({ healthCheck: () => mockStorageHealth() }),
  getPrivateStorageAdapter: () => ({ healthCheck: async () => true }),
  getProvider: () => 'local',
  getPrivateStorageProvider: () => 'local',
}));
jest.mock('../lib/turnConfig', () => ({
  getTurnStatus: () => ({ turn: false, provider: 'none', warning: null }),
  getRtcIceConfig: () => ({ iceServers: [] }),
}));
jest.mock('../lib/redisAdapter', () => ({ healthCheck: async () => ({ redis: false, mode: 'in-memory' }) }));

import healthRouter from '../routes/health';
import { createGracefulShutdown, readinessDrainMsFromEnv } from '../lib/gracefulShutdown';
import { isNodeDraining, resetNodeDrainingForTests } from '../lib/nodeDraining';

function app() {
  const a = express();
  a.use('/api/health', healthRouter);
  return a;
}
const log = { info: jest.fn(), warn: jest.fn() };
const previousRedis = process.env.REDIS_URL;
const previousDrain = process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS;

beforeAll(() => { delete process.env.REDIS_URL; });
afterAll(() => {
  if (previousRedis !== undefined) process.env.REDIS_URL = previousRedis;
  if (previousDrain === undefined) delete process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS;
  else process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS = previousDrain;
});
beforeEach(() => {
  resetNodeDrainingForTests();
  jest.clearAllMocks();
  mockStorageHealth.mockImplementation(async () => true);
  delete process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS;
});
afterEach(() => { jest.useRealTimers(); });

describe('graceful shutdown leaves rotation before closing (X-P9-E)', () => {
  it('marks the node draining at the signal, before stopping jobs and closing', () => {
    const order: string[] = [];
    const shutdown = createGracefulShutdown({
      io: { close: () => { order.push(`close:${isNodeDraining()}`); } },
      stopJobs: () => { order.push(`jobs:${isNodeDraining()}`); },
      exit: () => undefined, log, timeoutMs: 5_000,
    });
    expect(isNodeDraining()).toBe(false);
    shutdown('SIGTERM');
    expect(isNodeDraining()).toBe(true);
    expect(order).toEqual(['jobs:true', 'close:true']); // default drain 0: closes synchronously, as before
  });

  it('with a readiness drain, keeps serving that long before closing', () => {
    jest.useFakeTimers();
    const close = jest.fn();
    createGracefulShutdown({ io: { close }, stopJobs: () => undefined, exit: () => undefined, log, timeoutMs: 5_000, readinessDrainMs: 3_000 })('SIGTERM');
    expect(isNodeDraining()).toBe(true);
    jest.advanceTimersByTime(2_999);
    expect(close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'shutdown.readiness_drain', readinessDrainMs: 3_000 }), expect.any(String));
  });

  it('the forced-exit timeout starts after the readiness drain', () => {
    jest.useFakeTimers();
    const exit = jest.fn();
    createGracefulShutdown({ io: { close: () => undefined }, stopJobs: () => undefined, exit, log, timeoutMs: 1_000, readinessDrainMs: 4_000 })('SIGTERM');
    jest.advanceTimersByTime(4_999);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a second signal during the drain neither closes twice nor restarts the drain', () => {
    jest.useFakeTimers();
    const close = jest.fn((fn?: (err?: Error) => void) => fn?.());
    const exit = jest.fn();
    const shutdown = createGracefulShutdown({ io: { close }, stopJobs: () => undefined, exit, log, timeoutMs: 5_000, readinessDrainMs: 1_000 });
    shutdown('SIGTERM');
    jest.advanceTimersByTime(600);
    shutdown('SIGINT');
    jest.advanceTimersByTime(400);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('the drain comes from BRIDGE_SHUTDOWN_READINESS_DRAIN_MS when not given, bounded 0..60000', () => {
    expect(readinessDrainMsFromEnv()).toBe(0);
    process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS = '5000';
    expect(readinessDrainMsFromEnv()).toBe(5_000);
    process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS = '0';
    expect(readinessDrainMsFromEnv()).toBe(0);
    for (const bad of ['60001', '-1', '1.5', 'soon']) {
      process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS = bad;
      expect(() => readinessDrainMsFromEnv()).toThrow(/BRIDGE_SHUTDOWN_READINESS_DRAIN_MS/);
    }

    jest.useFakeTimers();
    process.env.BRIDGE_SHUTDOWN_READINESS_DRAIN_MS = '2000';
    const close = jest.fn();
    createGracefulShutdown({ io: { close }, stopJobs: () => undefined, exit: () => undefined, log, timeoutMs: 5_000 })('SIGTERM');
    jest.advanceTimersByTime(1_999);
    expect(close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/health/ready while draining (X-P9-E)', () => {
  it('answers 503 with the generic body, logs "shutdown" once, while liveness stays 200', async () => {
    const logger = require('../lib/logger').default;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      expect((await request(app()).get('/api/health/ready')).status).toBe(200);
      createGracefulShutdown({ io: { close: () => undefined }, stopJobs: () => undefined, exit: () => undefined, log, timeoutMs: 60_000, readinessDrainMs: 60_000 })('SIGTERM');

      const first = await request(app()).get('/api/health/ready');
      const second = await request(app()).get('/api/health/ready');
      for (const res of [first, second]) {
        expect(res.status).toBe(503);
        expect(Object.keys(res.body).sort()).toEqual(['check', 'db', 'status', 'ts', 'version']);
        expect(res.body).toMatchObject({ status: 'error', check: 'readiness' });
      }
      const failed = warn.mock.calls.filter(c => (c[0] as { event?: string })?.event === 'health.readiness_failed');
      expect(failed).toHaveLength(1);
      expect(failed[0][0]).toMatchObject({ dependency: 'shutdown' });

      expect((await request(app()).get('/api/health/live')).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });
});

// Pre-existing branches next to the change, covered so the changed files meet the 90% branch threshold on their own.
describe('non-Error failures are reported without crashing (existing branches)', () => {
  it('a shutdown drain that rejects with a non-Error is logged and the process still exits 0', async () => {
    const exit = jest.fn();
    createGracefulShutdown({
      io: { close: (fn?: (err?: Error) => void) => fn?.() },
      stopJobs: () => undefined, exit, log, timeoutMs: 5_000,
      drain: () => Promise.reject('drain went away'),
    })('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.warn).toHaveBeenCalledWith({ err: 'drain went away' }, expect.any(String));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a readiness dependency failing with a non-Error logs reason "unknown" and answers 503', async () => {
    const logger = require('../lib/logger').default;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      mockStorageHealth.mockImplementation(() => Promise.reject('disk gone'));
      const res = await request(app()).get('/api/health/ready');
      expect(res.status).toBe(503);
      const failed = warn.mock.calls.filter(c => (c[0] as { event?: string })?.event === 'health.readiness_failed');
      expect(failed.at(-1)?.[0]).toMatchObject({ dependency: 'storage', reason: 'unknown' });
    } finally {
      warn.mockRestore();
      mockStorageHealth.mockImplementation(async () => true);
      await request(app()).get('/api/health/ready'); // recover the module-level state for later suites
    }
  });
});
