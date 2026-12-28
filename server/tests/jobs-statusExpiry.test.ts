process.env.NODE_ENV = 'test';

const mockFindExpired = jest.fn();
const mockFindById = jest.fn();
const mockChange = jest.fn();
const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };

jest.mock('../lib/logger', () => mockLogger);
jest.mock('../db/repositories', () => ({
  Users: { findExpiredStatus: (...a: any[]) => mockFindExpired(...a), findById: (...a: any[]) => mockFindById(...a) },
}));
jest.mock('../lib/presenceChoice', () => ({ changePresence: (...a: any[]) => mockChange(...a) }));

import { runStatusExpiryTick, startStatusExpiryJob, stopStatusExpiryJob } from '../jobs/statusExpiry';
import { INTENTS, LONGEST_STATUS_MS, normalizeIntent, statusEnd } from '../lib/presenceIntent';

beforeEach(() => { jest.clearAllMocks(); });

describe('status expiry (D10-22-16)', () => {
  const now = 1_000_000_000_000;
  const io = { to: jest.fn() } as any;

  test('clears the words, emoji, intent and end of each person whose time is up, through changePresence', async () => {
    mockFindExpired.mockResolvedValue(['a', 'b']);
    mockFindById.mockImplementation(async (id: string) => ({ _id: id, statusExpiresAt: now - 5 }));
    expect(await runStatusExpiryTick(io, now)).toBe(2);
    expect(mockFindExpired).toHaveBeenCalledWith(now, 200);
    expect(mockChange).toHaveBeenCalledWith('a', { statusText: '', statusEmoji: '', intent: null, statusExpiresAt: null }, { io });
    expect(mockChange).toHaveBeenCalledWith('b', expect.any(Object), { io });
  });

  test('leaves a person who set a new status meanwhile, or who is gone', async () => {
    mockFindExpired.mockResolvedValue(['later', 'kept', 'gone']);
    mockFindById.mockImplementation(async (id: string) => (
      id === 'later' ? { statusExpiresAt: now + 60_000 } : id === 'kept' ? { statusExpiresAt: null } : null));
    expect(await runStatusExpiryTick(io, now)).toBe(0);
    expect(mockChange).not.toHaveBeenCalled();
  });

  test('one failure does not stop the others, and a failed query is logged', async () => {
    mockFindExpired.mockResolvedValue(['a', 'b']);
    mockFindById.mockResolvedValue({ statusExpiresAt: now - 1 });
    mockChange.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ status: 'online' });
    expect(await runStatusExpiryTick(io, now)).toBe(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ userId: 'a', event: 'presence.expiry.failed' }), expect.any(String));

    mockFindExpired.mockRejectedValueOnce(new Error('db'));
    expect(await runStatusExpiryTick(io, now)).toBe(0);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'presence.expiry.tick_failed' }), expect.any(String));
  });

  test('runs once at a time, and starts and stops once', async () => {
    let release!: (v: string[]) => void;
    mockFindExpired.mockReturnValueOnce(new Promise<string[]>((r) => { release = r; }));
    const first = runStatusExpiryTick(io, now);
    expect(await runStatusExpiryTick(io, now)).toBe(0);
    release([]);
    expect(await first).toBe(0);

    jest.useFakeTimers();
    mockFindExpired.mockResolvedValue([]);
    startStatusExpiryJob(io);
    startStatusExpiryJob(io);
    expect(mockFindExpired).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    jest.advanceTimersByTime(60_000);
    expect(mockFindExpired).toHaveBeenCalledTimes(3);
    stopStatusExpiryJob();
    jest.advanceTimersByTime(120_000);
    expect(mockFindExpired).toHaveBeenCalledTimes(3);
    jest.useRealTimers();
  });
});

describe('intent and end rules (D10-22-15/16)', () => {
  test('an intent is one word of the list', () => {
    for (const intent of INTENTS) expect(normalizeIntent(intent)).toBe(intent);
    expect(normalizeIntent('shout')).toBe('');
    expect(normalizeIntent(7)).toBe('');
    expect(normalizeIntent(null)).toBe('');
  });

  test('an end is a whole time in the next 30 days, or none', () => {
    const now = 5_000;
    expect(statusEnd(undefined, now)).toBeNull();
    expect(statusEnd(null, now)).toBeNull();
    expect(statusEnd(0, now)).toBeNull();
    expect(statusEnd(now + 1, now)).toBe(now + 1);
    expect(statusEnd(now + LONGEST_STATUS_MS, now)).toBe(now + LONGEST_STATUS_MS);
    expect(statusEnd(now + LONGEST_STATUS_MS + 1, now)).toBeUndefined();
    expect(statusEnd(now, now)).toBeUndefined();
    expect(statusEnd(now + 0.5, now)).toBeUndefined();
    expect(statusEnd('9999', now)).toBeUndefined();
  });
});
