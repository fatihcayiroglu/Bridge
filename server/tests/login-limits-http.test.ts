// Directive 27: what somebody meets who guesses at passwords and codes, through the real middlewares, counters and routes.
// Only the database is a double. Nothing here touches the limits of a running server: the counters are of this process.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.TRUSTED_PROXY_COUNT = '1';
process.env.RL_LOGIN_MAX = '1000';
process.env.RL_2FA_MAX = '1000';

import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());
jest.mock('../db/index', () => require('../db/loader'));
jest.mock('../lib/sessionRevocation', () => ({ tellLiveSessions: jest.fn(async () => undefined), disconnectLiveUserSessions: jest.fn(async () => 0) }));

import db from '../db/loader';
import * as bcrypt from '../lib/passwordHash';
import * as captcha from '../lib/captcha';
import { cache } from '../lib/redisAdapter';
import { issueTwoFactorLoginChallenge } from '../lib/twoFactorLoginChallenge';
import { router } from '../routes/auth';
import twoFactor, { __totpNowForTest as totpNow } from '../routes/twoFactor';

const SECRET = 'JBSWY3DPEHPK3PXP';
const app = express().use(express.json(), cookieParser()).use('/api/2fa', twoFactor).use('/api', router);
let hosts = 0;
/** An address nobody has used yet. */
const address = (): string => { hosts += 1; return `198.18.${hosts >> 8}.${hosts & 255}`; };
const from = (ip: string, agent = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/140.0') => ({
  login: (username: string, password: string) => request(app).post('/api/login')
    .set({ 'X-Forwarded-For': ip, 'User-Agent': agent, 'Accept-Language': 'tr', Accept: '*/*' }).send({ username, password }),
  code: (tempToken: string, code: string) => request(app).post('/api/2fa/check')
    .set({ 'X-Forwarded-For': ip, 'User-Agent': agent, 'Accept-Language': 'tr' }).send({ tempToken, code }),
});
let people = 0;
async function person(more: object = {}): Promise<{ id: string; username: string }> {
  people += 1;
  const [id, username] = [`p${people}`, `person${people}`];
  await db.users.insert({ _id: id, username, displayName: username, tokenVersion: 0, password: await bcrypt.hash('right-one-7', 4), ...more });
  return { id, username };
}
afterEach(() => jest.restoreAllMocks());

describe('one address', () => {
  it('is locked after five wrong passwords and is told the time that is really left', async () => {
    const { username } = await person();
    const here = from(address());
    for (let i = 0; i < 5; i += 1) expect((await here.login(username, 'wrong')).status).toBe(401);
    const now = Date.now();
    const first = await here.login(username, 'right-one-7');
    expect([first.status, first.body.locked]).toEqual([429, true]);
    expect(first.headers['retry-after']).toBe(String(first.body.retryAfter));
    expect(first.body.retryAfter).toBeGreaterThan(890);
    jest.spyOn(Date, 'now').mockImplementation(() => now + 600_000);
    const later = (await here.login(username, 'right-one-7')).body.retryAfter;
    expect(later).toBeGreaterThan(290);
    expect(later).toBeLessThanOrEqual(300);
    jest.spyOn(Date, 'now').mockImplementation(() => now + 901_000);
    expect((await here.login(username, 'right-one-7')).status).toBe(200);
  });

  it('gets no more tries by sending them at the same moment', async () => {
    const here = from(address());
    const names = await Promise.all(Array.from({ length: 30 }, () => person()));
    const compared = jest.spyOn(bcrypt, 'compare');
    const answers = await Promise.all(names.map(({ username }) => here.login(username, 'wrong')));
    expect(answers.filter((a) => a.status === 401)).toHaveLength(5);
    expect(answers.filter((a) => a.status === 429)).toHaveLength(25);
    expect(compared).toHaveBeenCalledTimes(5);
  });

  it('is locked although the guesser signs in to an account of their own in between', async () => {
    const [own, others] = [await person(), await person()];
    const here = from(address());
    const seen: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      seen.push((await here.login(others.username, 'wrong')).status);
      await here.login(own.username, 'right-one-7');
    }
    expect(seen).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('forgets the mistypings of whoever then signs in', async () => {
    const { username } = await person();
    const here = from(address());
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 4; i += 1) expect((await here.login(username, 'wrong')).status).toBe(401);
      expect((await here.login(username, 'right-one-7')).status).toBe(200);
    }
  });
});

describe('one name from many addresses', () => {
  it('is slowed, the owner still gets in where they were before, and no answer says whether the name exists', async () => {
    const { username } = await person();
    const home = from(address(), 'Mozilla/5.0 (Macintosh) Safari/605.1.15 owner-at-home');
    expect((await home.login(username, 'right-one-7')).status).toBe(200);
    for (const name of [username, 'nobody_has_this']) for (let i = 0; i < 20; i += 1) expect((await from(address()).login(name, 'wrong')).status).toBe(401);
    const [real, none] = [await from(address()).login(username, 'right-one-7'), await from(address()).login('nobody_has_this', 'x')];
    expect([real.status, real.body.code]).toEqual([429, 'LOGIN_SLOWED']);
    expect(real.body.retryAfter).toBeGreaterThan(0);
    expect(real.body.retryAfter).toBeLessThanOrEqual(900);
    expect(Object.keys(none.body)).toEqual(Object.keys(real.body));
    expect([none.status, none.body.error, none.body.code]).toEqual([real.status, real.body.error, real.body.code]);
    expect((await home.login(username, 'right-one-7')).status).toBe(200);
  });

  it('opens where the owner has just set a new password by mail', async () => {
    const { id, username } = await person();
    for (let i = 0; i < 20; i += 1) await from(address()).login(username, 'wrong');
    const [ip, agent] = [address(), 'Mozilla/5.0 a phone never seen'];
    expect((await from(ip, agent).login(username, 'right-one-7')).status).toBe(429);
    await captcha.vouchForDevice({ headers: { 'x-forwarded-for': ip, 'user-agent': agent, 'accept-language': 'tr' }, ip, socket: { remoteAddress: ip } } as never, id);
    const there = await from(ip, agent).login(username, 'right-one-7');
    expect(there.status).toBe(200);
  });
});

describe('codes of the second factor', () => {
  it('cannot be tried from address after address: ten per account, then a time to wait', async () => {
    const { id } = await person({ twoFactorEnabled: true, twoFactorSecret: SECRET, twoFactorBackup: '[]', twoFactorLastUsedStep: null });
    for (let i = 0; i < 10; i += 1) expect((await from(address()).code(await issueTwoFactorLoginChallenge(id, 0), '000000x')).status).toBe(401);
    const right = await from(address()).code(await issueTwoFactorLoginChallenge(id, 0), totpNow(SECRET)[1]);
    expect([right.status, right.body.code]).toEqual([429, 'LOGIN_SLOWED']);
    expect(right.headers['retry-after']).toBe(String(right.body.retryAfter));
  });
});

describe('when the shared counters cannot be read', () => {
  it('nobody is signed in, not even with the right password', async () => {
    const { username } = await person();
    jest.spyOn(cache, 'increment').mockRejectedValue(new Error('Redis counter authority unavailable'));
    const answer = await from(address()).login(username, 'right-one-7');
    expect(answer.status).toBeGreaterThanOrEqual(500);
    expect(answer.body.token).toBeUndefined();
  });
});
