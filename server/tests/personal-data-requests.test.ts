// P10 (2026-12-10): the separate personal-data access request (routes/personalDataRequests.ts). The step-up guard
// and the admin guard are the real ones; only the database, authentication middleware and logger are stand-ins.
'use strict';
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const query = jest.fn();
const db: any = { _pool: { query: (...args: unknown[]) => query(...args) } };
const accounts: Record<string, { _id: string; tokenVersion: number; isAdmin?: boolean }> = {
  me: { _id: 'me', tokenVersion: 0 },
  other: { _id: 'other', tokenVersion: 0 },
  admin: { _id: 'admin', tokenVersion: 0, isAdmin: true },
};
const users = { findById: jest.fn(async (id: string) => accounts[id] ?? null) };
const info = jest.fn(), warn = jest.fn(), error = jest.fn();

jest.mock('../db/loader', () => ({ __esModule: true, default: db }));
jest.mock('../db/repositories', () => ({ Users: users, Auth: {} }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info, warn, error } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.get('x-test-user') ?? 'me' }; next(); },
  _invalidateTokenCache: () => undefined,
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next(), api: () => (_req: any, _res: any, next: () => void) => next() } }));

import accountRouter from '../routes/account';
import { adminPersonalDataRequestsRouter, parseCategories, ACCESS_REQUEST_DUE_MS } from '../routes/personalDataRequests';
import { stepUpHeader } from './helpers/stepUp';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/account', accountRouter);
  a.use('/api/admin/data-requests', adminPersonalDataRequestsRouter);
  return a;
}
const PROOF = (id = 'me') => stepUpHeader(id, 'sensitive-export');
const as = (id: string) => ({ 'x-test-user': id });

beforeEach(() => {
  query.mockReset();
  info.mockReset(); error.mockReset();
});

describe('POST /api/account/data-requests', () => {
  it('requires the sensitive-export step-up grant and touches no data without it', async () => {
    const res = await request(app()).post('/api/account/data-requests').send({ categories: ['other'] });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'sensitive-export', action: 'account.export' });
    const wrong = await request(app()).post('/api/account/data-requests').set(stepUpHeader('me', 'destructive-admin')).send({ categories: ['other'] });
    expect(wrong.status).toBe(403);
    // Another account's grant is refused.
    const stolen = await request(app()).post('/api/account/data-requests').set(PROOF('other')).send({ categories: ['other'] });
    expect(stolen.status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined], ['empty', []], ['not a list', 'other'], ['unknown category', ['everything']],
    ['injection attempt', ["other'); DROP TABLE users;--"]], ['non-string', [1]], ['too many', new Array(6).fill('other')],
    ['null element', [null]],
  ])('refuses %s categories with 400 and no query', async (_name, categories) => {
    const res = await request(app()).post('/api/account/data-requests').set(PROOF()).send({ categories });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_CATEGORIES');
    expect(query).not.toHaveBeenCalled();
  });

  it('records the request for the caller with fixed categories, deduplicated, due in 30 days', async () => {
    query.mockImplementation(async (_sql: string, params: unknown[]) => ({
      rows: [{ _id: params[0], categories: params[2], status: 'received', resolution: null, createdAt: params[3], dueAt: params[4], closedAt: null }],
    }));
    const res = await request(app()).post('/api/account/data-requests').set(PROOF())
      .send({ categories: ['client_error_metadata', 'notification_actors', 'client_error_metadata'], userId: 'other', status: 'completed' });
    expect(res.status).toBe(201);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO personal_data_requests');
    expect(sql).toContain("'received'");
    // The body cannot choose the owner or the status.
    expect(params[1]).toBe('me');
    expect(params[2]).toEqual(['client_error_metadata', 'notification_actors']);
    expect(Number(params[4]) - Number(params[3])).toBe(ACCESS_REQUEST_DUE_MS);
    expect(res.body.request).toMatchObject({ status: 'received', categories: ['client_error_metadata', 'notification_actors'] });
    expect(res.body.request).not.toHaveProperty('userId');
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.data_request.created', userId: 'me' }), expect.any(String));
  });

  it('answers 409 when a request is already open (unique index), 500 on other database errors', async () => {
    query.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const dup = await request(app()).post('/api/account/data-requests').set(PROOF()).send({ categories: ['other'] });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('REQUEST_ALREADY_OPEN');
    query.mockRejectedValueOnce(new Error('connection lost'));
    const failed = await request(app()).post('/api/account/data-requests').set(PROOF()).send({ categories: ['other'] });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('connection lost');
  });
});

describe('GET /api/account/data-requests', () => {
  it('lists only the caller\'s requests, without the operator who closed them', async () => {
    query.mockResolvedValueOnce({ rows: [{ _id: 'r1', status: 'completed' }] });
    const res = await request(app()).get('/api/account/data-requests').set(as('other'));
    expect(res.status).toBe(200);
    expect(res.body.requests).toEqual([{ _id: 'r1', status: 'completed' }]);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/WHERE "userId" = \$1/);
    expect(sql).not.toContain('closedBy');
    expect(params).toEqual(['other']);
  });
});

describe('admin: /api/admin/data-requests', () => {
  it('refuses a non-admin for listing and closing, without touching data', async () => {
    const list = await request(app()).get('/api/admin/data-requests').set(as('me'));
    const close = await request(app()).post('/api/admin/data-requests/r1/close').set(as('me')).send({ resolution: 'fulfilled' });
    expect([list.status, close.status]).toEqual([403, 403]);
    expect(query).not.toHaveBeenCalled();
  });

  it('lists open requests for an admin, oldest due first', async () => {
    query.mockResolvedValueOnce({ rows: [{ _id: 'r1', userId: 'me', categories: ['other'], createdAt: 1, dueAt: 2 }] });
    const res = await request(app()).get('/api/admin/data-requests').set(as('admin'));
    expect(res.status).toBe(200);
    expect(String(query.mock.calls[0][0])).toMatch(/WHERE status = 'received' ORDER BY "dueAt" ASC/);
  });

  it.each([['fulfilled', 'completed'], ['no_data', 'completed'], ['identity_not_verified', 'refused'], ['manifestly_unfounded', 'refused']])(
    'closes with resolution %s as %s and records the operator', async (resolution, status) => {
      query.mockResolvedValueOnce({ rows: [{ _id: 'r1', status, resolution, closedAt: 5 }] });
      const res = await request(app()).post('/api/admin/data-requests/r1/close').set(as('admin')).send({ resolution });
      expect(res.status).toBe(200);
      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("WHERE _id = $1 AND status = 'received'");
      expect(params[0]).toBe('r1');
      expect(params[1]).toBe(status);
      expect(params[2]).toBe(resolution);
      expect(params[4]).toBe('admin');
    });

  it.each([['unknown', 'done'], ['prototype key', 'toString'], ['missing', undefined], ['non-string', 1]])(
    'refuses a %s resolution with 400', async (_name, resolution) => {
      const res = await request(app()).post('/api/admin/data-requests/r1/close').set(as('admin')).send({ resolution });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_RESOLUTION');
      expect(query).not.toHaveBeenCalled();
    });

  it('answers 404 for a closed or unknown request', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app()).post('/api/admin/data-requests/gone/close').set(as('admin')).send({ resolution: 'no_data' });
    expect(res.status).toBe(404);
  });
});

describe('parseCategories', () => {
  it('accepts only known categories', () => {
    expect(parseCategories(['other', 'other'])).toEqual(['other']);
    expect(parseCategories(['__proto__'])).toBeNull();
  });
});
