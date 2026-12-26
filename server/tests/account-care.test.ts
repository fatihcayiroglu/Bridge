// Directive 23: the last way into an account, what a passkey lives in, sealed second-factor secrets, the pages of the
// security history, and what the owner is told by mail.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.NODE_ENV = 'test';
process.env.RL_2FA_MAX = '1000';

import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());
jest.mock('../lib/mailer', () => ({
  sendVerificationEmail: jest.fn(async () => undefined), sendPasswordResetEmail: jest.fn(async () => undefined),
  sendSecurityNotice: jest.fn(async () => undefined), sendSuspiciousLoginAlert: jest.fn(async () => undefined),
}));

const request = require('supertest');
import db from '../db/loader';
import authRouter from '../routes/auth';
import twoFactorRouter, { __totpNowForTest as totpNow } from '../routes/twoFactor';
import webauthnRouter from '../routes/webauthn';
import { sendSecurityNotice } from '../lib/mailer';
import { openTotpSecret, sealTotpSecret, wantsSealing } from '../lib/totpSecret';
import { describePasskey, passkeyPlace } from '../lib/passkeyKinds';
import { stepUpHeader } from './helpers/stepUp';

const KEY = 'ab'.repeat(32);
const ID = 'care-1';
const app = express();
app.use(express.json());
app.use('/api', authRouter);
app.use('/api/2fa', twoFactorRouter);
app.use('/api/webauthn', webauthnRouter);
const token = () => `Bearer ${jwt.sign({ id: ID, v: 0 }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`;
const account = (more: Record<string, unknown> = {}) => db.users.insert({ _id: ID, username: 'care', displayName: 'Care', password: '', tokenVersion: 0, createdAt: 1, ...more });
const passkey = (id: string) => db.webauthnCredentials!.insert({ _id: id, userId: ID, credentialId: `c-${id}`, publicKey: '{}', counter: 0, name: id, createdAt: 1 });
const told = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  await db.users.remove({}, { multi: true });
  await db.webauthnCredentials!.remove({}, { multi: true });
  await db.accountActivity!.remove({}, { multi: true });
  jest.clearAllMocks();
  for (const name of ['AP_ENCRYPTION_KEY', 'OIDC_ENABLED', 'SAML_ENABLED', 'STEP_UP_DISABLED_SCOPES']) delete process.env[name];
});

describe('the last way into an account', () => {
  const remove = (id: string) => request(app).delete(`/api/webauthn/credentials/${id}`).set('Authorization', token()).set(stepUpHeader(ID, 'account-security'));

  it('is not taken away: no password, one passkey, company sign-in switched off', async () => {
    await account({ ssoProvider: 'oidc' }); await passkey('one');
    const res = await remove('one');
    expect([res.status, res.body.code]).toEqual([409, 'LAST_WAY_IN']);
    expect(await db.webauthnCredentials!.count({ userId: ID })).toBe(1);
    expect(await db.accountActivity!.count({ userId: ID })).toBe(0);
  });

  it.each([
    ['a password', { password: 'hash' }, {}],
    ['the company sign-in', { ssoProvider: 'oidc' }, { OIDC_ENABLED: 'true' }],
  ])('goes when %s still opens it', async (_what, more, env) => {
    Object.assign(process.env, env);
    await account(more); await passkey('one');
    expect((await remove('one')).status).toBe(200);
    expect(await db.webauthnCredentials!.count({ userId: ID })).toBe(0);
  });

  it('another passkey is enough, until it is the last', async () => {
    await account(); await passkey('one'); await passkey('two');
    expect((await remove('one')).status).toBe(200);
    expect((await remove('two')).status).toBe(409);
    expect((await remove('gone')).status).toBe(404);
  });
});

describe('what a passkey lives in', () => {
  const id = (text: string) => Buffer.from(text.replace(/-/g, ''), 'hex');
  const none = Buffer.alloc(16);
  it.each([
    [id('fbfc3007-154e-4ecc-8c0b-6e020557d7bd'), 'platform', ['internal', 'hybrid'], 'password_manager', 'Apple Passwords'],
    [id('f8a011f3-8c0a-4d15-8006-17111f9edc7d'), 'cross-platform', ['usb'], 'security_key', 'Security Key by Yubico'],
    [none, 'platform', ['internal'], 'device', null],
    [none, 'cross-platform', ['hybrid', 'internal'], 'phone', null],
    [none, 'cross-platform', ['usb', 'nfc'], 'security_key', null],
    [none, undefined, ['nfc'], 'security_key', null],
    [none, undefined, [], 'unknown', null],
  ])('is told apart (%#)', (aaguid, attachment, transports, kind, product) => {
    expect(describePasskey(passkeyPlace(aaguid, attachment, transports))).toEqual({ kind, product });
  });

  it('reads the words of earlier versions', () => {
    expect(describePasskey('Platform Authenticator').kind).toBe('device');
    expect(describePasskey('Security Key').kind).toBe('security_key');
    expect(describePasskey('constructor')).toEqual({ kind: 'unknown', product: null });
  });
});

