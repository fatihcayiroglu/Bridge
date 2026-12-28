// Bridge Continuity on real PostgreSQL (migration 133): offers go only between open sessions of one account, the other
// device hears what kind of thing it is and nothing of its contents, an offer is accepted once and within its minute,
// a session that ended offers nothing any more, and clipboard text goes only when the account allows it.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return {
    ...real,
    authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
      const [id, sid] = String(req.headers['x-as']).split('/');
      req.user = { id, username: id, ...(sid ? { sid } : {}) };
      next();
    },
  };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';

const db = require('../../db/loader').default;
const { default: handoffRouter } = require('../../routes/accountHandoff');
const { normalizePayload, HandoffError } = require('../../lib/handoff');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-ho-';
const [ADA, EVE] = [`${P}ada`, `${P}eve`];
const [PHONE, LAPTOP, OLD, EVES] = ['s-phone', 's-laptop', 's-old', 's-eve'].map((s) => P + s) as [string, string, string, string];

RUN('handoff between devices', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const told: Array<{ room: string; event: string; data: Record<string, unknown> }> = [];
  const app = express();
  const as = (who: string, method: 'get' | 'post' | 'put', path: string, body?: object) =>
    request(app)[method](`/api/account/handoff${path}`).set('x-as', who).send(body);
  const session = async (userId: string, family: string, client: string, used = false) =>
    q(`INSERT INTO refresh_tokens (token, "userId", family, used, client, "startedAt", "createdAt", "expiresAt", "tokenVersion")
       VALUES ($1, $2, $3, $4, $5, 1, $6, $7, 0)`, [`${family}-t`, userId, family, used, client, Date.now(), Date.now() + 86_400_000]);
  const clean = async () => {
    await q('DELETE FROM handoffs WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM refresh_tokens WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', {
      to: (room: string) => ({ emit: (event: string, data: Record<string, unknown>) => { told.push({ room, event, data }); } }),
      in: (room: string) => ({ fetchSockets: async () => (room === `session:${LAPTOP}` ? [{}] : []) }),
    });
    app.use('/api/account/handoff', handoffRouter);
    for (const id of [ADA, EVE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await session(ADA, PHONE, 'mobile/android');
    await session(ADA, LAPTOP, 'firefox/linux');
    await session(ADA, OLD, 'chrome/windows');
    await session(EVE, EVES, 'safari/macos');
  });
  beforeEach(async () => { told.length = 0; await q('DELETE FROM handoffs WHERE "userId" LIKE $1', [`${P}%`]); });
  afterAll(async () => { await clean(); await db._pool.end(); });

  it('lists the other open sessions, which one is connected, and not this one', async () => {
    const res = await as(`${ADA}/${PHONE}`, 'get', '/devices');
    expect(res.body.devices.map((d: { id: string }) => d.id).sort()).toEqual([LAPTOP, OLD].sort());
    expect(res.body.devices.find((d: { id: string }) => d.id === LAPTOP)).toEqual(expect.objectContaining({ client: 'firefox/linux', online: true }));
    expect(res.body.continuity).toEqual({ clipboard: false });
    expect((await as(ADA, 'get', '/devices')).body.code).toBe('NO_SESSION');
  });

  it('offers a conversation with its draft; the other device hears only the kind, and accepts it once', async () => {
    const offered = await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'conversation', payload: { place: 'channel', serverId: 's1', channelId: 'c1', draft: 'half a sentence' } });
    expect(offered.status).toBe(201);
    const notice = told.find((t) => t.event === 'handoff:offer')!;
    expect(notice.room).toBe(`session:${LAPTOP}`);
    expect(notice.data).toEqual(expect.objectContaining({ kind: 'conversation', from: { id: PHONE, client: 'mobile/android' }, notice: { place: 'channel', hasDraft: true } }));
    expect(JSON.stringify(notice.data)).not.toContain('half a sentence');
    expect((await as(`${ADA}/${LAPTOP}`, 'get', '/pending')).body.offers).toHaveLength(1);
    // Only the session it was offered to may take it.
    expect((await as(`${ADA}/${OLD}`, 'post', `/${offered.body.id}/accept`)).status).toBe(404);
    expect((await as(`${EVE}/${EVES}`, 'post', `/${offered.body.id}/accept`)).status).toBe(404);
    const taken = await as(`${ADA}/${LAPTOP}`, 'post', `/${offered.body.id}/accept`);
    expect(taken.body.payload).toEqual({ kind: 'conversation', place: 'channel', serverId: 's1', channelId: 'c1', draft: 'half a sentence' });
    expect(told.some((t) => t.event === 'handoff:accepted' && t.room === `session:${PHONE}`)).toBe(true);
    // Once: a replay finds nothing.
    expect((await as(`${ADA}/${LAPTOP}`, 'post', `/${offered.body.id}/accept`)).body.code).toBe('HANDOFF_GONE');
  });

  it('refuses another account, a closed session, oneself, and what cannot be handed over', async () => {
    expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: EVES, kind: 'link', payload: { url: 'https://a.example' } })).status).toBe(404);
    expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: PHONE, kind: 'link', payload: { url: 'https://a.example' } })).status).toBe(404);
    expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'link', payload: { url: 'javascript:alert(1)' } })).body.code).toBe('INVALID_LINK');
    expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'secret', payload: {} })).body.code).toBe('INVALID_HANDOFF');
    expect(told).toHaveLength(0);
  });

  it('an offer of a session that ended is not given, and one past its minute is gone', async () => {
    const offered = await as(`${ADA}/${OLD}`, 'post', '', { to: LAPTOP, kind: 'call', payload: { serverId: 's1', channelId: 'v1', camera: true } });
    expect(told[0]!.data.notice).toEqual({ camera: true });
    await q('UPDATE refresh_tokens SET used = true WHERE family = $1', [OLD]);
    expect((await as(`${ADA}/${LAPTOP}`, 'post', `/${offered.body.id}/accept`)).body.code).toBe('SENDER_GONE');
    await q('UPDATE refresh_tokens SET used = false WHERE family = $1', [OLD]);
    const late = await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'link', payload: { url: 'https://a.example' } });
    await q('UPDATE handoffs SET "expiresAt" = 1 WHERE _id = $1', [late.body.id]);
    expect((await as(`${ADA}/${LAPTOP}`, 'post', `/${late.body.id}/accept`)).body.code).toBe('HANDOFF_GONE');
  });

  it('either side may decline, and the other hears it', async () => {
    const offered = await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'message', payload: { channelId: 'c1', messageId: 'm1' } });
    expect((await as(`${ADA}/${LAPTOP}`, 'post', `/${offered.body.id}/decline`)).status).toBe(200);
    expect(told.some((t) => t.event === 'handoff:declined' && t.room === `session:${PHONE}`)).toBe(true);
    expect((await as(`${ADA}/${PHONE}`, 'post', `/${offered.body.id}/decline`)).status).toBe(404);
  });

  it('no more than five offers wait at once', async () => {
    for (let i = 0; i < 5; i++) expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'link', payload: { url: `https://a.example/${i}` } })).status).toBe(201);
    expect((await as(`${ADA}/${PHONE}`, 'post', '', { to: LAPTOP, kind: 'link', payload: { url: 'https://a.example/6' } })).body.code).toBe('TOO_MANY_OFFERS');
  });

  it('clipboard text goes only when the account allows it, and stops when it no longer does', async () => {
    const clip = { to: LAPTOP, kind: 'clipboard', payload: { text: 'copied words' } };
    expect((await as(`${ADA}/${PHONE}`, 'post', '', clip)).body.code).toBe('CLIPBOARD_OFF');
    expect((await as(`${ADA}/${PHONE}`, 'put', '/settings', { clipboard: 'yes' })).status).toBe(400);
    expect((await as(`${ADA}/${PHONE}`, 'put', '/settings', { clipboard: true })).body).toEqual({ continuity: { clipboard: true } });
    const offered = await as(`${ADA}/${PHONE}`, 'post', '', clip);
    expect(offered.status).toBe(201);
    expect(JSON.stringify(told)).not.toContain('copied words');
    await as(`${ADA}/${PHONE}`, 'put', '/settings', { clipboard: false });
    expect((await as(`${ADA}/${LAPTOP}`, 'post', `/${offered.body.id}/accept`)).body.code).toBe('CLIPBOARD_OFF');
  });

  it('what may be handed over is made plain', () => {
    const code = (kind: string, payload: unknown) => { try { normalizePayload(kind, payload); return null; } catch (e) { return e instanceof HandoffError ? e.code : String(e); } };
    expect(normalizePayload('conversation', { place: 'dm', userId: 'u1', draft: 'a\u0000b' })).toEqual({ kind: 'conversation', place: 'dm', userId: 'u1', draft: 'ab' });
    expect(normalizePayload('conversation', { place: 'gdm', groupId: 'g1' })).toEqual({ kind: 'conversation', place: 'gdm', groupId: 'g1', draft: '' });
    expect(code('conversation', { place: 'nowhere' })).toBe('INVALID_HANDOFF');
    expect(code('conversation', { place: 'channel', serverId: 's 1', channelId: 'c' })).toBe('INVALID_HANDOFF');
    expect(code('conversation', { place: 'dm', userId: 'u', draft: 'x'.repeat(2001) })).toBe('HANDOFF_TOO_LONG');
    expect(normalizePayload('game', { channelId: 'c1', activity: 'chess' })).toEqual({ kind: 'game', channelId: 'c1', activity: 'chess' });
    expect(code('game', { channelId: 'c1', activity: 'Chess!' })).toBe('INVALID_HANDOFF');
    expect(code('clipboard', { text: '   ' })).toBe('INVALID_HANDOFF');
    expect(code('clipboard', { text: 'x'.repeat(4001) })).toBe('HANDOFF_TOO_LONG');
    expect(code('link', { url: 'https://u:p@a.example' })).toBe('INVALID_LINK');
    expect(code('link', null)).toBe('INVALID_HANDOFF');
    expect(code('message', { channelId: 'c1' })).toBe('INVALID_HANDOFF');
  });
});
