// server/tests/jobs-reportEvidenceRetention.test.ts
//
// P7 B5 / B3 — the report evidence retention job. The repository query itself is
// proved on mockDb (report-evidence-flow.test.ts) and on real PostgreSQL
// (pg-integration/report-evidence.pgtest.ts); this file covers the job around it:
// the cutoff it computes, the overlap guard, the failure path and the timer.

process.env.NODE_ENV = 'test';

const messageReports = { scrubEvidenceResolvedBefore: jest.fn() };
const appeals = { forgetWordsBefore: jest.fn() };
const info = jest.fn();
const error = jest.fn();
const warn = jest.fn();
const runScheduledJob = jest.fn();

jest.mock('../db/repositories', () => ({ Appeals: appeals, MessageReports: messageReports }));
jest.mock('../lib/leasedJob', () => ({
  jobLeasesEnabled: () => process.env.BRIDGE_JOB_LEASES === '1',
  runScheduledJob,
}));
jest.mock('../lib/logger', () => {
  const logger = { info, error, warn, debug: jest.fn(), fatal: jest.fn(), child: () => logger };
  return { __esModule: true, default: logger, logger, createLogger: () => logger };
});

import {
  forgetAppealWords,
  runReportEvidenceRetentionTick,
  startReportEvidenceRetentionJob,
  stopReportEvidenceRetentionJob,
} from '../jobs/reportEvidenceRetention';
import { FenceError } from '../lib/pgFencing';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const savedRedisUrl = process.env.REDIS_URL;
const savedJobLeases = process.env.BRIDGE_JOB_LEASES;
const lease = { resource: 'report-evidence-retention', token: 1, owner: 'test-owner', expiresAt: NOW + 30_000 };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.BRIDGE_JOB_LEASES;
  delete process.env.REDIS_URL;
  delete process.env.MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS;
  messageReports.scrubEvidenceResolvedBefore.mockResolvedValue(0);
  appeals.forgetWordsBefore.mockResolvedValue(0);
});

it('clears the words of ended appeals after the same time, and says when it cannot', async () => {
  appeals.forgetWordsBefore.mockResolvedValueOnce(2);
  expect(await forgetAppealWords(NOW)).toBe(2);
  expect(appeals.forgetWordsBefore).toHaveBeenCalledWith(NOW - 90 * DAY);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.appeals.scrubbed', count: 2 }), expect.any(String));
  appeals.forgetWordsBefore.mockRejectedValueOnce(new Error('down'));
  expect(await forgetAppealWords(NOW)).toBe(0);
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.appeals.scrub_failed' }), expect.any(String));
});

afterEach(() => {
  stopReportEvidenceRetentionJob();
  jest.useRealTimers();
  if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = savedRedisUrl;
  if (savedJobLeases === undefined) delete process.env.BRIDGE_JOB_LEASES;
  else process.env.BRIDGE_JOB_LEASES = savedJobLeases;
});

it('clears evidence resolved more than the default 90 days ago', async () => {
  messageReports.scrubEvidenceResolvedBefore.mockResolvedValue(3);
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(3);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledWith(NOW - 90 * DAY, NOW);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.report_evidence.scrubbed', count: 3 }), expect.any(String));
});

it('uses the configured window', async () => {
  process.env.MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS = '7';
  await runReportEvidenceRetentionTick(NOW);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledWith(NOW - 7 * DAY, NOW);
});

it('sends the Redis lease to the write and uses a fresh owner for each acquisition', async () => {
  process.env.BRIDGE_JOB_LEASES = '1';
  process.env.REDIS_URL = 'redis://localhost';
  runScheduledJob.mockImplementation(async (_resource, _ttl, run, owner) => {
    await run({ lease: { ...lease, owner }, isLeaseLost: () => false });
    return true;
  });
  messageReports.scrubEvidenceResolvedBefore.mockResolvedValue(2);
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(2);
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(2);
  expect(runScheduledJob).toHaveBeenCalledWith(lease.resource, expect.any(Number), expect.any(Function), expect.any(String));
  const [first, second] = runScheduledJob.mock.calls.map(call => call[3]);
  expect(first).not.toBe(second);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledWith(NOW - 90 * DAY, NOW, { ...lease, owner: first });
});

it.each(['held', 'lost'])('keeps evidence when the lease is %s', async state => {
  process.env.BRIDGE_JOB_LEASES = '1';
  process.env.REDIS_URL = 'redis://localhost';
  runScheduledJob.mockImplementation(async (_resource, _ttl, run) => {
    if (state === 'held') return false;
    await run({ lease, isLeaseLost: () => true });
    return true;
  });
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(0);
  expect(runScheduledJob).toHaveBeenCalledTimes(1);
  expect(messageReports.scrubEvidenceResolvedBefore).not.toHaveBeenCalled();
});

it('records a PostgreSQL fence refusal without reporting that evidence was scrubbed', async () => {
  process.env.BRIDGE_JOB_LEASES = '1';
  process.env.REDIS_URL = 'redis://localhost';
  runScheduledJob.mockImplementation(async (_resource, _ttl, run) => {
    await run({ lease, isLeaseLost: () => false });
    return true;
  });
  messageReports.scrubEvidenceResolvedBefore.mockRejectedValue(new FenceError(lease.resource, lease.token, lease.owner));
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(0);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.report_evidence.fence_refused' }), expect.any(String));
  expect(info).not.toHaveBeenCalled();
});

it('keeps the single-node scrub when the lease flag is set without Redis', async () => {
  process.env.BRIDGE_JOB_LEASES = '1';
  messageReports.scrubEvidenceResolvedBefore.mockResolvedValue(1);
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(1);
  expect(runScheduledJob).not.toHaveBeenCalled();
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledWith(NOW - 90 * DAY, NOW);
});

it('logs nothing when there was nothing to clear', async () => {
  await runReportEvidenceRetentionTick(NOW);
  expect(info).not.toHaveBeenCalled();
});

it('a failing store is logged and does not throw', async () => {
  messageReports.scrubEvidenceResolvedBefore.mockRejectedValue(new Error('db down'));
  await expect(runReportEvidenceRetentionTick(NOW)).resolves.toBe(0);
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'moderation.report_evidence.scrub_failed' }), expect.any(String));
});

it('an invalid window is a failure, not a silent fallback', async () => {
  process.env.MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS = '0';
  await expect(runReportEvidenceRetentionTick(NOW)).resolves.toBe(0);
  expect(messageReports.scrubEvidenceResolvedBefore).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalled();
  expect(() => startReportEvidenceRetentionJob()).toThrow(/MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS/);
});

it('a tick that is still running is not started twice', async () => {
  let release: (n: number) => void = () => undefined;
  messageReports.scrubEvidenceResolvedBefore.mockImplementation(() => new Promise<number>(r => { release = r; }));
  const first = runReportEvidenceRetentionTick(NOW);
  expect(await runReportEvidenceRetentionTick(NOW)).toBe(0);
  release(1);
  expect(await first).toBe(1);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledTimes(1);
});

it('start runs once immediately, then hourly; start twice keeps one timer; stop is idempotent', async () => {
  jest.useFakeTimers();
  startReportEvidenceRetentionJob();
  startReportEvidenceRetentionJob();
  await Promise.resolve();
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledTimes(2);
  expect(appeals.forgetWordsBefore).toHaveBeenCalledTimes(2);
  stopReportEvidenceRetentionJob();
  await jest.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
  expect(messageReports.scrubEvidenceResolvedBefore).toHaveBeenCalledTimes(2);
  expect(() => stopReportEvidenceRetentionJob()).not.toThrow();
});
