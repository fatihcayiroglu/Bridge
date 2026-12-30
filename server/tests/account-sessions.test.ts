// Sessions one by one: what is listed, and that ending one ends every token made for it, and nothing else.
import { createHash } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());
jest.mock('../db/index', () => require('../db/loader'));
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
jest.mock('../lib/captcha', () => ({
  botFilterMiddleware: mockPass, loginLockMiddleware: mockPass(), progressiveCaptchaMiddleware: mockPass(),
  captchaMiddleware: mockPass(), registrationThrottleMiddleware: mockPass(),
  takeLoginTry: jest.fn().mockResolvedValue(0), recordFailedLogin: jest.fn(), recordSuccessfulLogin: jest.fn(), recordRegistration: jest.fn(),
  checkSuspiciousLogin: (...args: unknown[]) => mockCheck(...args),
  claimRegistrationSlot: jest.fn().mockResolvedValue(true), _getIp: () => '127.0.0.1', GENERIC_LOGIN_ERROR: 'no',
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
const mockRoom = { fetchSockets: jest.fn(async () => []), emit: jest.fn(), disconnectSockets: jest.fn() };
const mockIn = jest.fn((_room: string) => mockRoom);
const mockCheck = jest.fn(async (..._args: unknown[]): Promise<void> => undefined);
const mockAsk = jest.fn();
jest.mock('../lib/outboundBreaker', () => ({ guardedFetch: (...args: unknown[]) => mockAsk(...args) }));
jest.mock('../socket', () => ({ getIo: () => ({ in: mockIn }) }));

import { router } from '../routes/auth';
import { Auth, Notifications } from '../db/repositories';
import { clientLabel } from '../lib/accountSessions';
import { tryPasswordOf } from '../lib/loginGuard';
import { makeMediaToken, sessionStillOpen, verifyAccessToken, verifyToken } from '../middleware/auth';
import { SocketTokenLifetime } from '../socket/socketTokenLifetime';

const app = express();
app.use(express.json(), cookieParser());
app.use('/api', router);

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const PHONE = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
let person = 0;
interface Signed { token: string; sid: string; id: string; refresh: string }

async function sign(path: string, username: string, agent: string): Promise<Signed> {
  const res = await request(app).post(path).set('User-Agent', agent).send({ username, password: 'long-enough-1', birthDate: '1990-01-01' });
  expect(res.status).toBe(200);
  const claims = verifyToken(res.body.token);
  const cookie = String(res.headers['set-cookie']).match(/bridge_refresh=([^;]+)/)?.[1] ?? '';
  return { token: res.body.token, sid: String(claims?.sid), id: String(claims?.id), refresh: cookie };
}
const list = (s: Signed) => request(app).get('/api/me/sessions').set('Authorization', `Bearer ${s.token}`);
const end = (s: Signed, id = '') =>
  request(app).delete(`/api/me/sessions${id && `/${id}`}`).set('Authorization', `Bearer ${s.token}`);

async function two(): Promise<{ laptop: Signed; phone: Signed }> {
  const name = `kisi${++person}`;
  const laptop = await sign('/api/register', name, FIREFOX);
  return { laptop, phone: await sign('/api/login', name, PHONE) };
}

describe('account sessions', () => {
  beforeEach(() => mockIn.mockClear());

  it('are listed with what the owner recognises them by, and nothing that identifies the device', async () => {
    const { laptop } = await two();
    const { body } = await list(laptop);
    expect(body.sessions.map((s: { client: string; current: boolean }) => [s.client, s.current]).sort())
      .toEqual([['chrome/android', false], ['firefox/linux', true]]);
    // Besides these, only the owner's own mark of a trusted device and the name they gave it (migration 145).
    expect(Object.keys(body.sessions[0]).sort()).toEqual(['client', 'current', 'id', 'name', 'startedAt', 'trusted', 'trustedAt', 'usedAt']);
    expect(body.sessions.map((s: { trusted: boolean; name: unknown; trustedAt: unknown }) => [s.trusted, s.name, s.trustedAt])).toEqual([[false, null, null], [false, null, null]]);
    expect(body.activity.map((a: { kind: string }) => a.kind)).toEqual(['sign_in', 'sign_in']);
    expect(JSON.stringify(body)).not.toMatch(/Mozilla|127\.0\.0\.1|140\.0/);
  });

  it('end one by one: API, media, renewal, live connections and pushes at once', async () => {
    const { laptop, phone } = await two();
    await Notifications.upsertNativeToken(phone.id, 'android', 'push-phone', phone.sid);
    await Notifications.upsertNativeToken(phone.id, 'android', 'push-laptop', laptop.sid);
    const media = verifyToken(makeMediaToken({ _id: phone.id, username: 'x', tokenVersion: 0 }, phone.sid));
    expect(await sessionStillOpen(media ?? {})).toBe(true);

    expect((await end(laptop, phone.sid)).status).toBe(200);
    expect((await list(phone)).status).toBe(401);
    expect(await verifyAccessToken(phone.token)).toBeNull();
    expect(await sessionStillOpen(media ?? {})).toBe(false);
    expect((await request(app).post('/api/refresh').send({ refreshToken: phone.refresh })).status).toBe(401);
    expect(mockIn.mock.calls).toEqual([[`session:${phone.sid}`]]);
    const left = await Notifications.findNativeTokensForUser(phone.id) as Array<{ token: string }>;
    expect(left.map((t) => t.token)).toEqual(['push-laptop']);

    const { status, body } = await list(laptop);
    expect(status).toBe(200);
    expect(body.sessions).toHaveLength(1);
    expect(body.activity[0]).toMatchObject({ kind: 'session_ended', client: 'chrome/android' });
    expect((await end(laptop, phone.sid)).status).toBe(404);
  });

  it('keep their id, name and beginning when the token is renewed', async () => {
    const { laptop } = await two();
    const before = (await list(laptop)).body.sessions.find((s: { current: boolean }) => s.current);
    const renewed = await request(app).post('/api/refresh').send({ refreshToken: laptop.refresh });
    expect(verifyToken(renewed.body.token)?.sid).toBe(laptop.sid);
    const after = (await list({ ...laptop, token: renewed.body.token })).body.sessions;
    expect(after).toHaveLength(2);
    expect(after.find((s: { current: boolean }) => s.current))
      .toMatchObject({ id: before.id, client: 'firefox/linux', startedAt: before.startedAt });
  });

  it('all others can be ended, and the one that asks stays', async () => {
    const { laptop, phone } = await two();
    expect((await end(laptop)).body).toEqual({ ended: 1 });
    expect((await list(phone)).status).toBe(401);
    expect((await list(laptop)).body.sessions).toHaveLength(1);
  });

  it('come with the one that asks first, then as they were last used', async () => {
    const { laptop } = await two();
    const { body } = await list(laptop);
    expect(body.sessions.map((s: { current: boolean }) => s.current)).toEqual([true, false]);
  });

  it('a sign-in from a new place is noted as such and told to the open sessions, without where it was', async () => {
    const { laptop } = await two();
    mockCheck.mockImplementationOnce(async (...args) => { await (args[2] as (isNew: boolean) => Promise<void>)(true); });
    await sign('/api/login', `kisi${person}`, PHONE);
    expect(mockIn).toHaveBeenLastCalledWith(`user:${laptop.id}`);
    expect(mockRoom.emit).toHaveBeenLastCalledWith('account:notice', { kind: 'sign_in_new', client: 'chrome/android' });
    expect((await list(laptop)).body.activity.map((a: { kind: string }) => a.kind).sort()).toEqual(['sign_in', 'sign_in', 'sign_in_new']);
  });

  it('a sign-in is noted once, also when nobody can say whether the place is known', async () => {
    const { laptop } = await two();
    mockCheck.mockImplementationOnce(async (...args) => { await (args[2] as (isNew: boolean) => Promise<void>)(false); throw new Error('mail'); });
    await sign('/api/login', `kisi${person}`, PHONE);
    mockCheck.mockRejectedValueOnce(new Error('store'));
    await sign('/api/login', `kisi${person}`, PHONE);
    expect((await list(laptop)).body.activity.map((a: { kind: string }) => a.kind)).toEqual(['sign_in', 'sign_in', 'sign_in', 'sign_in']);
  });

  it('signing out ends the whole session, not only the token it was asked with', async () => {
    const { phone } = await two();
    const next = await request(app).post('/api/refresh').send({ refreshToken: phone.refresh });
    await request(app).post('/api/logout').set('Authorization', `Bearer ${phone.token}`).send({ refreshToken: phone.refresh });
    expect((await list({ ...phone, token: next.body.token })).status).toBe(401);
  });

  describe('with a list of leaked passwords', () => {
    const leaked = (password: string) => new Response(`${createHash('sha1').update(password).digest('hex').toUpperCase().slice(5)}:4`);
    const told = async (s: Signed) => (await list(s)).body.activity.filter((a: { kind: string }) => a.kind === 'password_leaked').length;
    beforeEach(() => { process.env.LEAKED_PASSWORD_RANGE_URL = 'https://list.example/range/'; mockAsk.mockReset(); });
    afterEach(() => { delete process.env.LEAKED_PASSWORD_RANGE_URL; });

    it('a new account and a changed password cannot take one', async () => {
      mockAsk.mockImplementation(async () => leaked('leaked-long-ago'));
      const refused = await request(app).post('/api/register').send({ birthDate: '1990-01-01', username: 'sizmis', password: 'leaked-long-ago' });
      expect([refused.status, refused.body.code]).toEqual([400, 'PASSWORD_LEAKED']);
      const { laptop } = await two();
      const change = await request(app).post('/api/change-password').set('Authorization', `Bearer ${laptop.token}`)
        .send({ currentPassword: 'long-enough-1', newPassword: 'leaked-long-ago' });
      expect([change.status, change.body.code]).toEqual([400, 'PASSWORD_LEAKED']);
      // Nothing was changed: the session goes on, the old password still opens the account.
      expect((await list(laptop)).status).toBe(200);
      await sign('/api/login', `kisi${person}`, PHONE);
    });

    it('who signs in with one gets in and is told once', async () => {
      mockAsk.mockImplementation(async () => new Response(''));
      const { laptop } = await two();
      mockAsk.mockImplementation(async () => leaked('long-enough-1'));
      for (let i = 0; i < 2; i += 1) {
        await sign('/api/login', `kisi${person}`, PHONE);
        await new Promise((r) => setTimeout(r, 30));
        expect(await told(laptop)).toBe(1);
      }
      expect(mockRoom.emit).toHaveBeenCalledWith('account:notice', { kind: 'password_leaked', client: null });
    });

    it('a wrong password is not looked up, and a list that is down holds nobody up', async () => {
      mockAsk.mockRejectedValue(new Error('down'));
      const { laptop } = await two();
      mockAsk.mockClear();
      await request(app).post('/api/login').send({ username: `kisi${person}`, password: 'not this one' });
      expect(mockAsk).not.toHaveBeenCalled();
      expect(await told(laptop)).toBe(0);
    });
  });

  it('many wrong passwords at one name are noted once for its owner', async () => {
    const { laptop } = await two();
    for (let i = 1; i < 20; i += 1) expect((await tryPasswordOf(`kisi${person}`)).last).toBe(false);
    await request(app).post('/api/login').send({ username: `kisi${person}`, password: 'not this one' });
    await new Promise((r) => setTimeout(r, 20));
    const kinds = (await list(laptop)).body.activity.map((a: { kind: string }) => a.kind);
    expect(kinds.filter((k: string) => k === 'many_failed_sign_ins')).toHaveLength(1);
    expect(mockRoom.emit).toHaveBeenLastCalledWith('account:notice', { kind: 'many_failed_sign_ins', client: null });
  });

  it('of somebody else can be neither ended nor seen', async () => {
    const [mine, other] = [await two(), await two()];
    expect((await end(mine.laptop, other.phone.sid)).status).toBe(404);
    expect((await list(other.phone)).status).toBe(200);
    expect(await Auth.sessionIsOpen(mine.laptop.id, other.phone.sid)).toBe(false);
  });

  it('end when a used refresh token comes back, with the access token too', async () => {
    const { laptop, phone } = await two();
    const next = await request(app).post('/api/refresh').send({ refreshToken: phone.refresh });
    expect((await request(app).post('/api/refresh').send({ refreshToken: phone.refresh })).status).toBe(401);
    expect((await list({ ...phone, token: next.body.token })).status).toBe(401);
    expect((await list(laptop)).body.activity[0]).toMatchObject({ kind: 'token_reuse', client: 'chrome/android' });
  });

  it('a live connection is not renewed with the token of another session', async () => {
    const { laptop, phone } = await two();
    const socket = { emit: jest.fn(), disconnect: jest.fn(), tokenExp: 1, sessionId: phone.sid } as never;
    const life = new SocketTokenLifetime(socket, phone.id);
    expect(await life.renew(laptop.token)).toEqual({ ok: false, error: 'invalid' });
    await end(laptop, phone.sid);
    expect(await life.renew(phone.token)).toEqual({ ok: false, error: 'revoked' });
    clearTimeout(life.release() ?? undefined);
  });

  it.each([
    [FIREFOX, 'firefox/linux'], [PHONE, 'chrome/android'],
    ['BridgeDesktop-GPUI/0.1.0 (native; windows; +prototype)', 'desktop/windows'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1', 'safari/ios'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15', 'safari/macos'],
    ['<script>alert(1)</script>', null], ['x'.repeat(2000), null], [undefined, null],
  ])('names %s', (agent, label) => expect(clientLabel(agent)).toBe(label));
});
