// Real PostgreSQL: the log of a community shows when somebody with access to the database changed it (migration 114).
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { Auth, Servers } from '../../db/repositories';
import { verifyLogs } from '../../db/verify-logs';
import { FEWEST_DAYS, auditLogRetentionMs, runAuditLogRetentionTick } from '../../jobs/auditLogRetention';
import { makeRefreshToken, makeToken } from '../../middleware/auth';
import { errorHandler } from '../../middleware/errorHandler';
import adminRouter from '../../routes/admin';
import moderationRouter from '../../routes/moderation';

const db = require('../../db/loader').default;
if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the audit log tests');

const A = 'pgt-au-a';
const B = 'pgt-au-b';
const DAY = 86_400_000;
const NAMES = ['AUDIT_LOG_KEY', 'AUDIT_LOG_PREVIOUS_KEYS', 'AUDIT_LOG_HEADS_FILE', 'AUDIT_LOG_RETENTION_DAYS'];
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await db._pool.query(sql, params)).rows;
const write = (action: string, more: Record<string, unknown> = {}) => Auth.insertAuditLog({
  serverId: A, actorId: 'mod', actorName: 'Çığ', action, targetId: 'them', targetName: 'Onlar', detail: 'd', ...more,
});
const problems = async (head?: { seq: number; seal: string }) => (await Auth.verifyAuditLog(A, head)).problems.map((p) => [p.problem, p.seq]);

