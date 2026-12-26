// Signing in on a new device with a QR code (directive 28, D28-01-07, D28-01-10): approved explicitly on a
// device that is signed in, short-lived, used once, bound to the device that asked, and no token of the
// approving device ever handed over.
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.APP_URL = 'https://bridge.example';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());
jest.mock('../db/index', () => require('../db/loader'));
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
jest.mock('../lib/captcha', () => ({
  botFilterMiddleware: mockPass, loginLockMiddleware: mockPass(), progressiveCaptchaMiddleware: mockPass(),
  captchaMiddleware: mockPass(), registrationThrottleMiddleware: mockPass(),
  takeLoginTry: jest.fn().mockResolvedValue(0), recordFailedLogin: jest.fn(), recordSuccessfulLogin: jest.fn(), recordRegistration: jest.fn(),
  checkSuspiciousLogin: jest.fn(async () => undefined),
  claimRegistrationSlot: jest.fn().mockResolvedValue(true), _getIp: () => '127.0.0.1', GENERIC_LOGIN_ERROR: 'no',
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
const mockRoom = { fetchSockets: jest.fn(async () => []), emit: jest.fn(), disconnectSockets: jest.fn() };
const mockIn = jest.fn((_room: string) => mockRoom);
jest.mock('../lib/outboundBreaker', () => ({ guardedFetch: jest.fn() }));
jest.mock('../socket', () => ({ getIo: () => ({ in: mockIn }) }));

import { router as authRouter } from '../routes/auth';
import deviceLinkRouter from '../routes/deviceLink';
import { Auth } from '../db/repositories';
import { makeToken, verifyToken } from '../middleware/auth';
import { cache } from '../lib/redisAdapter';
import { CODE_ALPHABET, CODE_LENGTH, LINK_TTL_MS, CLAIM_TTL_MS, formatCode, newCode, parseCode } from '../lib/deviceLink';

const app = express();
app.use(express.json(), cookieParser());
app.use('/api/device-link', deviceLinkRouter);
app.use('/api', authRouter);

const LAPTOP = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const TABLET = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

let person = 0;
interface Signed { token: string; sid: string; id: string }
async function signedIn(agent = LAPTOP, name = `bag${++person}`): Promise<Signed & { name: string }> {
  const res = await request(app).post('/api/register').set('User-Agent', agent).send({ username: name, password: 'long-enough-1' });
  expect(res.status).toBe(200);
  const claims = verifyToken(res.body.token);
  return { token: res.body.token, sid: String(claims?.sid), id: String(claims?.id), name };
}
async function signIn(name: string, agent: string): Promise<Signed> {
  const res = await request(app).post('/api/login').set('User-Agent', agent).send({ username: name, password: 'long-enough-1' });
  expect(res.status).toBe(200);
  const claims = verifyToken(res.body.token);
  return { token: res.body.token, sid: String(claims?.sid), id: String(claims?.id) };
}

interface Started { code: string; pollToken: string; expiresAt: number; link: string; qrSvg: string | null; ttlSeconds: number }
async function start(agent = PHONE): Promise<Started> {
  const res = await request(app).post('/api/device-link/start').set('User-Agent', agent).send({});
  expect(res.status).toBe(201);
  return res.body as Started;
}
const claim = (s: Pick<Started, 'code' | 'pollToken'>, agent = PHONE) =>
  request(app).post('/api/device-link/claim').set('User-Agent', agent).send({ code: s.code, pollToken: s.pollToken });
const act = (what: 'open' | 'approve' | 'deny', who: Signed, code: string) =>
  request(app).post(`/api/device-link/${what}`).set('User-Agent', LAPTOP).set('Authorization', `Bearer ${who.token}`).send({ code });

afterEach(() => { jest.restoreAllMocks(); mockIn.mockClear(); mockRoom.emit.mockClear(); });

describe('codes', () => {
  it('are ten letters of an alphabet with nothing that reads as something else', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = newCode();
      expect(code).toHaveLength(CODE_LENGTH);
      for (const ch of code) expect(CODE_ALPHABET).toContain(ch);
    }
    expect(CODE_ALPHABET).not.toMatch(/[ILOU]/);
  });

  it('are read as they are typed, grouped, in small letters, with look-alikes, or from the link', () => {
    expect(formatCode('ABCDE12345')).toBe('ABCDE-12345');
    expect(parseCode('ABCDE-12345')).toBe('ABCDE12345');
    expect(parseCode(' abcde 12345 ')).toBe('ABCDE12345');
    expect(parseCode('ABCDE-O2345')).toBe('ABCDE02345');
    expect(parseCode('ABCDE-I2345')).toBe('ABCDE12345');
    expect(parseCode('ABCDE-l2345')).toBe('ABCDE12345');
    expect(parseCode('https://bridge.example/link-device#ABCDE-12345')).toBe('ABCDE12345');
    for (const wrong of ['', 'ABCDE', 'ABCDE-123456', 'ABCDE-1234U', 'ABCDE-1234*', 42, null, 'x'.repeat(600)]) {
      expect(parseCode(wrong)).toBeNull();
    }
  });
});

describe('signing in with a QR code', () => {
  it('a new device gets a code, a link to it and its picture; the poll token is not in either', async () => {
    const started = await start();
    expect(started.code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    expect(started.ttlSeconds).toBe(LINK_TTL_MS / 1000);
    expect(started.expiresAt - Date.now()).toBeGreaterThan(LINK_TTL_MS - 5_000);
    expect(started.link).toBe(`https://bridge.example/link-device#${started.code}`);
    expect(started.qrSvg).toMatch(/^<svg[\s\S]*<\/svg>\s*$/);
    expect(started.link + (started.qrSvg ?? '')).not.toContain(started.pollToken);
    expect(started.pollToken.length).toBeGreaterThanOrEqual(43);
  });

  it('is shown on the signed-in device, approved there, and gives the new device a session of its own once', async () => {
    const laptop = await signedIn();
    const started = await start();

    expect((await claim(started)).body).toEqual({ state: 'waiting', expiresAt: started.expiresAt });
    const opened = await act('open', laptop, started.code);
    expect(opened.status).toBe(200);
    expect(opened.body).toEqual({ code: started.code, client: 'safari/ios', createdAt: expect.any(Number), expiresAt: started.expiresAt, secondsLeft: expect.any(Number), claimSeconds: CLAIM_TTL_MS / 1000 });
    expect(opened.body.secondsLeft).toBeGreaterThan(100);
    expect(opened.body.secondsLeft).toBeLessThanOrEqual(LINK_TTL_MS / 1000);
    expect((await claim(started)).body.state).toBe('seen');

    expect((await act('approve', laptop, started.code)).body).toEqual({ ok: true, state: 'approved' });
    const signed = await claim(started);
    expect(signed.status).toBe(200);
    const claims = verifyToken(signed.body.token);
    expect(claims?.id).toBe(laptop.id);
    expect(claims?.sid).not.toBe(laptop.sid);
    expect(signed.body.token).not.toBe(laptop.token);
    expect(signed.body.user.username).toBe(laptop.name);
    expect(signed.body.user.password).toBeUndefined();
    expect(signed.body.stepUp).toBeUndefined();
    expect(String(signed.headers['set-cookie'])).toMatch(/bridge_refresh=/);

    // The new session is listed as what it is, the approving one is unchanged.
    const sessions = await Auth.listSessions(laptop.id);
    expect(sessions.map((s: { client: string | null }) => s.client).sort()).toEqual(['firefox/linux', 'safari/ios']);
    expect(await Auth.sessionIsOpen(laptop.id, laptop.sid)).toBe(true);

    // Every device hears it, and it stays in the history.
    expect(mockIn).toHaveBeenCalledWith(`user:${laptop.id}`);
    expect(mockRoom.emit).toHaveBeenCalledWith('account:notice', { kind: 'device_linked', client: 'safari/ios' });
    const activity = await Auth.listActivity(laptop.id, 10);
    expect(activity.map((a: { kind: string }) => a.kind)).toContain('device_linked');

    // Used once: the same code and token give nothing again, and the code cannot be approved again.
    const again = await claim(started);
    expect(again.status).toBe(404);
    expect(again.body.token).toBeUndefined();
    expect((await act('approve', laptop, started.code)).status).toBe(404);
  });

  it('gives one session when the new device asks twice at the same moment', async () => {
    const laptop = await signedIn();
    const started = await start();
    await act('open', laptop, started.code);
    await act('approve', laptop, started.code);
    const answers = await Promise.all([claim(started), claim(started), claim(started)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 404, 404]);
  });

  it('cannot be had with the code alone: the QR code does not sign anybody in', async () => {
    const laptop = await signedIn();
    const started = await start();
    await act('open', laptop, started.code);
    await act('approve', laptop, started.code);
    const stranger = await claim({ code: started.code, pollToken: 'x'.repeat(43) }, TABLET);
    expect(stranger.status).toBe(404);
    expect(stranger.body.token).toBeUndefined();
    expect((await claim(started)).status).toBe(200);
  });

  it('refused, tells the new device so and gives nothing', async () => {
    const laptop = await signedIn();
    const started = await start();
    await act('open', laptop, started.code);
    expect((await act('deny', laptop, started.code)).body).toEqual({ ok: true, state: 'denied' });
    const refused = await claim(started);
    expect(refused.status).toBe(410);
    expect(refused.body.code).toBe('LINK_DENIED');
    expect(refused.body.token).toBeUndefined();
    expect((await act('approve', laptop, started.code)).status).toBe(404);
  });

  it('must be opened, explicitly, before it can be approved', async () => {
    const laptop = await signedIn();
    const started = await start();
    const res = await act('approve', laptop, started.code);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LINK_NOT_OPENED');
    expect((await claim(started)).body.state).toBe('waiting');
  });

  it('read by a second device (somebody looking over a shoulder) is refused there, for that account too', async () => {
    const laptop = await signedIn();
    const other = await signedIn();
    const sameAccountElsewhere = await signIn(laptop.name, TABLET);
    const started = await start();
    expect((await act('open', laptop, started.code)).status).toBe(200);
    for (const intruder of [other, sameAccountElsewhere]) {
      const open = await act('open', intruder, started.code);
      expect(open.status).toBe(409);
      expect(open.body.code).toBe('LINK_TAKEN');
      expect((await act('approve', intruder, started.code)).body.code).toBe('LINK_TAKEN');
    }
    // The one that opened it may open it again, as after a reload.
    expect((await act('open', laptop, started.code)).status).toBe(200);
  });

  it('ends after two minutes when nobody approved it, and one minute after approval when nobody came', async () => {
    const laptop = await signedIn();
    const late = await start();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + LINK_TTL_MS + 1);
    expect((await act('open', laptop, late.code)).body.code).toBe('LINK_EXPIRED');
    expect((await claim(late)).body.code).toBe('LINK_EXPIRED');
    jest.restoreAllMocks();

    const slow = await start();
    await act('open', laptop, slow.code);
    await act('approve', laptop, slow.code);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + CLAIM_TTL_MS + 1);
    const res = await claim(slow);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('LINK_EXPIRED');
  });

  it('gives nothing when the account signed out everywhere, or the approving session ended, after approval', async () => {
    const laptop = await signedIn();
    const started = await start();
    await act('open', laptop, started.code);
    await act('approve', laptop, started.code);
    const out = await request(app).post('/api/logout-all').set('User-Agent', LAPTOP).set('Authorization', `Bearer ${laptop.token}`).send({});
    expect(out.status).toBe(200);
    const res = await claim(started);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('LINK_REVOKED');
    expect(res.body.token).toBeUndefined();

    const desk = await signedIn();
    const second = await start();
    await act('open', desk, second.code);
    await act('approve', desk, second.code);
    expect((await request(app).delete(`/api/me/sessions/${desk.sid}`).set('Authorization', `Bearer ${(await signIn(desk.name, TABLET)).token}`)).status).toBe(200);
    expect((await claim(second)).body.code).toBe('LINK_REVOKED');
  });

  it('can be given up by the device that asked, and by nobody else', async () => {
    const laptop = await signedIn();
    const started = await start();
    const notMine = await request(app).post('/api/device-link/cancel').send({ code: started.code, pollToken: 'y'.repeat(43) });
    expect(notMine.status).toBe(204);
    expect((await claim(started)).body.state).toBe('waiting');
    expect((await request(app).post('/api/device-link/cancel').send({ code: started.code, pollToken: started.pollToken })).status).toBe(204);
    expect((await act('open', laptop, started.code)).status).toBe(404);
  });

  it('refuses what is no code, and needs a signed-in session to open or decide', async () => {
    const laptop = await signedIn();
    expect((await act('open', laptop, 'nonsense')).body.code).toBe('LINK_CODE_INVALID');
    expect((await act('open', laptop, formatCode(newCode()))).status).toBe(404);
    const started = await start();
    expect((await request(app).post('/api/device-link/open').send({ code: started.code })).status).toBe(401);
    expect((await request(app).post('/api/device-link/approve').send({ code: started.code })).status).toBe(401);
    expect((await claim({ code: 'nonsense', pollToken: started.pollToken })).status).toBe(400);
  });

  it('says that it cannot be done, without detail, when the place where codes are kept fails', async () => {
    jest.spyOn(cache, 'setIfAbsentAuthoritative').mockRejectedValueOnce(new Error('redis down at 10.0.0.7'));
    const res = await request(app).post('/api/device-link/start').send({});
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'LINK_UNAVAILABLE', code: 'LINK_UNAVAILABLE' });
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.7');

    const laptop = await signedIn();
    const started = await start();
    const lockFails = new Error('lock timeout');
    jest.spyOn(cache, 'withKeyLock').mockRejectedValueOnce(lockFails).mockRejectedValueOnce(lockFails).mockRejectedValueOnce(lockFails).mockRejectedValueOnce(lockFails);
    for (const res2 of [await claim(started), await act('open', laptop, started.code), await act('approve', laptop, started.code),
      await request(app).post('/api/device-link/cancel').send({ code: started.code, pollToken: started.pollToken })]) {
      expect(res2.status).toBe(503);
      expect(res2.body.code).toBe('LINK_UNAVAILABLE');
    }
  });

  it('a session without an id of its own cannot approve: it is asked to sign in again', async () => {
    const laptop = await signedIn();
    const old = makeToken({ _id: laptop.id, username: laptop.name, tokenVersion: 0 } as Parameters<typeof makeToken>[0]);
    const started = await start();
    const res = await request(app).post('/api/device-link/open').set('Authorization', `Bearer ${old}`).send({ code: started.code });
    expect([401, 409]).toContain(res.status);
    if (res.status === 409) expect(res.body.code).toBe('SIGN_IN_AGAIN');
  });

  it('still gives a code when the QR picture cannot be drawn: the letters are enough', async () => {
    jest.resetModules();
    jest.doMock('qrcode', () => { throw new Error('not installed'); });
    const fresh = express();
    fresh.use(express.json());
    fresh.use('/api/device-link', require('../routes/deviceLink').default);
    const res = await request(fresh).post('/api/device-link/start').set('User-Agent', PHONE).send({});
    expect(res.status).toBe(201);
    expect(res.body.qrSvg).toBeNull();
    expect(res.body.code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    jest.dontMock('qrcode');
  });
});
