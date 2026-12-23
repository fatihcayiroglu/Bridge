// server/tests/message-item-mount-contract.test.ts
// Reporting a message and reading its edit history are called under /api/messages by the web
// client and the native one. The router was mounted under /api/channels only, so both answered
// 404 in production, while the endpoint suites passed: they mount the router themselves.
// This suite asks the application's own setupRoutes().

process.env.JWT_SECRET     = 'test-jwt-secret-abcdefghijklmnop';
process.env.REFRESH_SECRET = 'test-refresh-secret-abcdefghijkl';
process.env.NODE_ENV       = 'test';

jest.mock('sharp', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());

import express from 'express';
import request from 'supertest';
import { setupRoutes } from '../app/setupRoutes';

const app = express();
app.use(express.json());
beforeAll(() => { setupRoutes(app); });

describe.each(['/api/messages', '/api/v1/messages'])('%s', (base) => {
  it.each([
    ['post', `${base}/m1/report`],
    ['get', `${base}/m1/history`],
  ] as const)('%s %s exists and wants a signed-in user', async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
  });

  it('serves nothing else of the channel routes', async () => {
    for (const path of [`${base}/bulk`, `${base}/m1`]) {
      expect((await request(app).delete(path)).status).toBe(404);
    }
    expect((await request(app).post(`${base}/m1/react`)).status).toBe(404);
  });
});