describe('real PostgreSQL: the sealed logs of communities', () => {
  const env = { ...process.env };
  const folder = mkdtempSync(join(tmpdir(), 'bridge-heads-'));
  let files = 0;
  const heads = () => { files += 1; return process.env.AUDIT_LOG_HEADS_FILE = join(folder, `${files}.jsonl`); };
  const clear = async () => {
    await q('DELETE FROM audit_logs');
    await q('DELETE FROM audit_log_cuts');
    await q('DELETE FROM admin_logs');
  };
  beforeAll(async () => {
    await db._initSchema();
    for (const id of [A, B]) await q(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, 'pgt-au-owner', 1) ON CONFLICT DO NOTHING`, [id]);
  });
  beforeEach(clear);
  afterEach(() => { for (const name of NAMES) if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; });
  afterAll(async () => {
    await clear();
    for (const [table, column] of [['members', '"userId"'], ['refresh_tokens', '"userId"'], ['servers', '_id'], ['users', '_id']]) await q(`DELETE FROM ${table} WHERE ${column} LIKE 'pgt-au-%'`);
    rmSync(folder, { recursive: true });
  });

  it('an untouched log is intact: many at once, two communities, and everything a record can hold', async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => write(`a${i}`, { serverId: i % 2 ? A : B })));
    await write('values', { old: JSON.stringify({ b: 1, a: { d: [1.5, null, '🌱'], c: 1e21 } }), new: { allow: 3, deny: 0 }, extra: { z: 1, y: undefined, x: [{ b: 1, a: 2 }] } });
    await write('odd', { targetName: 'half \ud83c nul \u0000', extra: JSON.stringify({ name: 'nul \u0000' }) });
    await write('bare', { targetId: null, targetName: undefined, detail: undefined, extra: null });
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, sealed: 18, beforeSeals: 0, letGo: 0, head: { seq: 18 }, problems: [] });
    expect(await Auth.verifyAuditLogs()).toMatchObject({ intact: true, logs: 2, sealed: 33, broken: [] });
    expect((await q(`SELECT old, extra FROM audit_logs WHERE action = 'values'`))[0]).toEqual({ old: { a: { c: 1e21, d: [1.5, null, '🌱'] }, b: 1 }, extra: { x: [{ a: 2, b: 1 }], z: 1 } });
  });

  it.each([
    ['who did it', `UPDATE audit_logs SET "actorId" = 'other' WHERE seq = 2`, [['changed', 2]]],
    ['to whom', `UPDATE audit_logs SET "targetName" = 'other' WHERE seq = 2`, [['changed', 2]]],
    ['the values', `UPDATE audit_logs SET extra = '{"a":1}' WHERE seq = 2`, [['changed', 2]]],
    ['the time', `UPDATE audit_logs SET "createdAt" = "createdAt" + 1 WHERE seq = 2`, [['changed', 2]]],
    ['a row removed', 'DELETE FROM audit_logs WHERE seq = 2', [['missing', 2]]],
    ['a row removed and the rest numbered anew', 'DELETE FROM audit_logs WHERE seq = 2; UPDATE audit_logs SET seq = 2 WHERE seq = 3', [['changed', 2], ['head_missing', 3]]],
    ['the end cut off', 'DELETE FROM audit_logs WHERE seq > 1', [['head_missing', 3]]],
    ['a row given to another community', `UPDATE audit_logs SET "serverId" = '${B}' WHERE seq = 3`, [['head_missing', 3]]],
    ['a row slipped in', `INSERT INTO audit_logs (_id, "serverId", "actorId", action, "createdAt") VALUES ('x', '${A}', 'x', 'ban', ${Date.now() + DAY})`, [['unsealed', null]]],
    ['two rows that changed places', 'UPDATE audit_logs SET seq = 99 WHERE seq = 1; UPDATE audit_logs SET seq = 1 WHERE seq = 2; UPDATE audit_logs SET seq = 2 WHERE seq = 99', [['changed', 1], ['changed', 2], ['changed', 3]]],
  ])('shows: %s', async (_name, sql, expected) => {
    for (const a of ['one', 'two', 'three']) await write(a);
    const { head } = await Auth.verifyAuditLog(A);
    await q(sql);
    expect(await problems(head!)).toEqual(expected);
  });

  it('a row copied from another community does not fit', async () => {
    await write('one', { serverId: B });
    await q(`UPDATE audit_logs SET "serverId" = $1`, [A]);
    expect(await problems()).toEqual([['changed', 1]]);
  });

  it('with heads kept in a file an end cut off shows by itself, also when new rows hide it, and so does a log that is gone', async () => {
    const file = heads();
    for (const a of ['one', 'two', 'three']) await write(a);
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, headsCompared: 3 });
    expect(readFileSync(file, 'utf8')).not.toContain('mod');
    await q('DELETE FROM audit_logs WHERE seq > 1');
    expect(await problems()).toEqual([['head_missing', 2], ['head_missing', 3]]);
    for (const a of ['four', 'five', 'six']) await write(a);
    expect(await problems()).toEqual([['head_missing', 2], ['head_missing', 3]]);
    await q('DELETE FROM audit_logs');
    expect(await Auth.verifyAuditLogs()).toMatchObject({ intact: false, broken: [{ serverId: A }] });
    // Without the file nobody could tell, and the report says that nothing was compared.
    delete process.env.AUDIT_LOG_HEADS_FILE;
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, sealed: 0, headsCompared: 0 });
  });

  it('a half written line is passed over, and a file that cannot be written does not stop the record', async () => {
    const file = heads();
    await write('one');
    appendFileSync(file, '{"log":"pgt');
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, headsCompared: 1 });
    process.env.AUDIT_LOG_HEADS_FILE = join(folder, 'no', 'such', 'folder');
    await write('two');
    process.env.AUDIT_LOG_HEADS_FILE = file;
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, sealed: 2 });
  });

  it('a record in a transaction that is undone leaves no trace and no head', async () => {
    heads();
    await write('one');
    const client = await db._pool.connect();
    try {
      await client.query('BEGIN');
      await Auth.insertAuditLog({ serverId: A, actorId: 'x', action: 'undone' }, client);
      await client.query('ROLLBACK');
    } finally { client.release(); }
    await write('two');
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, sealed: 2, headsCompared: 2 });
  });

  it('old rows go, the rest still verifies, and nobody else can say that rows were let go', async () => {
    heads();
    const now = Date.now();
    await q(`INSERT INTO audit_logs (_id, "serverId", "actorId", action, "createdAt") VALUES ('pgt-au-old', $1, 'x', 'ban', 5)`, [A]);
    for (const [a, age] of [['one', 400], ['two', 300], ['three', 1]] as const) await write(a, { createdAt: now - age * DAY });
    await write('only', { serverId: B, createdAt: now - 400 * DAY });
    process.env.AUDIT_LOG_RETENTION_DAYS = '200';
    expect(await runAuditLogRetentionTick(now)).toBe(3);
    expect((await q('SELECT action FROM audit_logs WHERE "serverId" = $1 ORDER BY seq', [A])).map((row) => row.action)).toEqual(['three', 'AUDIT_LOG_CUT']);
    expect(await Auth.verifyAuditLog(A)).toMatchObject({ intact: true, sealed: 2, letGo: 2, headsCompared: 2 });
    expect(await runAuditLogRetentionTick(now)).toBe(0); // The only row of a community stays.
    await write('four');
    expect(await Auth.verifyAuditLogs()).toMatchObject({ intact: true, logs: 2 });

    const [cut] = await q('SELECT * FROM audit_log_cuts');
    const next = (await q('SELECT seq, seal FROM audit_logs WHERE action = $1', ['three']))[0]!;
    await q(`DELETE FROM audit_logs WHERE action = 'three'`);
    await q('UPDATE audit_log_cuts SET seq = $1, seal = $2', [next.seq, next.seal]);
    expect(await problems()).toContainEqual(['cut_changed', 3]);
    await q('UPDATE audit_log_cuts SET seq = $1, seal = $2', [cut!.seq, cut!.seal]);
    expect(await problems()).toContainEqual(['missing', 3]);
    await q('DELETE FROM audit_log_cuts');
    expect((await Auth.verifyAuditLog(A)).intact).toBe(false);
  });

  it('nothing goes from a log that is not intact', async () => {
    const now = Date.now();
    for (const [a, age] of [['one', 400], ['two', 300], ['three', 1]] as const) await write(a, { createdAt: now - age * DAY });
    await q(`UPDATE audit_logs SET "actorName" = 'someone' WHERE seq = 1`);
    process.env.AUDIT_LOG_RETENTION_DAYS = '200';
    expect(await Auth.letAuditLogsGo(now - 200 * DAY)).toEqual({ gone: 0, refused: [A] });
    expect(await problems()).toEqual([['changed', 1]]);
  });

  it('the time to keep: not set is for good, and too short is refused', () => {
    expect(auditLogRetentionMs({})).toBeNull();
    expect(auditLogRetentionMs({ AUDIT_LOG_RETENTION_DAYS: String(FEWEST_DAYS) })).toBe(FEWEST_DAYS * DAY);
    for (const bad of ['0', '30', '200.5', 'x', '-1']) expect(() => auditLogRetentionMs({ AUDIT_LOG_RETENTION_DAYS: bad })).toThrow(/whole number/);
  });

  it('a renewed key, and a restored copy: verified as a whole, with what is missing since', async () => {
    const file = heads();
    process.env.AUDIT_LOG_KEY = 'first-key-for-the-logs';
    await write('one');
    process.env.AUDIT_LOG_KEY = 'second-key-for-the-logs';
    await write('two');
    expect(await problems()).toEqual([['other_key', 1]]);
    process.env.AUDIT_LOG_PREVIOUS_KEYS = 'first-key-for-the-logs';
    expect(await verifyLogs()).toMatchObject({ intact: true });
    await q('CREATE TABLE pgt_au_copy AS SELECT * FROM audit_logs');
    await write('three');
    await q('DELETE FROM audit_logs');
    await q('INSERT INTO audit_logs SELECT * FROM pgt_au_copy');
    await q('DROP TABLE pgt_au_copy');
    expect(await verifyLogs()).toMatchObject({ intact: false, communities: { broken: [{ serverId: A, problems: [{ problem: 'head_missing', seq: 3 }] }] } });
    writeFileSync(file, '');
    expect(await verifyLogs()).toMatchObject({ intact: true });
  });

  it('what concerns the installation has a log of its own, and a community takes its log with it', async () => {
    heads();
    await Auth.insertAuditLog({ serverId: null, actorId: 'system', action: 'vault.secret.read', target: 'X' });
    expect(await Auth.verifyAuditLog('')).toMatchObject({ intact: true, sealed: 1 });
    await q(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ('pgt-au-gone', 'x', 'pgt-au-owner', 1)`);
    await write('one', { serverId: 'pgt-au-gone' });
    await Servers.deleteGraphAtomic('pgt-au-gone');
    expect(await Auth.verifyAuditLogs()).toMatchObject({ intact: true, logs: 1, goneCommunities: 1 });
  });

  it('over HTTP: for whoever may read the log, and all of them for the right to verify', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRouter);
    app.use('/api/servers/:serverId', moderationRouter);
    app.use(errorHandler);
    for (const id of ['pgt-au-owner', 'pgt-au-user', 'pgt-au-root']) {
      await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt", "isAdmin") VALUES ($1, $1, $1, 'x', 1, $2) ON CONFLICT DO NOTHING`, [id, id === 'pgt-au-root']);
      if (id !== 'pgt-au-root') await q(`INSERT INTO members ("userId", "serverId", "joinedAt") VALUES ($1, $2, 1) ON CONFLICT DO NOTHING`, [id, A]);
      await makeRefreshToken({ _id: id, username: id, tokenVersion: 0 }, { sid: `${id}-sid`, client: 'desktop/linux' });
    }
    const ask = (who: string, path: string) => request(app).get(`/api/${path}`).set('Authorization', `Bearer ${makeToken({ _id: who, username: who, tokenVersion: 0 }, `${who}-sid`)}`);
    const row = await write('one') as unknown as { seq: number; seal: string };
    const mine = `servers/${A}/audit-log/verify`;
    const { status, body } = await ask('pgt-au-owner', mine);
    expect([status, body.intact, body.sealed]).toEqual([200, true, 1]);
    expect((await ask('pgt-au-owner', `${mine}?seq=${row.seq}&seal=${row.seal}`)).body).toMatchObject({ intact: true, headsCompared: 1 });
    expect((await ask('pgt-au-owner', `${mine}?seq=1`)).status).toBe(400);
    for (const who of ['pgt-au-user', 'pgt-au-root']) expect((await ask(who, mine)).status).toBe(403);
    for (const who of ['pgt-au-user', 'pgt-au-owner']) expect((await ask(who, 'admin/logs/verify-communities')).status).toBe(403);
    expect((await ask('pgt-au-root', 'admin/logs/verify-communities')).body).toMatchObject({ intact: true, logs: 1, sealed: 1 });
  });
});
