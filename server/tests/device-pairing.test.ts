// A new device signed in by another one: what is shown, what is asked for, and that nothing works twice or too late.
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.INSTANCE_URL = 'https://bridge.example/';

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
jest.mock('../socket', () => ({ getIo: () => ({ in: () => mockRoom }) }));

import pairing from '../routes/pairing';
import { router as auth } from '../routes/auth';
import { cache } from '../lib/redisAdapter';
import { networkOf, PAIRING_SECONDS, tidyCode } from '../lib/devicePairing';
import { verifyToken } from '../middleware/auth';

const app = express();
app.use(express.json(), cookieParser());
app.use('/api', auth);
app.use('/api/pair', pairing);

const TV = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
let person = 0;
interface Signed { token: string; id: string; grant: string; refresh: string }
async function somebody(): Promise<Signed> {
  const res = await request(app).post('/api/register').send({ username: `esles${++person}`, password: 'long-enough-1' });
  expect(res.status).toBe(200);
  const grants = JSON.stringify(res.body.stepUp);
  const grant = [...grants.matchAll(/"(ey[^"]+)"/g)].map((m) => m[1]!).find((one) => JSON.parse(Buffer.from(one.split('.')[1]!, 'base64url').toString()).scope === 'account-security')!;
  return { token: res.body.token, id: String(verifyToken(res.body.token)?.id), grant, refresh: String(res.headers['set-cookie']).match(/bridge_refresh=([^;]+)/)![1]! };
}
const begin = async (body: object = {}) => (await request(app).post('/api/pair/begin').set('User-Agent', TV).send(body)).body as { secret: string; code: string; link: string; rows: string[]; seconds: number };
const collect = (secret: string) => request(app).post('/api/pair/collect').set('User-Agent', TV).send({ secret });
const as = (who: Signed, what: string, body: object, proof = true) => {
  const call = request(app).post(`/api/${what}`).set('Authorization', `Bearer ${who.token}`);
  return (proof ? call.set('X-Bridge-Step-Up', who.grant) : call).send(body);
};
/** Look, as every client does, and then allow what was seen. */
const allow = async (who: Signed, code: string, proof = true) => {
  const { body } = await as(who, 'pair/look', { code });
  return as(who, 'pair/allow', { code, request: body.request }, proof);
};

it('signs the new device in with a session of its own, once, and tells the owner', async () => {
  const owner = await somebody();
  const asked = await begin();
  expect(asked.link).toBe(`https://bridge.example/#pair=${asked.code}`);
  expect(asked.rows.length).toBeGreaterThan(20);
  expect(asked.rows.every((row) => row.length === asked.rows.length && /^[01]+$/.test(row))).toBe(true);
  // What is shown to everybody does not hold what collects the session.
  expect(asked.link + asked.code).not.toContain(asked.secret);
  expect((await collect(asked.secret)).status).toBe(202);

  const looked = await as(owner, 'pair/look', { code: asked.code.toLowerCase().replace(/(.{4})/, '$1-') });
  expect([looked.status, looked.body.client, looked.body.otherNetwork]).toEqual([200, 'firefox/linux', false]);
  // What names the request opens nothing.
  expect((await collect(looked.body.request)).status).toBe(410);
  // Looking alone allows nothing.
  expect((await collect(asked.secret)).status).toBe(202);

  expect((await allow(owner, asked.code)).status).toBe(200);
  mockRoom.emit.mockClear();
  const got = await collect(asked.secret);
  expect(got.status).toBe(200);
  const mine = verifyToken(got.body.token), theirs = verifyToken(owner.token);
  expect(mine?.id).toBe(owner.id);
  expect(mine?.sid).not.toBe(theirs?.sid);
  expect(got.body.stepUp).toBeUndefined();
  expect(String(got.headers['set-cookie'])).toMatch(/bridge_refresh=/);
  expect(got.headers['cache-control']).toBe('no-store');
  expect(mockRoom.emit).toHaveBeenCalledWith('account:notice', { kind: 'device_paired', client: 'firefox/linux' });
  const { body } = await request(app).get('/api/me/sessions').set('Authorization', `Bearer ${owner.token}`);
  expect(body.sessions).toHaveLength(2);

  // Neither half works a second time.
  expect((await collect(asked.secret)).status).toBe(410);
  expect((await allow(owner, asked.code)).status).toBe(410);
});

it('needs a fresh proof, and an unproved try does not use the code up', async () => {
  const owner = await somebody();
  const asked = await begin();
  const refused = await allow(owner, asked.code, false);
  expect([refused.status, refused.body.error, refused.body.action]).toEqual([403, 'STEP_UP_REQUIRED', 'device.pair']);
  expect((await collect(asked.secret)).status).toBe(202);
  expect((await allow(owner, asked.code)).status).toBe(200);
});

it('can be refused, by which the code is spent', async () => {
  const owner = await somebody();
  const asked = await begin();
  expect((await as(owner, 'pair/refuse', { code: asked.code })).status).toBe(200);
  const got = await collect(asked.secret);
  expect([got.status, got.body.code]).toEqual([403, 'PAIRING_REFUSED']);
  expect((await allow(owner, asked.code)).status).toBe(410);
});

it('of two answers at the same time only one counts', async () => {
  const [one, two] = [await somebody(), await somebody()];
  const asked = await begin();
  const answers = await Promise.all([allow(one, asked.code), allow(two, asked.code)]);
  expect(answers.map((a) => a.status).sort()).toEqual([200, 410]);
  const winner = answers[0]!.status === 200 ? one : two;
  expect(verifyToken((await collect(asked.secret)).body.token)?.id).toBe(winner.id);
});

