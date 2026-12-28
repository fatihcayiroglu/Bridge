// server/tests/api-versioning-contract.test.ts
// D10-40-09 — the HTTP API is versioned: `/api/v1/...` is the canonical path, the older `/api/...` without a
// version still answers the same router but says so with `Deprecation: true` and points to its successor with
// `Link: </api/v1>; rel="successor-version"` (RFC 8594 / draft-ietf-httpapi-deprecation-header). This checks the real
// `setupRoutes()`: every router that has a versionless mount also has its `/api/v1` twin, and a request to both
// reaches the same handler, with the deprecation headers only on the old path.

process.env.JWT_SECRET     = 'test-jwt-secret-abcdefghijklmnop';
process.env.REFRESH_SECRET = 'test-refresh-secret-abcdefghijkl';
process.env.NODE_ENV       = 'test';

jest.mock('sharp', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());

import express from 'express';
import type { Application } from 'express';
import request from 'supertest';
import { setupRoutes } from '../app/setupRoutes';

interface Mount { path: string; handlers: unknown[] }

function recordMounts(): Mount[] {
  const mounts: Mount[] = [];
  const app = {
    use: (...args: unknown[]) => {
      if (typeof args[0] === 'string') mounts.push({ path: args[0] as string, handlers: args.slice(1) });
      return app;
    },
    get: () => app, post: () => app, set: () => app, all: () => app, locals: {},
  } as unknown as Application;
  setupRoutes(app);
  return mounts;
}

describe('API versioning (D10-40-09)', () => {
  const mounts = recordMounts();
  const routerOf = (m: Mount): unknown => m.handlers[m.handlers.length - 1];

  it('every versionless /api mount has its canonical /api/v1 twin on the same router', () => {
    const versioned = mounts.filter((m) => m.path === '/api/v1' || m.path.startsWith('/api/v1/'));
    const old = mounts.filter((m) => (m.path === '/api' || m.path.startsWith('/api/')) && !versioned.includes(m)
      && m.handlers.length >= 2);
    expect(versioned.length).toBeGreaterThan(20);
    const missing = old
      .filter((m) => !versioned.some((v) => v.path === m.path.replace(/^\/api/, '/api/v1') && routerOf(v) === routerOf(m)))
      .map((m) => m.path);
    expect(missing).toEqual([]);
  });

  it('the versionless mount carries the deprecation step, the versioned one does not', () => {
    const v1Status = mounts.find((m) => m.path === '/api/v1/status');
    const oldStatus = mounts.find((m) => m.path === '/api/status');
    expect(v1Status?.handlers).toHaveLength(1);
    expect(oldStatus?.handlers).toHaveLength(2);
  });

  describe('over HTTP', () => {
    let app: Application;
    beforeAll(() => { app = express(); app.use(express.json()); setupRoutes(app); });

    it('the old path answers like the canonical one, and says it is deprecated with its successor', async () => {
      const canonical = await request(app).get('/api/v1/status');
      const old = await request(app).get('/api/status');
      expect(canonical.status).not.toBe(404);
      expect(old.status).toBe(canonical.status);
      expect(canonical.headers.deprecation).toBeUndefined();
      expect(old.headers.deprecation).toBe('true');
      expect(old.headers.link).toBe('</api/v1>; rel="successor-version"');
    });

    it('a protected route behaves the same on both paths (401 from its guard, not 404)', async () => {
      const canonical = await request(app).get('/api/v1/servers');
      const old = await request(app).get('/api/servers');
      expect(canonical.status).toBe(401);
      expect(old.status).toBe(401);
      expect(old.headers.deprecation).toBe('true');
    });
  });
});