describe('the secret of the authenticator app', () => {
  it('is sealed for one account and opens for no other', () => {
    process.env.AP_ENCRYPTION_KEY = KEY;
    const kept = sealTotpSecret('JBSWY3DPEHPK3PXP', 'a');
    expect(kept).not.toContain('JBSWY3DPEHPK3PXP');
    expect(openTotpSecret(kept, 'a')).toBe('JBSWY3DPEHPK3PXP');
    expect(openTotpSecret(kept, 'b')).toBeNull();
    expect(openTotpSecret(`${kept.slice(0, -2)}AA`, 'a')).toBeNull();
    process.env.AP_ENCRYPTION_KEY = 'cd'.repeat(32);
    expect(openTotpSecret(kept, 'a')).toBeNull();
    delete process.env.AP_ENCRYPTION_KEY;
    expect(openTotpSecret(kept, 'a')).toBeNull();
    expect(wantsSealing('JBSWY3DPEHPK3PXP')).toBe(false);
  });

  it('is never kept in the open by a server that has a key, and its codes work', async () => {
    process.env.AP_ENCRYPTION_KEY = KEY;
    await account();
    const set = await request(app).post('/api/2fa/setup').set('Authorization', token()).set(stepUpHeader(ID, 'account-security'));
    expect(set.status).toBe(200);
    const kept = (await db.users.findOne({ _id: ID }))!.twoFactorSecret as string;
    expect(kept).toMatch(/^v1:/);
    expect(kept).not.toContain(set.body.secret);
    const on = await request(app).post('/api/2fa/verify').set('Authorization', token()).set(stepUpHeader(ID, 'account-security')).send({ code: totpNow(set.body.secret)[1] });
    expect(on.status).toBe(200);
    expect(on.body.backupCodes).toHaveLength(8);
  });
});

describe('turning the second factor off', () => {
  const off = (body: object) => request(app).post('/api/2fa/disable').set('Authorization', token()).set(stepUpHeader(ID, 'account-security')).send(body);

  it('asks an account with a password for it, and tells the verified address', async () => {
    await account({ password: await bcrypt.hash('right-one', 4), twoFactorEnabled: 1, twoFactorSecret: 'JBSWY3DPEHPK3PXP', email: 'care@example.test', emailVerified: true });
    expect((await off({})).status).toBe(400);
    expect((await off({ password: 'wrong-one' })).status).toBe(400);
    expect(sendSecurityNotice).not.toHaveBeenCalled();
    expect((await off({ password: 'right-one' })).status).toBe(200);
    await told();
    expect(sendSecurityNotice).toHaveBeenCalledWith('two_factor_off', 'care@example.test', 'care', undefined);
  });

  it('is refused without a password on the account; a code of the app does it there', async () => {
    await account({ twoFactorEnabled: 1, twoFactorSecret: 'JBSWY3DPEHPK3PXP' });
    expect((await off({ password: 'anything' })).status).toBe(400);
    const code = totpNow('JBSWY3DPEHPK3PXP')[1];
    expect((await request(app).delete('/api/2fa').set('Authorization', token()).send({ code })).status).toBe(200);
  });
});

describe('new recovery codes for an account without a password', () => {
  const renew = () => request(app).post('/api/2fa/backup-codes/regenerate').set('Authorization', token());

  it('take the fresh second factor, and never no proof at all', async () => {
    await account({ twoFactorEnabled: 1, twoFactorSecret: 'JBSWY3DPEHPK3PXP' });
    expect((await renew().send({})).status).toBe(403);
    expect((await renew().set(stepUpHeader(ID, 'account-security', { method: 'sso' })).send({})).status).toBe(403);
    process.env.STEP_UP_DISABLED_SCOPES = 'account-security';
    expect((await renew().send({})).status).toBe(400);
    delete process.env.STEP_UP_DISABLED_SCOPES;
    const res = await renew().set(stepUpHeader(ID, 'account-security')).send({});
    expect(res.status).toBe(200);
    expect(res.body.backupCodes).toHaveLength(8);
  });
});

describe('the security history', () => {
  const page = (query = '') => request(app).get(`/api/me/activity${query}`).set('Authorization', token());

  it('comes in pages, newest first, only for its owner', async () => {
    await account();
    for (let i = 1; i <= 35; i += 1) await db.accountActivity!.insert({ _id: `a${i}`, userId: ID, kind: 'sign_in', client: null, createdAt: i });
    await db.accountActivity!.insert({ _id: 'other', userId: 'somebody', kind: 'sign_in', client: null, createdAt: 99 });
    const first = await page();
    expect(first.body.activity.map((a: { createdAt: number }) => a.createdAt)).toEqual(Array.from({ length: 30 }, (_, i) => 35 - i));
    expect(first.body.more).toBe(true);
    const second = await page('?before=6');
    expect(second.body.activity.map((a: { createdAt: number }) => a.createdAt)).toEqual([5, 4, 3, 2, 1]);
    expect(second.body.more).toBe(false);
    for (const wrong of ['?before=x', '?before=0', '?before=1.5']) expect((await page(wrong)).status).toBe(400);
    expect((await request(app).get('/api/me/activity')).status).toBe(401);
  });
});
