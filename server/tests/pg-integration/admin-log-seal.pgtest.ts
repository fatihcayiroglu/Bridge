// Real PostgreSQL: the administration log shows when somebody with access to the database changed it.
import express from 'express';
import request from 'supertest';
import { Auth } from '../../db/repositories';
import { makeRefreshToken, makeToken } from '../../middleware/auth';
import { errorHandler } from '../../middleware/errorHandler';
import adminRouter from '../../routes/admin';

const db = require('../../db/loader').default;
if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the administration log tests');

const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await db._pool.query(sql, params)).rows;
const write = (action: string, detail: string | null = null) => Auth.insertAdminLog({ adminId: 'pgt-al-root', action, target: 'x', detail });
const problems = async (head?: { seq: number; seal: string }) => (await Auth.verifyAdminLog(head)).problems.map((p) => [p.problem, p.seq]);

describe('real PostgreSQL: the sealed administration log', () => {
  const env = { ...process.env };
  beforeAll(() => db._initSchema());
  beforeEach(() => q('DELETE FROM admin_logs'));
  afterEach(() => {
    for (const name of ['AUDIT_LOG_KEY', 'AUDIT_LOG_PREVIOUS_KEYS']) {
      if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
    }
  });
  afterAll(async () => {
    await q('DELETE FROM admin_logs');
    await q(`DELETE FROM refresh_tokens WHERE "userId" LIKE 'pgt-al-%'`);
    await q(`DELETE FROM users WHERE _id LIKE 'pgt-al-%'`);
  });

  it('an untouched log is intact, also after many were written at once', async () => {
    await Promise.all(Array.from({ length: 40 }, (_, i) => write(`a${i}`, JSON.stringify({ message: 'çığ "\u0000" 🌱', i }))));
    await Auth.insertAdminLog({ adminId: 'pgt-al-root', action: 'odd', target: 'half \ud83c', detail: null });
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 41, beforeSeals: 0, head: { seq: 41 }, problems: [] });
  });

  it('reads past one page', async () => {
    await write('first');
    await q('DELETE FROM admin_logs');
    for (let i = 0; i < 1003; i += 1) await write('n');
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 1003 });
  });

  it.each([
    ['a changed field', `UPDATE admin_logs SET detail = 'other' WHERE seq = 2`, [['changed', 2]]],
    ['a changed administrator', `UPDATE admin_logs SET "adminId" = 'someone' WHERE seq = 2`, [['changed', 2]]],
    ['a changed time', `UPDATE admin_logs SET "createdAt" = "createdAt" - 1 WHERE seq = 2`, [['changed', 2]]],
    ['a removed row', `DELETE FROM admin_logs WHERE seq = 2`, [['missing', 2]]],
    ['a removed first row', `DELETE FROM admin_logs WHERE seq = 1`, [['missing', 1]]],
    ['a removed seal', `UPDATE admin_logs SET seal = NULL WHERE seq = 4`, [['changed', 4], ['head_missing', 4]]],
    ['a row taken out of the chain', `UPDATE admin_logs SET seq = NULL WHERE seq = 4 AND "createdAt" > 0`, null],
  ])('%s shows', async (_name, sql, expected) => {
    for (const a of ['one', 'two', 'three', 'four']) await write(a, 'd');
    const head = (await Auth.verifyAdminLog()).head!;
    await q(sql);
    const seen = await problems(head);
    if (expected) expect(seen).toEqual(expected); else expect(seen).toContainEqual(['head_missing', 4]);
    expect((await Auth.verifyAdminLog(head)).intact).toBe(false);
  });

  it('a removed row shows although the later ones are numbered anew', async () => {
    for (const a of ['one', 'two', 'three']) await write(a);
    await q('DELETE FROM admin_logs WHERE seq = 2');
    await q('UPDATE admin_logs SET seq = 2 WHERE seq = 3');
    expect(await problems()).toEqual([['changed', 2]]);
  });

  it('two rows that change places show', async () => {
    for (const a of ['one', 'two', 'three']) await write(a);
    await q('UPDATE admin_logs SET seq = 99 WHERE seq = 1');
    await q('UPDATE admin_logs SET seq = 1 WHERE seq = 2');
    await q('UPDATE admin_logs SET seq = 2 WHERE seq = 99');
    expect((await problems()).map(([p]) => p)).toEqual(['changed', 'changed', 'changed']);
  });

  it('a cut off end shows only against a head that was kept', async () => {
    for (const a of ['one', 'two', 'three']) await write(a);
    const head = (await Auth.verifyAdminLog()).head!;
    await q('DELETE FROM admin_logs WHERE seq = 3');
    expect((await Auth.verifyAdminLog()).intact).toBe(true);
    expect(await problems(head)).toEqual([['head_missing', 3]]);
    await write('in its place');
    expect(await problems(head)).toEqual([['head_missing', 3]]);
  });

  it('rows from before are counted and not vouched for; one slipped in later shows', async () => {
    const add = (id: string, at: number) => q(`INSERT INTO admin_logs (_id, "adminId", action, "createdAt") VALUES ($1, 'x', 'y', $2)`, [id, at]);
    await add('pgt-al-old', 5);
    await write('one');
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 1, beforeSeals: 1 });
    await add('pgt-al-new', Date.now() + 1000);
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: false, beforeSeals: 1, problems: [{ problem: 'unsealed', seq: null, id: 'pgt-al-new' }] });
  });

  it('a renewed key: old rows verify with the earlier one, and are not called changed without it', async () => {
    process.env.AUDIT_LOG_KEY = 'first-key-for-the-log';
    await write('one');
    process.env.AUDIT_LOG_KEY = 'second-key-for-the-log';
    await write('two');
    expect(await problems()).toEqual([['other_key', 1]]);
    process.env.AUDIT_LOG_PREVIOUS_KEYS = 'first-key-for-the-log';
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 2 });
  });

  it('over HTTP: only for administrators, with a kept head or without', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRouter);
    app.use(errorHandler);
    for (const id of ['pgt-al-root', 'pgt-al-user']) {
      await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt", "isAdmin") VALUES ($1, $1, $1, 'x', 1, $2) ON CONFLICT DO NOTHING`, [id, id === 'pgt-al-root']);
      await makeRefreshToken({ _id: id, username: id, tokenVersion: 0 }, { sid: `${id}-sid`, client: 'desktop/linux' });
    }
    const ask = (who: string, query = '') => request(app).get(`/api/admin/logs/verify${query}`)
      .set('Authorization', `Bearer ${makeToken({ _id: who, username: who, tokenVersion: 0 }, `${who}-sid`)}`);
    await write('one');
    expect((await ask('pgt-al-user')).status).toBe(403);
    const { status, body } = await ask('pgt-al-root');
    expect([status, body.intact, body.sealed]).toEqual([200, true, 1]);
    expect((await ask('pgt-al-root', `?seq=${body.head.seq}&seal=${body.head.seal}`)).body.intact).toBe(true);
    expect((await ask('pgt-al-root', `?seq=2&seal=${'0'.repeat(64)}`)).body.intact).toBe(false);
    for (const bad of ['?seq=1', `?seal=${'0'.repeat(64)}`, '?seq=1&seal=zz', `?seq=0&seal=${'0'.repeat(64)}`]) {
      expect((await ask('pgt-al-root', bad)).status).toBe(400);
    }
  });
});
