// An account without a password: what may take it away, what stays, and how one is set again.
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
  vouchForDevice: jest.fn(async () => undefined),
  claimRegistrationSlot: jest.fn().mockResolvedValue(true), _getIp: () => '127.0.0.1', GENERIC_LOGIN_ERROR: 'no',
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: mockPass, limits: new Proxy({}, { get: () => mockPass }) }));
jest.mock('../lib/sessionRevocation', () => ({ tellLiveSessions: jest.fn(async () => undefined), disconnectLiveUserSessions: jest.fn(async () => 0), disconnectLiveSession: jest.fn(async () => 0) }));
const mockNotice = jest.fn(async (..._all: unknown[]) => true);
const mockReset = jest.fn(async (..._all: unknown[]) => true);
jest.mock('../lib/mailer', () => ({ sendSecurityNotice: (...all: unknown[]) => mockNotice(...all), sendPasswordResetEmail: (...all: unknown[]) => mockReset(...all) }));

import jwt from 'jsonwebtoken';
import { router as auth } from '../routes/auth';
import webauthn from '../routes/webauthn';
import email from '../routes/email';
import { waysIn } from '../lib/passkeyKinds';
import { Auth, Users } from '../db/repositories';
import { disconnectLiveUserSessions } from '../lib/sessionRevocation';
import { STEP_UP_HEADER, mintStepUpGrant } from '../lib/stepUp';
import { verifyToken } from '../middleware/auth';

const app = express();
app.use(express.json(), cookieParser());
app.use('/api', auth);
app.use('/api/webauthn', webauthn);
app.use('/api/email', email);

let person = 0;
async function signUp() {
  const agent = request.agent(app);
  const name = `anahtar${++person}`;
  const res = await agent.post('/api/register').send({ birthDate: '1990-01-01', username: name, password: 'long-enough-1' });
  const id = String(verifyToken(res.body.token)?.id);
  let token = res.body.token as string;
  return {
    id, name, agent,
    use(next: string) { token = next; },
    token: () => token,
    async ask(path: string, body: object = {}, proven = true) {
      const post = agent.post(`/api/password/${path}`).set('Authorization', `Bearer ${token}`);
      const tokenVersion = Number((await Users.findById(id))?.tokenVersion ?? 0);
      if (proven) post.set(STEP_UP_HEADER, mintStepUpGrant({ _id: id, tokenVersion }, 'passkey', 'account-security').token);
      return post.send(body);
    },
    key: (n: number, deviceType = 'device') => Auth.insertCredential({ _id: `${name}-${n}`, userId: id, credentialId: `${name}-${n}`, publicKey: '{}', counter: 0, deviceType }),
  };
}
const signIn = (username: string, password: string) => request(app).post('/api/login').send({ username, password });

it('only with a fresh proof, and only while two ways in stay', async () => {
  const me = await signUp();
  expect((await me.ask('remove', {}, false)).body.error).toBe('STEP_UP_REQUIRED');
  expect((await me.ask('remove')).body.code).toBe('PASSKEY_NEEDED');
  await me.key(1);
  expect((await me.ask('remove')).body.code).toBe('SECOND_WAY_NEEDED');
  // An address nobody proved to have opens nothing.
  await Users.update(me.id, { email: 'a@example.com', emailVerified: false });
  expect((await me.ask('remove')).body.code).toBe('SECOND_WAY_NEEDED');
  // Two in the same device are lost together, and one made before passkeys had to know their account opens nothing by itself.
  await me.key(2);
  expect((await me.ask('remove')).body.code).toBe('SECOND_WAY_NEEDED');
  await me.key(3, 'Security Key');
  expect((await me.ask('remove')).body.code).toBe('SECOND_WAY_NEEDED');
  expect((await signIn(me.name, 'long-enough-1')).status).toBe(200);
});

it.each<[string, string[], number, number]>([
  ['nothing', [], 0, 0], ['one of a place nobody knows', ['unknown'], 1, 1], ['two of those', ['unknown', 'unknown'], 2, 1],
  ['two in one kind of device', ['Windows Hello', 'Chrome (Mac)'], 2, 1], ['two phones', ['phone', 'phone'], 2, 1],
  ['the same password manager twice', ['1Password', '1Password'], 2, 1], ['two password managers', ['1Password', 'iCloud Keychain'], 2, 2],
  ['two security keys', ['security_key', 'YubiKey 5'], 2, 2], ['a device and a key', ['device', 'security_key'], 2, 2],
  ['a known place and an unknown one', ['device', 'unknown'], 2, 1], ['only old ones', ['Platform Authenticator', 'Security Key'], 0, 0],
])('what passkeys are worth: %s', (_what, kept, usable, places) => expect(waysIn(kept)).toEqual({ usable, places }));

