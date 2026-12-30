// Several accounts in one browser: each has a session of its own, only one is in use, and nothing of one reaches another.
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
  checkSuspiciousLogin: jest.fn(async () => undefined),
  claimRegistrationSlot: jest.fn().mockResolvedValue(true), _getIp: () => '127.0.0.1', GENERIC_LOGIN_ERROR: 'no',
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
const mockOpen = { emit: jest.fn(), disconnect: jest.fn() };
const mockIn = jest.fn((_room: string) => ({ fetchSockets: async () => [mockOpen], emit: jest.fn(), disconnectSockets: jest.fn() }));
jest.mock('../socket', () => ({ getIo: () => ({ in: mockIn }) }));

import accounts from '../routes/accounts';
import { router as auth } from '../routes/auth';
import { Auth, Notifications } from '../db/repositories';
import { waitingCookie } from '../lib/authCookies';
import { MAX_ACCOUNTS } from '../lib/waitingAccounts';
import { refreshSessionOf, verifyToken } from '../middleware/auth';

const app = express();
app.use(express.json(), cookieParser());
app.use('/api', auth);
app.use('/api/refresh', accounts);

let person = 0;
/** A browser: keeps its cookies as one does, also their paths. */
const browser = () => {
  const agent = request.agent(app);
  const post = (path: string, body: object = {}) => agent.post(`/api/${path}`).send(body);
  return {
    post,
    async signUp() {
      const res = await post('register', { username: `hesap${++person}`, password: 'long-enough-1', birthDate: '1990-01-01' });
      expect(res.status).toBe(200);
      return { id: String(verifyToken(res.body.token)?.id), token: res.body.token as string, sid: String(verifyToken(res.body.token)?.sid), name: `hesap${person}` };
    },
    async here() { return ((await post('refresh/accounts')).body.accounts as Array<{ id: string; active: boolean }>).map((one) => [one.id, one.active]); },
    /** Straight from the jar, as somebody with the disk of the computer would. */
    cookie: (name: string) => agent.jar.getCookie(name, { path: '/api/refresh', domain: '127.0.0.1', secure: false, script: false } as never)?.value,
  };
};
type Browser = ReturnType<typeof browser>;
const two = async (b: Browser) => { const a = await b.signUp(); await b.post('refresh/park'); return [a, await b.signUp()] as const; };

it('a second account signs in while the first waits, and each comes back as itself', async () => {
  const b = browser();
  const [first, second] = await two(b);
  expect(await b.here()).toEqual([[second.id, true], [first.id, false]]);

  const got = await b.post('refresh/switch', { account: first.id });
  expect([got.status, got.body.user._id, verifyToken(got.body.token)?.id]).toEqual([200, first.id, first.id]);
  // The same sign-in goes on: it stands once in the list of sessions, and is ended there like every other.
  expect(verifyToken(got.body.token)?.sid).toBe(first.sid);
  expect(await b.here()).toEqual([[first.id, true], [second.id, false]]);
  expect(verifyToken((await b.post('refresh')).body.token)?.id).toBe(first.id);
  expect(verifyToken((await b.post('refresh/switch', { account: second.id })).body.token)?.id).toBe(second.id);
});

it('no answer holds what opens a waiting account, no proof comes along, and nothing may be kept', async () => {
  const b = browser();
  const [first] = await two(b);
  const kept = b.cookie(waitingCookie(first.id))!;
  expect(kept).toBeTruthy();
  const list = await b.post('refresh/accounts');
  expect(Object.keys(list.body.accounts[1]).sort()).toEqual(['active', 'avatar', 'avatarColor', 'displayName', 'id', 'username']);
  const got = await b.post('refresh/switch', { account: first.id });
  expect(Object.keys(got.body).sort()).toEqual(['token', 'user']);
  expect(got.headers['cache-control']).toBe('no-store');
  for (const text of [list.text, got.text]) expect(text).not.toContain(kept);
  const set = (got.headers['set-cookie'] as unknown as string[]).filter((one) => one.startsWith('bridge_'));
  for (const one of set) expect(one).toMatch(/HttpOnly; SameSite=Strict/);
  // Media of the one before are not readable any more: the cookie for them is of the new one.
  const media = decodeURIComponent(/bridge_media=([^;]+)/.exec(set.find((one) => one.startsWith('bridge_media'))!)![1]!);
  expect(JSON.parse(Buffer.from(media.split('.')[1]!, 'base64url').toString()).id).toBe(first.id);
});

it('a page that still shows one account gets no token of the other, and cannot sign the other out', async () => {
  const b = browser();
  const [first, second] = await two(b);
  const wrong = await b.post('refresh', { account: first.id });
  expect([wrong.status, wrong.body]).toEqual([409, { error: expect.any(String), code: 'OTHER_ACCOUNT' }]);
  // Nothing was used up by that.
  expect((await b.post('refresh', { account: second.id })).status).toBe(200);
  // Signing out of the first in its old page ends the first, which waits, and not the one in use.
  expect((await b.post('refresh/logout', { account: first.id })).status).toBe(200);
  expect(await b.here()).toEqual([[second.id, true]]);
  expect(await Auth.sessionIsOpen(first.id, first.sid)).toBe(false);
  expect(await Auth.sessionIsOpen(second.id, second.sid)).toBe(true);
});