it('of two devices that ask with one secret only one is signed in', async () => {
  const owner = await somebody();
  const asked = await begin();
  await allow(owner, asked.code);
  const got = await Promise.all([collect(asked.secret), collect(asked.secret)]);
  expect(got.filter((g) => g.status === 200)).toHaveLength(1);
});

it.each([
  ['signs out everywhere', (who: Signed) => as(who, 'logout-all', {})],
  ['ends the session it was allowed from', async (who: Signed) => request(app).post('/api/logout').set('Authorization', `Bearer ${who.token}`).send({ refreshToken: who.refresh })],
])('is worth nothing any more when the owner %s before it is collected', async (_name, undo) => {
  const owner = await somebody();
  const asked = await begin();
  await allow(owner, asked.code);
  await undo(owner);
  expect((await collect(asked.secret)).status).toBe(410);
});

it('lets in only what was looked at', async () => {
  const owner = await somebody();
  const [asked, other] = [await begin(), await begin()];
  const seen = await as(owner, 'pair/look', { code: other.code });
  for (const named of [undefined, '', seen.body.request]) expect((await as(owner, 'pair/allow', { code: asked.code, request: named })).status).toBe(410);
  expect((await collect(asked.secret)).status).toBe(202);
  expect((await allow(owner, asked.code)).status).toBe(200);
});

it('says how long the code is still valid, and ends when it is not', async () => {
  const owner = await somebody();
  const asked = await begin();
  const at = Date.now();
  const clock = jest.spyOn(Date, 'now');
  clock.mockReturnValue(at + 50_000);
  const { body } = await collect(asked.secret);
  expect(body.seconds).toBeGreaterThan(65);
  expect(body.seconds).toBeLessThanOrEqual(70);
  clock.mockReturnValue(at + (PAIRING_SECONDS + 1) * 1000);
  expect((await collect(asked.secret)).status).toBe(410);
  expect((await as(owner, 'pair/look', { code: asked.code })).status).toBe(410);
  clock.mockRestore();
});

it('an answer in the last second still arrives', async () => {
  const owner = await somebody();
  const asked = await begin();
  const at = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(at + (PAIRING_SECONDS - 1) * 1000);
  expect((await allow(owner, asked.code)).status).toBe(200);
  clock.mockReturnValue(at + (PAIRING_SECONDS + 1) * 1000);
  const { state } = await (await import('../lib/devicePairing')).collectPairing(asked.secret);
  clock.mockRestore();
  expect(state).toBe('allowed');
});

it.each(['before', 'after'])('a code that is given up %s it was allowed lets nobody in, and a new one replaces it', async (when) => {
  const owner = await somebody();
  const asked = await begin();
  if (when === 'after') expect((await allow(owner, asked.code)).status).toBe(200);
  const next = await begin({ previous: asked.secret });
  expect((await as(owner, 'pair/look', { code: asked.code })).status).toBe(410);
  expect((await collect(asked.secret)).status).toBe(410);
  expect((await request(app).post('/api/pair/cancel').send({ secret: next.secret })).status).toBe(200);
  expect((await allow(owner, next.code)).status).toBe(410);
  expect((await collect(next.secret)).status).toBe(410);
  // Somebody else's code is not given up with a wrong secret.
  const third = await begin({ previous: 'x'.repeat(43) });
  await request(app).post('/api/pair/cancel').send({ secret: third.code });
  expect((await collect(third.secret)).status).toBe(202);
});

it('giving up while it is allowed never leaves a session to collect later', async () => {
  const owner = await somebody();
  for (let i = 0; i < 10; i += 1) {
    const asked = await begin();
    await Promise.all([allow(owner, asked.code), request(app).post('/api/pair/cancel').send({ secret: asked.secret })]);
    expect((await collect(asked.secret)).status).toBe(410);
  }
});

it('compares networks without an address: one of the older kind whole, one of the newer kind by its first half', () => {
  expect(networkOf('203.0.113.7')).not.toBe(networkOf('203.0.113.8'));
  expect(networkOf('2001:db8:1:2::1')).toBe(networkOf('2001:0DB8:1:2:aaaa:bbbb:cccc:dddd'));
  expect(networkOf('2001:db8:1:2::1')).not.toBe(networkOf('2001:db8:1:3::1'));
  expect(networkOf('2001:db8::1')).toBe(networkOf('2001:db8:0:0:9::'));
  expect(networkOf('::1')).toBe(networkOf('::2'));
  expect(networkOf('203.0.113.7')).not.toContain('203');
});

it('says the same for a wrong, a foreign and an expired code or secret', async () => {
  const owner = await somebody();
  for (const code of [undefined, 7, '', 'BCDFGHJK', 'AEIOUAEI', 'x'.repeat(500)]) expect((await as(owner, 'pair/look', { code })).status).toBe(410);
  for (const secret of ['', 'short', 'a'.repeat(43)]) expect((await collect(secret)).status).toBe(410);
  expect((await request(app).post('/api/pair/look').send({ code: 'BCDFGHJK' })).status).toBe(401);
  expect(tidyCode(' bcdf-ghjk ')).toBe('BCDFGHJK');
});

it('lets nobody in when the shared store does not answer', async () => {
  const down = jest.spyOn(cache, 'takeAuthoritative').mockRejectedValue(new Error('down'));
  const asked = await begin();
  expect((await collect(asked.secret)).status).toBe(503);
  down.mockRestore();
});