it('without a password no passkey goes that the account could not be mended without', async () => {
  const drop = (id: string, token: string, userId: string, proven = true) => {
    const ask = request(app).delete(`/api/webauthn/credentials/${id}`).set('Authorization', `Bearer ${token}`);
    return Users.findById(userId).then((user) => (proven ? ask.set(STEP_UP_HEADER, mintStepUpGrant({ _id: userId, tokenVersion: user?.tokenVersion }, 'passkey', 'account-security').token) : ask));
  };
  const me = await signUp();
  await me.key(1); await me.key(2, 'security_key'); await me.key(3);
  const token = (await me.ask('remove')).body.token as string;
  expect((await drop(`${me.name}-3`, token, me.id, false)).status).toBe(403);
  // One of two in the same device: nothing gets worse.
  expect((await drop(`${me.name}-3`, token, me.id)).status).toBe(200);
  for (const n of [1, 2]) expect((await drop(`${me.name}-${n}`, token, me.id)).body.code).toBe('LAST_WAY_IN');
  await Users.update(me.id, { email: 'c@example.com', emailVerified: true });
  expect((await drop(`${me.name}-1`, token, me.id)).status).toBe(200);
  expect((await drop(`${me.name}-2`, token, me.id)).body.code).toBe('LAST_WAY_IN');
});

it('a passkey that goes takes the other sessions with it, and nothing from before a change is good for anything after it', async () => {
  const me = await signUp();
  await me.key(1); await me.key(2, 'security_key');
  const other = await signIn(me.name, 'long-enough-1');
  const cookieOf = (res: { headers: Record<string, unknown> }) => (res.headers['set-cookie'] as string[]).find((one) => one.startsWith('bridge_refresh='))!.split(';')[0]!;
  const alive = (token: string) => request(app).get('/api/me').set('Authorization', `Bearer ${token}`).then((res) => res.status);
  const here = me.token();
  const grant = mintStepUpGrant({ _id: me.id, tokenVersion: 0 }, 'passkey', 'account-security').token;
  const gone = await request(app).delete(`/api/webauthn/credentials/${me.name}-2`).set('Authorization', `Bearer ${here}`).set(STEP_UP_HEADER, grant);
  expect([gone.status, await alive(here), await alive(other.body.token)]).toEqual([200, 200, 401]);
  expect((await request(app).post('/api/refresh').set('Cookie', cookieOf(other as never)).send({})).status).toBe(401);

  await me.key(3, 'security_key');
  const mine = await signIn(me.name, 'long-enough-1');
  const removed = await request(app).post('/api/password/remove').set('Authorization', `Bearer ${mine.body.token}`).set(STEP_UP_HEADER, grant).send({});
  expect(removed.status).toBe(200);
  // The token, the cookie and the proof of this very session are worth nothing now; the new ones are.
  expect([await alive(mine.body.token), await alive(here), await alive(removed.body.token)]).toEqual([401, 401, 200]);
  expect((await request(app).post('/api/refresh').set('Cookie', cookieOf(mine as never)).send({})).status).toBe(401);
  const old = await request(app).post('/api/password/set').set('Authorization', `Bearer ${removed.body.token}`).set(STEP_UP_HEADER, grant).send({ newPassword: 'kestane vapur 7' });
  expect([old.status, old.body.error]).toEqual([403, 'STEP_UP_REQUIRED']);
  expect((await request(app).post('/api/refresh').set('Cookie', cookieOf(removed as never)).send({})).status).toBe(200);
});

it('a session that has run out, another account and nobody at all change nothing', async () => {
  const [me, foe] = [await signUp(), await signUp()];
  await me.key(1); await me.key(2, 'security_key');
  const late = jwt.sign({ id: me.id, username: me.name, v: 0 }, process.env.JWT_SECRET as string, { expiresIn: -10 });
  const proof = mintStepUpGrant({ _id: me.id, tokenVersion: 0 }, 'passkey', 'account-security').token;
  const calls = (token: string | null) => (['remove', 'set'] as const).map((path) => {
    const ask = request(app).post(`/api/password/${path}`).set(STEP_UP_HEADER, proof);
    return (token ? ask.set('Authorization', `Bearer ${token}`) : ask).send({ newPassword: 'kestane vapur 7' });
  });
  for (const [token, status] of [[null, 401], [late, 401], [foe.token(), 403]] as const) for (const res of await Promise.all(calls(token))) expect(res.status).toBe(status);
  const theirs = await request(app).delete(`/api/webauthn/credentials/${me.name}-1`).set('Authorization', `Bearer ${foe.token()}`)
    .set(STEP_UP_HEADER, mintStepUpGrant({ _id: foe.id, tokenVersion: 0 }, 'passkey', 'account-security').token);
  expect(theirs.status).toBe(404);
  expect((await signIn(me.name, 'long-enough-1')).status).toBe(200);
  expect(await Auth.findCredentialsByUser(me.id)).toHaveLength(2);
});

