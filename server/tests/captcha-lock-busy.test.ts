// Found by the P9-06 load harness (2026-11-25): 20 concurrent registrations from one IP made the security-state
// lock wait time out, which surfaced as HTTP 500 "Internal server error". Lock CONTENTION is now a refusal with
// retry semantics (429 + Retry-After); Redis outages stay fail-closed 503 and other errors pass through unchanged.
process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.NODE_ENV = 'test';

const mockWithKeyLock = jest.fn();
let mockRedisUp = true;
jest.mock('../lib/redisAdapter', () => {
  class MutationLockTimeoutError extends Error {
    constructor(readonly key: string) { super(`Redis mutation lock timeout: ${key}`); this.name = 'MutationLockTimeoutError'; }
  }
  return {
    MutationLockTimeoutError,
    isRedisAvailable: () => mockRedisUp,
    cache: {
      withKeyLock: (...a: unknown[]) => mockWithKeyLock(...a),
      get: jest.fn(async () => null), set: jest.fn(async () => undefined),
      getAuthoritative: jest.fn(async () => null), setAuthoritative: jest.fn(async () => undefined), delAuthoritative: jest.fn(async () => undefined),
    },
  };
});
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../lib/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../lib/mailer', () => ({ sendSuspiciousLoginAlert: jest.fn() }));

import express from 'express';
import request from 'supertest';
import { MutationLockTimeoutError } from '../lib/redisAdapter';
import { SecurityStateBusyError, claimRegistrationSlot, loginLockMiddleware } from '../lib/captcha';
import { errorHandler } from '../middleware/errorHandler';

beforeEach(() => { mockWithKeyLock.mockReset(); mockRedisUp = true; Object.values(mockLogger).forEach((f) => f.mockReset()); });

describe('security-state lock contention', () => {
  test('a lock timeout becomes SecurityStateBusyError (429, retry in 1 s)', async () => {
    mockWithKeyLock.mockRejectedValue(new MutationLockTimeoutError('captcha-security:registration:1.2.3.4'));
    const err = await claimRegistrationSlot('1.2.3.4').catch((e) => e);
    expect(err).toBeInstanceOf(SecurityStateBusyError);
    expect(err).toMatchObject({ status: 429, expose: true, retryAfterSeconds: 1 });
    expect(mockWithKeyLock.mock.calls[0][0]).toBe('captcha-security:registration:1.2.3.4');
  });

  test('errors from the guarded operation and Redis outages are NOT turned into "busy"', async () => {
    mockWithKeyLock.mockRejectedValue(new Error('boom inside'));
    await expect(claimRegistrationSlot('1.2.3.4')).rejects.toThrow('boom inside');
    mockRedisUp = false;
    await expect(claimRegistrationSlot('1.2.3.4')).rejects.toThrow(/Redis CAPTCHA coordination unavailable/);
  });

  test('the security middleware answers 429 + Retry-After for contention and still fails closed (503) otherwise', async () => {
    const app = express();
    app.post('/login', loginLockMiddleware, (_req, res) => { res.json({ ok: true }); });
    mockWithKeyLock.mockRejectedValue(new MutationLockTimeoutError('captcha-security:login:x'));
    const busy = await request(app).post('/login');
    expect(busy.status).toBe(429);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.body).toEqual({ error: 'Too many simultaneous attempts. Please try again in a moment.', retryAfter: 1 });
    expect(mockLogger.error).not.toHaveBeenCalled();
    mockRedisUp = false;
    const down = await request(app).post('/login');
    expect(down.status).toBe(503);
    expect(mockLogger.error).toHaveBeenCalled();
  });

  test('the global error handler sends 429 with Retry-After for a route that hits contention, without an error log', async () => {
    const app = express();
    app.post('/register', async (_req, _res, next) => {
      mockWithKeyLock.mockRejectedValueOnce(new MutationLockTimeoutError('captcha-security:registration:x'));
      try { await claimRegistrationSlot('x'); } catch (e) { next(e); }
    });
    app.use(errorHandler);
    const res = await request(app).post('/register');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body).toEqual({ error: 'Too many simultaneous attempts. Please try again in a moment.' });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  test('the lock timeout keeps its previous message text', () => {
    expect(new MutationLockTimeoutError('k').message).toBe('Redis mutation lock timeout: k');
    expect(new MutationLockTimeoutError('k')).toBeInstanceOf(Error);
  });
});
