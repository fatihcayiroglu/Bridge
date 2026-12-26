// Real PostgreSQL: a session keeps its id, name and beginning through renewals, and ends with its pushes.
import { Auth, Notifications, Users } from '../../db/repositories';
import { makeRefreshToken, revokeRefreshSession, rotateRefreshToken } from '../../middleware/auth';
import { clientLabel } from '../../lib/accountSessions';

const db = require('../../db/loader').default;

if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the session tests');

const ID = 'pgt-sessions-a';
const user = { _id: ID, username: ID, tokenVersion: 0 };
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
  (await db._pool.query(sql, params)).rows;

describe('real PostgreSQL: account sessions', () => {
  // A database from before migration 108 gets it at start.
  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await q('DELETE FROM users WHERE _id = $1', [ID]);
    await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [ID]);
  });
  afterAll(() => q('DELETE FROM users WHERE _id = $1', [ID]));

  it('stays the same session when its token is renewed', async () => {
    const token = await makeRefreshToken(user, { sid: 'pgt-sid-1', client: clientLabel('Firefox/1 Linux') });
    const [before] = await Auth.listSessions(ID);
    const renewed = await rotateRefreshToken(token);
    expect(renewed).toMatchObject({ sid: 'pgt-sid-1' });
    const after = await Auth.listSessions(ID);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: 'pgt-sid-1', client: 'firefox/linux', startedAt: before?.startedAt });
  });

  it('ends alone, together with the pushes it registered', async () => {
    await makeRefreshToken(user, { sid: 'pgt-sid-1', client: null });
    await makeRefreshToken(user, { sid: 'pgt-sid-2', client: null });
    for (const n of [1, 2]) {
      await Notifications.upsertNativeToken(ID, 'android', `pgt-push-${n}`, `pgt-sid-${n}`);
      await Notifications.insertPushSubscription({
        _id: `pgt-web-${n}`, userId: ID, endpoint: `https://push.invalid/${n}`, keys: {}, sessionId: `pgt-sid-${n}`, createdAt: 1,
      });
    }
    expect(await Auth.endSession(ID, 'pgt-sid-1')).toBe(true);
    expect(await Auth.endSession(ID, 'pgt-sid-1')).toBe(false);
    await Notifications.removePushTargetsOfSession(ID, 'pgt-sid-1');
    expect(await Auth.sessionIsOpen(ID, 'pgt-sid-1')).toBe(false);
    expect(await Auth.sessionIsOpen(ID, 'pgt-sid-2')).toBe(true);
    expect(await q('SELECT token FROM native_push_tokens WHERE "userId" = $1', [ID])).toEqual([{ token: 'pgt-push-2' }]);
    expect(await q('SELECT _id FROM push_subscriptions WHERE "userId" = $1', [ID])).toEqual([{ _id: 'pgt-web-2' }]);
  });

  it('stays ended when its token is renewed at the same moment', async () => {
    for (let i = 0; i < 25; i += 1) {
      const sid = `pgt-race-${i}`;
      const token = await makeRefreshToken(user, { sid, client: null });
      const ways = [() => Auth.endSession(ID, sid), () => Auth.revokeByFamily(sid), () => revokeRefreshSession(token)];
      const [renewed] = await Promise.all([rotateRefreshToken(token), ways[i % 3]!()]);
      expect(await Auth.sessionIsOpen(ID, sid)).toBe(false);
      if (renewed && !('error' in renewed)) expect(await rotateRefreshToken(renewed.newToken)).toEqual({ error: 'not_found' });
    }
  });

  it('two renewals with one token at once end the session, and say whose it was', async () => {
    const token = await makeRefreshToken(user, { sid: 'pgt-twice', client: 'firefox/linux' });
    const results = await Promise.all([rotateRefreshToken(token), rotateRefreshToken(token)]);
    expect(results.find((r) => r && 'error' in r)).toEqual({ error: 'reuse', userId: ID, client: 'firefox/linux' });
    expect(await Auth.sessionIsOpen(ID, 'pgt-twice')).toBe(false);
  });

  it('notes activity, newest first, and drops what is old', async () => {
    await Auth.insertActivity(ID, 'sign_in', 'firefox/linux');
    await q('UPDATE account_activity SET "createdAt" = 5 WHERE "userId" = $1', [ID]);
    await Auth.insertActivity(ID, 'password_changed', null);
    expect((await Auth.listActivity(ID, 30)).map((a: { kind: string }) => a.kind)).toEqual(['password_changed', 'sign_in']);
    await Auth.removeActivityBefore(10);
    expect(await Auth.listActivity(ID, 30)).toHaveLength(1);
  });

  it('gives the history on from where it was read to', async () => {
    for (const at of [1, 2, 3]) {
      await Auth.insertActivity(ID, 'sign_in', null);
      await q('UPDATE account_activity SET "createdAt" = $2 WHERE "userId" = $1 AND "createdAt" > 3', [ID, at]);
    }
    expect((await Auth.listActivity(ID, 30, 3)).map((a: { createdAt: unknown }) => Number(a.createdAt))).toEqual([2, 1]);
  });

  it('keeps the last passkey of an account without a password, also when both are removed at once', async () => {
    await q(`UPDATE users SET password = '' WHERE _id = $1`, [ID]);
    for (const n of [1, 2]) await Auth.insertCredential({ _id: `pgt-key-${n}`, userId: ID, credentialId: `pgt-cred-${n}`, publicKey: '{}', counter: 0 });
    const done = await Promise.all([1, 2].map((n) => Auth.removePasskey(`pgt-key-${n}`, ID, false)));
    expect(done.sort()).toEqual(['last', 'removed']);
    const [left] = await q('SELECT _id FROM webauthn_credentials WHERE "userId" = $1', [ID]);
    expect(await Auth.removePasskey('pgt-key-none', ID, true)).toBe('missing');
    expect(await Auth.removePasskey(String(left?._id), ID, true)).toBe('removed');
  });

  it('a password goes only while two ways in stay, also when a passkey is removed at the same moment', async () => {
    const version = async () => Number((await q('SELECT "tokenVersion" FROM users WHERE _id = $1', [ID]))[0]?.tokenVersion);
    await q(`UPDATE users SET password = 'x', email = NULL, "emailVerified" = FALSE WHERE _id = $1`, [ID]);
    expect(await Auth.removePassword(ID)).toBe('passkey');
    await Auth.insertCredential({ _id: 'pgt-way-1', userId: ID, credentialId: 'pgt-way-1', publicKey: '{}', counter: 0 });
    expect(await Auth.removePassword(ID)).toBe('second');
    // Another one in the same kind of place may be in the same device, and is lost with it.
    await Auth.insertCredential({ _id: 'pgt-way-3', userId: ID, credentialId: 'pgt-way-3', publicKey: '{}', counter: 0, deviceType: 'device' });
    await q(`UPDATE webauthn_credentials SET "deviceType" = 'device' WHERE _id = 'pgt-way-1'`, []);
    expect(await Auth.removePassword(ID)).toBe('second');
    expect(await Auth.removePasskey('pgt-way-3', ID, false)).toBe('removed');
    await Auth.insertCredential({ _id: 'pgt-way-2', userId: ID, credentialId: 'pgt-way-2', publicKey: '{}', counter: 0, deviceType: 'security_key' });
    const before = await version();
    const [password, passkey] = await Promise.all([Auth.removePassword(ID), Auth.removePasskey('pgt-way-1', ID, false)]);
    const [person] = await q('SELECT password FROM users WHERE _id = $1', [ID]);
    // Whichever came first: one of them goes and the other stays.
    expect([password, passkey, person?.password, await version() - before]).toEqual(password === 'removed' ? ['removed', 'last', '', 1] : ['second', 'removed', 'x', 0]);
    await q(`UPDATE users SET password = 'x', email = 'pgt-way@example.com', "emailVerified" = TRUE WHERE _id = $1`, [ID]);
    await q(`DELETE FROM webauthn_credentials WHERE _id = 'pgt-way-1'`, []);
    expect(await Auth.removePassword(ID)).toBe('removed');
    expect(await Auth.removePassword(ID)).toBe('none');
    expect(await Auth.removePasskey('pgt-way-2', ID, false)).toBe('last');
    // Two devices change the password at once: one of them is told that it was too late.
    await q(`UPDATE users SET password = 'x' WHERE _id = $1`, [ID]);
    const was = await version();
    const changed = await Promise.all(['a', 'b', 'c'].map((to) => Users.replacePassword(ID, 'x', to)));
    expect([changed.filter(Boolean).length, await version() - was]).toEqual([1, 1]);
    expect(await Users.replacePassword(ID, 'x', 'd')).toBe(false);
    await q('DELETE FROM webauthn_credentials WHERE "userId" = $1', [ID]);
    await q('UPDATE users SET email = NULL, "emailVerified" = FALSE WHERE _id = $1', [ID]);
  });
});
