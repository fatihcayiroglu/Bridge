// Verified links on real PostgreSQL (migration 134): a page that links back with rel="me", or carries the person's
// own code, is kept as theirs and shown on the profile and on the federated actor; a page that does neither, cannot be
// read or is not a web page is refused with the reason; at most five; removing one forgets it.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));
const pages = new Map<string, { type: string; body: string; status?: number } | 'down'>();
jest.mock('../../lib/fetch', () => ({
  ...jest.requireActual('../../lib/fetch'),
  fetchT: jest.fn(async (url: string) => {
    const page = pages.get(String(url));
    if (!page || page === 'down') throw new Error('unreachable');
    return new Response(page.body, { status: page.status ?? 200, headers: { 'content-type': page.type } });
  }),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: profileRouter } = require('../../routes/accountProfile');
const { default: usersRouter } = require('../../routes/users');
const { verificationCode } = require('../../lib/linkVerification');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const ADA = 'pgt-vl-ada';

RUN('verified links', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const as = (method: 'get' | 'post' | 'delete', path: string, body?: object) => request(app)[method](`/api${path}`).set('x-as', ADA).send(body);
  const before = process.env.INSTANCE_URL;

  beforeAll(async () => {
    process.env.INSTANCE_URL = 'https://bridge.example';
    await db._initSchema();
    await q('DELETE FROM users WHERE _id = $1', [ADA]);
    await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 1)`, [ADA]);
    app.use(express.json());
    app.use('/api/account/profile-faces', profileRouter);
    app.use('/api/users', usersRouter);
  });
  afterAll(async () => {
    process.env.INSTANCE_URL = before;
    await q('DELETE FROM users WHERE _id = $1', [ADA]);
    await db._pool.end();
  });

  it('keeps pages that vouch, refuses the rest with a reason, and shows them to everyone', async () => {
    const info = await as('get', '/account/profile-faces/links');
    expect(info.body).toEqual({ links: [], code: verificationCode(ADA), profile: `https://bridge.example/profile/${ADA}` });

    pages.set('https://ada.example/', { type: 'text/html', body: `<html><a rel="me noopener" href="https://bridge.example/profile/${ADA}/">Bridge</a></html>` });
    pages.set('https://blog.example/', { type: 'text/html; charset=utf-8', body: `<meta name="bridge-verification" content="${verificationCode(ADA)}">` });
    pages.set('https://other.example/', { type: 'text/html', body: '<a rel="me" href="https://bridge.example/profile/someone-else">x</a><meta name="bridge-verification" content="wrong">' });
    pages.set('https://file.example/', { type: 'application/pdf', body: '%PDF' });
    pages.set('https://gone.example/', { type: 'text/html', body: '', status: 404 });
    pages.set('https://down.example/', 'down');

    expect((await as('post', '/account/profile-faces/links', { url: 'https://ada.example/#me' })).body.links).toEqual([{ url: 'https://ada.example/', verifiedAt: expect.any(Number) }]);
    expect((await as('post', '/account/profile-faces/links', { url: 'https://blog.example' })).status).toBe(200);
    for (const [url, code] of [['https://other.example', 'LINK_NOT_VOUCHED'], ['https://file.example', 'LINK_NOT_HTML'], ['https://gone.example', 'LINK_UNREACHABLE'], ['https://down.example', 'LINK_UNREACHABLE']] as const) {
      const res = await as('post', '/account/profile-faces/links', { url });
      expect([res.status, res.body.code]).toEqual([422, code]);
    }
    for (const url of ['javascript:alert(1)', 'https://me:pw@ada.example/', 42]) {
      expect((await as('post', '/account/profile-faces/links', { url })).body.code).toBe('INVALID_LINK');
    }
    const stored = (await q('SELECT "verifiedLinks" FROM users WHERE _id = $1', [ADA]))[0]!.verifiedLinks as Array<{ url: string }>;
    expect(stored.map((l) => l.url)).toEqual(['https://ada.example/', 'https://blog.example/']);
    // Verifying the same page again keeps one entry, now the newest.
    expect((await as('post', '/account/profile-faces/links', { url: 'https://ada.example/' })).body.links).toHaveLength(2);

    const seen = await request(app).get(`/api/users/${ADA}`).set('x-as', 'pgt-vl-someone');
    expect(seen.body.verifiedLinks ?? seen.body.user?.verifiedLinks).toEqual(['https://blog.example/', 'https://ada.example/']);

    for (let i = 0; i < 3; i += 1) {
      pages.set(`https://p${i}.example/`, { type: 'text/html', body: `<link rel="me" href="https://bridge.example/api/federation/users/${ADA}">` });
      expect((await as('post', '/account/profile-faces/links', { url: `https://p${i}.example/` })).status).toBe(200);
    }
    pages.set('https://p9.example/', { type: 'text/html', body: `<a rel=me href=https://bridge.example/profile/${ADA}>x</a>` });
    expect((await as('post', '/account/profile-faces/links', { url: 'https://p9.example/' })).body.code).toBe('TOO_MANY_LINKS');

    expect((await as('delete', '/account/profile-faces/links', { url: 'https://ada.example/' })).body.links).toHaveLength(4);
    for (const url of ['https://blog.example/', 'https://p0.example/', 'https://p1.example/', 'https://p2.example/']) await as('delete', '/account/profile-faces/links', { url });
    expect((await q('SELECT "verifiedLinks" FROM users WHERE _id = $1', [ADA]))[0]!.verifiedLinks).toBeNull();
  });
});
