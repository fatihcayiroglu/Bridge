// P9-D liveness after a Redis failover: when PostgreSQL refuses a writer because the Redis token counter fell
// behind the durable fence, the counter is raised (never lowered) past the stored token.
process.env.NODE_ENV = 'test';

const messageReports = { scrubEvidenceResolvedBefore: jest.fn(), retentionFence: jest.fn() };
const warn = jest.fn();
const error = jest.fn();
const runScheduledJob = jest.fn();
const raiseJobTokenFloor = jest.fn();

jest.mock('../db/repositories', () => ({ MessageReports: messageReports }));
jest.mock('../lib/leasedJob', () => ({ jobLeasesEnabled: () => true, runScheduledJob, raiseJobTokenFloor }));
jest.mock('../lib/logger', () => {
  const logger = { info: jest.fn(), error, warn, debug: jest.fn(), fatal: jest.fn(), child: () => logger };
  return { __esModule: true, default: logger, logger, createLogger: () => logger };
});

import { runReportEvidenceRetentionTick } from '../jobs/reportEvidenceRetention';
import { FenceError, readFence } from '../lib/pgFencing';
import { MemoryLeaseStore, RAISE_FLOOR_SCRIPT, RedisLeaseStore } from '../lib/fencedLease';

const lease = { resource: 'report-evidence-retention', token: 1, owner: 'node-b', expiresAt: 0 };

describe('report retention: counter repair after a fence refusal', () => {
  const saved = process.env.REDIS_URL;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.REDIS_URL = 'redis://x';
    runScheduledJob.mockImplementation(async (_r, _t, run) => { await run({ lease, isLeaseLost: () => false }); return true; });
    messageReports.scrubEvidenceResolvedBefore.mockRejectedValue(new FenceError(lease.resource, lease.token, lease.owner));
  });
  afterAll(() => { if (saved === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = saved; });

  it('raises the counter to the stored fence token; the refused write still reports 0', async () => {
    messageReports.retentionFence.mockResolvedValue({ token: 7, owner: 'node-a' });
    raiseJobTokenFloor.mockResolvedValue(7);
    expect(await runReportEvidenceRetentionTick(1)).toBe(0);
    expect(raiseJobTokenFloor).toHaveBeenCalledWith(lease.resource, 7);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.report_evidence.token_floor_raised', fenceToken: 7, counter: 7 }), expect.any(String));
  });

  it('does nothing when there is no fence row yet', async () => {
    messageReports.retentionFence.mockResolvedValue(null);
    await runReportEvidenceRetentionTick(1);
    expect(raiseJobTokenFloor).not.toHaveBeenCalled();
  });

  it('a failing repair is logged and never turns into a crash or a reported scrub', async () => {
    messageReports.retentionFence.mockRejectedValue(new Error('pg down'));
    expect(await runReportEvidenceRetentionTick(1)).toBe(0);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.report_evidence.token_floor_failed' }), expect.any(String));
  });
});

describe('raiseTokenFloor on the lease stores', () => {
  it('memory store: raises, never lowers, and the next lease is newer than the floor', async () => {
    const s = new MemoryLeaseStore();
    expect(await s.raiseTokenFloor('job:x', 5)).toBe(5);
    expect(await s.raiseTokenFloor('job:x', 2)).toBe(5);
    expect((await s.acquire('job:x', 'n1', 1000))!.token).toBe(6);
    await expect(s.raiseTokenFloor('job:x', -1)).rejects.toThrow(TypeError);
    await expect(s.raiseTokenFloor('bad name', 1)).rejects.toThrow(TypeError);
  });

  it('redis store: sends the raise-only script for the token key and validates the reply', async () => {
    const calls: Array<{ script: string; keys: readonly string[]; args: readonly string[] }> = [];
    let reply: unknown = 9;
    const s = new RedisLeaseStore(async (script, keys, args) => { calls.push({ script, keys, args }); return reply; }, { keyPrefix: 'job:' });
    expect(await s.raiseTokenFloor('report-evidence-retention', 9)).toBe(9);
    expect(calls[0]).toEqual({ script: RAISE_FLOOR_SCRIPT, keys: ['job:lease-token:report-evidence-retention'], args: ['9'] });
    reply = '12';
    expect(await s.raiseTokenFloor('r1', 9)).toBe(12);
    reply = 3;                                         // a counter below the floor after the call is impossible
    await expect(s.raiseTokenFloor('r1', 9)).rejects.toThrow('Unexpected');
    reply = 'nope';
    await expect(s.raiseTokenFloor('r1', 9)).rejects.toThrow('Unexpected');
    await expect(s.raiseTokenFloor('r1', 1.5)).rejects.toThrow(TypeError);
    expect(RAISE_FLOOR_SCRIPT).toContain('if current < floor');
  });
});

describe('readFence', () => {
  it('reads the stored token and owner, null when absent, refuses corrupt rows and bad names', async () => {
    const db = (rows: Array<{ token: unknown; owner: unknown }> | undefined) => ({ query: jest.fn(async () => ({ rows })) });
    expect(await readFence(db([{ token: '4', owner: 'n' }]), 'job:a')).toEqual({ token: 4, owner: 'n' });
    expect(await readFence(db([]), 'job:a')).toBeNull();
    expect(await readFence(db(undefined), 'job:a')).toBeNull();
    await expect(readFence(db([{ token: 'x', owner: 'n' }]), 'job:a')).rejects.toThrow('Corrupt');
    await expect(readFence(db([]), 'bad name')).rejects.toThrow(TypeError);
  });
});
