// Real PostgreSQL: the owner marks a session as their own device (migration 145, D10-04-12). Marking needs a fresh proof
// and is told to every open session; taking a mark off needs none; a mark goes with its session and with the account;
// the sessions not marked can be ended together; and no rule of signing in changes for a marked session.
jest.mock('../../lib/captcha', () => ({
  ...jest.requireActual('../../lib/captcha'),
  checkSuspiciousLogin: jest.fn(async () => undefined),
}));
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
const mockTold: Array<{ userId: string; kind: string }> = [];
jest.mock('../../lib/sessionRevocation', () => ({
  ...jest.requireActual('../../lib/sessionRevocation'),
  tellLiveSessions: async (userId: string, kind: string) => { mockTold.push({ userId, kind }); },
  disconnectLiveSession: async () => undefined,
}));

import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { router as auth } from '../../routes/auth';
import { makeRefreshToken, makeToken, sessionStillOpen } from '../../middleware/auth';
import { Auth } from '../../db/repositories';
import { stepUpHeader } from '../helpers/stepUp';

const db = require('../../db/loader').default;
if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the trusted session tests');

const ID = 'pgt-trust-a';
const OTHER = 'pgt-trust-b';
const user = { _id: ID, username: ID, tokenVersion: 0 };
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await db._pool.query(sql, params)).rows;
const app = express();
app.use(express.json(), cookieParser());
app.use('/api', auth);

const as = (sid: string) => ({ Authorization: `Bearer ${makeToken(user, sid)}` });
const list = async (sid = 'pgt-t-here') => (await request(app).get('/api/me/sessions').set(as(sid)).expect(200)).body as {
  sessions: Array<{ id: string; current: boolean; trusted: boolean; name: string | null; trustedAt: number | null }>;
  activity: Array<{ kind: string }>;
};
const trust = (sid: string, target: string, body: object = {}, proved = true) => {
  const call = request(app).put(`/api/me/sessions/${target}/trust`).set(as(sid)).send(body);
  return proved ? call.set(stepUpHeader(ID, 'account-security')) : call;
};

describe('real PostgreSQL: trusted devices', () => {
  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    mockTold.length = 0;
    await q('DELETE FROM users WHERE _id = ANY($1)', [[ID, OTHER]]);
    for (const id of [ID, OTHER]) await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [id]);
    for (const sid of ['pgt-t-here', 'pgt-t-laptop', 'pgt-t-strange']) await makeRefreshToken(user, { sid, client: 'firefox/linux' });
    await makeRefreshToken({ _id: OTHER, username: OTHER, tokenVersion: 0 }, { sid: 'pgt-t-theirs', client: null });
  });
  afterAll(async () => { await q('DELETE FROM users WHERE _id = ANY($1)', [[ID, OTHER]]); await db._pool.end(); });

  it('marks nothing until the owner does, and marking needs a fresh proof', async () => {
    expect((await list()).sessions.every((s) => !s.trusted && s.name === null)).toBe(true);
    const refused = await trust('pgt-t-here', 'pgt-t-laptop', { name: 'My laptop' }, false);
    expect([refused.status, refused.body.error, refused.body.action]).toEqual([403, 'STEP_UP_REQUIRED', 'session.trust']);
    expect(await q('SELECT * FROM trusted_sessions WHERE "userId" = $1', [ID])).toEqual([]);
  });

  it('marks one session with a name, tells every open session and notes it; renaming keeps the first time', async () => {
    const first = await trust('pgt-t-here', 'pgt-t-laptop', { name: '  My laptop ' }).expect(200);
    expect(first.body).toMatchObject({ family: 'pgt-t-laptop', name: 'My laptop' });
    expect(mockTold).toEqual([{ userId: ID, kind: 'session_trusted' }]);
    const again = await trust('pgt-t-here', 'pgt-t-laptop', { name: 'Work laptop' }).expect(200);
    expect(again.body.trustedAt).toBe(first.body.trustedAt);
    const seen = await list();
    expect(seen.sessions.find((s) => s.id === 'pgt-t-laptop')).toMatchObject({ trusted: true, name: 'Work laptop', trustedAt: first.body.trustedAt });
    expect(seen.sessions.find((s) => s.id === 'pgt-t-strange')).toMatchObject({ trusted: false, name: null });
    expect(seen.activity.map((a) => a.kind)).toContain('session_trusted');
  });

  it('refuses a name that is not one short line, and a session that is not the caller\'s or not open', async () => {
    for (const name of ['x'.repeat(41), 'two\nlines', 'zero\u200bwidth', 7]) await trust('pgt-t-here', 'pgt-t-laptop', { name }).expect(400);
    await trust('pgt-t-here', 'pgt-t-theirs').expect(404);
    await trust('pgt-t-here', 'pgt-t-nowhere').expect(404);
    expect(await q('SELECT * FROM trusted_sessions')).toEqual([]);
  });

  it('takes a mark off without a proof, and says when there was none', async () => {
    await trust('pgt-t-here', 'pgt-t-laptop').expect(200);
    const off = await request(app).delete('/api/me/sessions/pgt-t-laptop/trust').set(as('pgt-t-strange')).expect(200);
    expect(off.body).toEqual({ ok: true, had: true });
    expect((await request(app).delete('/api/me/sessions/pgt-t-laptop/trust').set(as('pgt-t-here')).expect(200)).body.had).toBe(false);
    expect((await list()).activity.map((a) => a.kind)).toContain('session_untrusted');
  });

  it('ends only the sessions not marked, never the one that asks', async () => {
    await trust('pgt-t-here', 'pgt-t-laptop').expect(200);
    await request(app).delete('/api/me/sessions?untrusted=2').set(as('pgt-t-here')).expect(400);
    const done = await request(app).delete('/api/me/sessions?untrusted=1').set(as('pgt-t-here')).expect(200);
    expect(done.body).toEqual({ ended: 1 });
    expect((await list()).sessions.map((s) => s.id).sort()).toEqual(['pgt-t-here', 'pgt-t-laptop']);
    expect(await Auth.sessionIsOpen(OTHER, 'pgt-t-theirs')).toBe(true);
  });

  it('a mark goes with its session, with signing out everywhere, and with the account', async () => {
    await trust('pgt-t-here', 'pgt-t-laptop').expect(200);
    await trust('pgt-t-here', 'pgt-t-strange').expect(200);
    await request(app).delete('/api/me/sessions/pgt-t-laptop').set(as('pgt-t-here')).expect(200);
    expect((await q('SELECT family FROM trusted_sessions WHERE "userId" = $1', [ID])).map((r) => r.family)).toEqual(['pgt-t-strange']);
    // A mark left by a session that ended some other way is dropped when the list is read.
    await Auth.endSession(ID, 'pgt-t-strange');
    await list();
    expect(await q('SELECT * FROM trusted_sessions WHERE "userId" = $1', [ID])).toEqual([]);
    await trust('pgt-t-here', 'pgt-t-here').expect(200);
    await q('DELETE FROM users WHERE _id = $1', [ID]);
    expect(await q('SELECT * FROM trusted_sessions WHERE "userId" = $1', [ID])).toEqual([]);
  });

  it('changes no rule of signing in: an ended session stays ended though it was marked', async () => {
    await trust('pgt-t-here', 'pgt-t-laptop').expect(200);
    await Auth.endSession(ID, 'pgt-t-laptop');
    expect(await sessionStillOpen({ id: ID, sid: 'pgt-t-laptop' })).toBe(false);
    await request(app).get('/api/me/sessions').set(as('pgt-t-laptop')).expect(401);
  });
});