it('ended elsewhere: the waiting account is not offered, cannot be used, and the one in use stays', async () => {
  const b = browser();
  const [first, second] = await two(b);
  await Auth.endSession(first.id, first.sid);
  const again = await b.post('refresh/switch', { account: first.id });
  expect([again.status, again.body.code]).toEqual([401, 'ACCOUNT_SIGN_IN_AGAIN']);
  expect(await b.here()).toEqual([[second.id, true]]);
  expect(b.cookie(waitingCookie(first.id))).toBeFalsy();
  expect((await b.post('refresh/switch', { account: first.id })).body.code).toBe('ACCOUNT_NOT_HERE');
});

it('a stolen waiting token that was used ends its session, as with every other', async () => {
  const b = browser();
  const [first, second] = await two(b);
  const stolen = b.cookie(waitingCookie(first.id))!;
  expect((await request(app).post('/api/refresh').send({ refreshToken: stolen })).status).toBe(200);
  expect((await b.post('refresh/switch', { account: first.id })).status).toBe(401);
  expect(await Auth.sessionIsOpen(first.id, first.sid)).toBe(false);
  expect((await b.post('refresh', { account: second.id })).status).toBe(200);
});

it('a cookie put in the place of another account opens nothing there', async () => {
  const b = browser();
  const [first, second] = await two(b);
  const kept = b.cookie(waitingCookie(first.id))!;
  const forged = `${waitingCookie(second.id)}=${kept}`;
  const got = await request(app).post('/api/refresh/switch').set('Cookie', forged).send({ account: second.id });
  expect(got.status).toBe(401);
  expect(got.body.token).toBeUndefined();
});

it('forgetting signs only that account out; leaving the one in use leaves the others', async () => {
  const b = browser();
  const [first, second] = await two(b);
  await b.post('refresh/logout', { account: second.id });
  expect(await b.here()).toEqual([[first.id, false]]);
  expect((await b.post('refresh/switch', { account: first.id })).status).toBe(200);
  await b.post('refresh/park');
  mockIn.mockClear(); mockOpen.disconnect.mockClear();
  expect((await b.post('refresh/forget', { account: first.id })).status).toBe(200);
  // Its open connections are cut as well.
  expect(mockIn.mock.calls).toEqual([[`session:${first.sid}`]]);
  expect(mockOpen.disconnect).toHaveBeenCalledWith(true);
  expect(await b.here()).toEqual([]);
  expect(await Auth.sessionIsOpen(first.id, first.sid)).toBe(false);
  expect((await b.post('refresh/forget', { account: first.id })).status).toBe(200);
});

it('signing in twice to one account keeps one session of it', async () => {
  const b = browser();
  const first = await b.signUp();
  await b.post('refresh/park');
  const old = b.cookie(waitingCookie(first.id))!;
  expect((await b.post('login', { username: first.name, password: 'long-enough-1' })).status).toBe(200);
  expect(await b.here()).toEqual([[first.id, true]]);
  expect(await refreshSessionOf(old)).toBeNull();
  // And when it waits again before anybody looked at the list.
  await b.post('refresh/park');
  const older = b.cookie(waitingCookie(first.id))!;
  await b.post('login', { username: first.name, password: 'long-enough-1' });
  await b.post('refresh/park');
  expect(await refreshSessionOf(older)).toBeNull();
  expect((await Auth.listSessions(first.id))).toHaveLength(1);
});

it('notifications of the account that waits end in this browser', async () => {
  const web = jest.spyOn(Notifications, 'removePushSubscriptionWhere').mockResolvedValue(undefined as never);
  const b = browser();
  const [first, second] = await two(b);
  web.mockClear();
  await b.post('refresh/switch', { account: first.id, push: { webEndpoint: 'https://push.example/1' } });
  expect(web.mock.calls).toEqual([[{ userId: second.id, endpoint: 'https://push.example/1' }]]);
  web.mockRestore();
});

it('holds a few accounts, and says when there is no room', async () => {
  const b = browser();
  for (let i = 1; i < MAX_ACCOUNTS; i += 1) { await b.signUp(); expect((await b.post('refresh/park')).status).toBe(200); }
  const last = await b.signUp();
  const full = await b.post('refresh/park');
  expect([full.status, full.body.code]).toEqual([409, 'TOO_MANY_ACCOUNTS']);
  expect((await b.here())[0]).toEqual([last.id, true]);
  expect(await b.here()).toHaveLength(MAX_ACCOUNTS);
});

it('asks for an account that can be one, and with nobody signed in says so', async () => {
  const b = browser();
  for (const account of [undefined, '', 7, 'x'.repeat(257), ['a']]) for (const path of ['switch', 'forget']) expect((await b.post(`refresh/${path}`, { account })).status).toBe(400);
  expect((await b.post('refresh/switch', { account: 'nobody' })).status).toBe(404);
  expect((await b.post('refresh/park')).status).toBe(200);
  expect(await b.here()).toEqual([]);
});
