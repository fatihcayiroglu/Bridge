// Real PostgreSQL: a session keeps its id, name and beginning through renewals, and ends with its pushes.
import { Auth, Notifications } from '../../db/repositories';
import { makeRefreshToken, rotateRefreshToken } from '../../middleware/auth';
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

  it('notes activity, newest first, and drops what is old', async () => {
    await Auth.insertActivity(ID, 'sign_in', 'firefox/linux');
    await q('UPDATE account_activity SET "createdAt" = 5 WHERE "userId" = $1', [ID]);
    await Auth.insertActivity(ID, 'password_changed', null);
    expect((await Auth.listActivity(ID, 30)).map((a: { kind: string }) => a.kind)).toEqual(['password_changed', 'sign_in']);
    await Auth.removeActivityBefore(10);
    expect(await Auth.listActivity(ID, 30)).toHaveLength(1);
  });
});