it('of several changes at once one counts, and the others are told', async () => {
  const me = await signUp();
  const token = me.token();
  const all = await Promise.all(['liman martı 41', 'çınar gemi 52', 'fener dalga 63'].map((newPassword) => request(app).post('/api/change-password')
    .set('Authorization', `Bearer ${token}`).send({ currentPassword: 'long-enough-1', newPassword })));
  // Those that came later find another password (409), or no session of theirs any more (401) or a wrong present one (400).
  const won = all.map((res) => res.status === 200);
  expect(won.filter(Boolean)).toHaveLength(1);
  const words = ['liman martı 41', 'çınar gemi 52', 'fener dalga 63'];
  for (const [i, word] of words.entries()) expect((await signIn(me.name, word)).status === 200).toBe(won[i]);
});

it('who lost every passkey gets back in by the verified address, and the sessions from before are over', async () => {
  const me = await signUp();
  await me.key(1);
  await Users.update(me.id, { email: 'd@example.com', emailVerified: true });
  const token = (await me.ask('remove')).body.token as string;
  expect(await Users.replacePassword(me.id, 'something else', 'x')).toBe(false);
  mockReset.mockClear();
  await request(app).post('/api/email/forgot').send({ email: 'd@example.com' });
  await new Promise((r) => setTimeout(r, 50));
  const link = String(mockReset.mock.calls[0]?.find((one) => typeof one === 'string' && one.length > 30 && !one.includes('@')));
  const done = await request(app).post('/api/email/reset-password').send({ token: link, newPassword: 'kestane vapur 7' });
  expect(done.status).toBe(200);
  expect((await request(app).get('/api/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
  expect((await signIn(me.name, 'kestane vapur 7')).status).toBe(200);
  expect((await request(app).post('/api/email/reset-password').send({ token: link, newPassword: 'kestane vapur 8' })).status).toBe(400);
});

it('without it no password opens the account, other sessions end, this one goes on, and the owner is told', async () => {
  const me = await signUp();
  await me.key(1);
  await Users.update(me.id, { email: 'b@example.com', emailVerified: true });
  const other = await signIn(me.name, 'long-enough-1');
  mockNotice.mockClear();
  const done = await me.ask('remove');
  expect(done.status).toBe(200);
  for (const word of ['long-enough-1', '', ' ']) expect((await signIn(me.name, word)).status).not.toBe(200);
  const get = (token: string) => request(app).post('/api/password/set').set('Authorization', `Bearer ${token}`).send({ newPassword: 'x' });
  expect((await get(other.body.token)).status).toBe(401);
  expect((await get(done.body.token)).status).toBe(403);
  expect(disconnectLiveUserSessions).toHaveBeenCalledWith(me.id, 'password_removed', expect.any(String));
  expect((await Auth.listActivity(me.id, 10)).map((one: { kind: string }) => one.kind)).toContain('password_removed');
  await new Promise((r) => setTimeout(r, 20));
  expect(mockNotice.mock.calls.map((call) => call[0])).toContain('password_removed');
  me.use(done.body.token);
  expect((await me.ask('remove')).body.code).toBe('NO_PASSWORD');
});

it('a password can be set again, by the same rules as every other; not for a company account, not over one that is there', async () => {
  const me = await signUp();
  await me.key(1); await me.key(2, 'security_key');
  expect((await me.ask('set', { newPassword: 'kestane vapur 7' })).body.code).toBe('HAS_PASSWORD');
  me.use((await me.ask('remove')).body.token);
  expect((await me.ask('set')).status).toBe(400);
  expect((await me.ask('set', { newPassword: 'short' })).status).toBe(400);
  await Users.update(me.id, { ssoProvider: 'firma' });
  expect((await me.ask('set', { newPassword: 'kestane vapur 7' })).body.code).toBe('COMPANY_ACCOUNT');
  await Users.update(me.id, { ssoProvider: null });
  const done = await me.ask('set', { newPassword: 'kestane vapur 7' });
  expect([done.status, Object.keys(done.body).sort()]).toEqual([200, ['message', 'token']]);
  expect((await signIn(me.name, 'kestane vapur 7')).status).toBe(200);
});
