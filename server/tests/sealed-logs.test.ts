// The sealed logs (lib/logSeal.ts, lib/logHeads.ts) through AuthRepository, over a small table in memory: what a changed, missing or
// cut row looks like, and that nothing is let go from a log that is not intact. PostgreSQL itself: pg-integration/audit-log-seal.pgtest.ts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import db from '../db/loader';
import { FEWEST_DAYS, auditLogRetentionMs, runAuditLogRetentionTick, startAuditLogRetentionJob, stopAuditLogRetentionJob } from '../jobs/auditLogRetention';
import { headAsked, keptHeads } from '../lib/logHeads';
import { ADMIN_LOG, logKey } from '../lib/logSeal';
import { FakeSql } from './helpers/sqlTables';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Auth = require('../db/repositories/AuthRepository');

type Row = Record<string, any>;
const sql = new FakeSql();
const holder = db as unknown as { _pool?: unknown };
const before = holder._pool;
const env = { ...process.env };
const NAMES = ['AUDIT_LOG_KEY', 'JWT_SECRET', 'AUDIT_LOG_PREVIOUS_KEYS', 'AUDIT_LOG_HEADS_FILE', 'AUDIT_LOG_RETENTION_DAYS'];
const folder = mkdtempSync(join(tmpdir(), 'bridge-seal-'));
let audit: Row[], admin: Row[], cuts: Row[], communities: string[], files = 0;

const bySeq = (rows: Row[]) => rows.filter((r) => r.seq !== null).sort((a, b) => a.seq - b.seq);
const of = (serverId: unknown) => audit.filter((r) => r.serverId === serverId);
const unsealed = (rows: Row[], late: boolean) => {
  const first = bySeq(rows)[0]?.createdAt as number | undefined;
  return rows.filter((r) => r.seq === null && (first !== undefined && r.createdAt > first) === late);
};
const named = (text: string, params: unknown[]): Row => {
  const names = /\(([^)]*)\)/.exec(text)![1]!.split(',').map((n) => n.trim().replaceAll('"', ''));
  return Object.fromEntries(names.map((n, i) => [n, ['old', 'new', 'extra'].includes(n) && typeof params[i] === 'string' ? JSON.parse(params[i] as string) : params[i]]));
};

beforeEach(() => {
  audit = []; admin = []; cuts = []; communities = ['a', 'b'];
  process.env.AUDIT_LOG_KEY = 'first';
  sql.reset();
  sql.on(/^SELECT seq, seal, "cutSeal"/, ([s]) => cuts.filter((c) => c.serverId === s))
    .on(/^SELECT seq, seal FROM audit_logs .*IS NOT NULL/, ([s]) => bySeq(of(s)).slice(-1))
    .on(/^SELECT seq, seal FROM audit_logs .*COALESCE/, ([s, time]) => {
      const rows = bySeq(of(s));
      const end = rows.find((r) => r.createdAt >= Number(time))?.seq ?? rows.at(-1)?.seq ?? 0;
      return rows.filter((r) => r.seq < end).slice(-1);
    })
    .on(/^SELECT seq, seal FROM admin_logs/, () => bySeq(admin).slice(-1))
    .on(/^INSERT INTO audit_logs/, (p, text) => { const row = named(text, p); audit.push(row); return [{ _id: row._id }]; })
    .on(/^INSERT INTO admin_logs/, (p, text) => { admin.push(named(text, p)); return []; })
    .on(/^INSERT INTO audit_log_cuts/, (p, text) => { const row = named(text, p); cuts = [...cuts.filter((c) => c.serverId !== row.serverId), row]; return []; })
    .on(/FROM audit_logs WHERE .*seq > \$2/, ([s, after]) => bySeq(of(s)).filter((r) => r.seq > Number(after)).slice(0, 1000))
    .on(/FROM admin_logs WHERE .*seq > \$1/, ([after]) => bySeq(admin).filter((r) => r.seq > Number(after)).slice(0, 1000))
    .on(/^SELECT _id FROM audit_logs/, ([s]) => unsealed(of(s), true)).on(/^SELECT _id FROM admin_logs/, () => unsealed(admin, true))
    .on(/^SELECT COUNT.*FROM audit_logs/, ([s]) => [{ n: unsealed(of(s), false).length }]).on(/^SELECT COUNT.*FROM admin_logs/, () => [{ n: unsealed(admin, false).length }])
    .on(/^SELECT DISTINCT "serverId"/, ([time]) => [...new Set(audit.filter((r) => r.createdAt < Number(time)).map((r) => r.serverId))].map((serverId) => ({ serverId })))
    .on(/^SELECT n\."serverId"/, ([more]) => [...new Set([...audit.map((r) => r.serverId), ...cuts.map((r) => r.serverId), ...(more as string[])])].sort()
      .map((serverId) => ({ serverId, exists: serverId === '' || communities.includes(serverId) || of(serverId).length > 0 })))
    .on(/^WITH gone/, ([s, seq, time]) => {
      const goes = (r: Row) => r.serverId === s && (r.seq === null ? r.createdAt < Number(time) : r.seq <= Number(seq));
      const n = audit.filter(goes).length;
      audit = audit.filter((r) => !goes(r));
      return [{ n }];
    });
  holder._pool = { connect: sql.connect, query: sql.query };
});
afterEach(() => {
  holder._pool = before;
  stopAuditLogRetentionJob();
  for (const name of NAMES) if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
});
afterAll(() => rmSync(folder, { recursive: true }));

const write = (action: string, more: Row = {}) => Auth.insertAuditLog({ serverId: 'a', actorId: 'mod', actorName: 'Mod', action, createdAt: 100 + audit.length, ...more });
const some = async (n: number) => { for (let i = 0; i < n; i += 1) await write(`a${i}`); };
const problems = async (head?: object) => (await Auth.verifyAuditLog('a', head)).problems.map((p: Row) => [p.problem, p.seq]);
const headsFile = () => { files += 1; return process.env.AUDIT_LOG_HEADS_FILE = join(folder, `${files}`); };

describe('a chain', () => {
  it('is intact as it was written, with everything a record can hold', async () => {
    await write('values', { old: '{"b":1,"a":[1,null]}', new: 'no json', extra: { z: undefined, b: [{ d: 1, c: 2 }] }, targetName: 'nul \u0000 half \ud83c' });
    await write('bare', { extra: null, detail: undefined, createdAt: 'odd', actorId: undefined, actorName: null });
    expect(audit[0]).toMatchObject({ old: { b: 1, a: [1, null] }, new: 'no json', extra: { b: [{ d: 1, c: 2 }] }, targetName: 'nul \ufffd half \ufffd' });
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ intact: true, sealed: 2, head: { seq: 2 }, headsCompared: 0 });
    // The database gives names back in another order; that is no change.
    audit[0]!.old = { a: [1, null], b: 1 };
    expect(await problems()).toEqual([]);
    await expect(write('x', { password: 'x' })).rejects.toThrow('Unknown audit column: password');
  });

  it.each<[string, () => unknown, unknown[]]>([
    ['a changed row', () => { audit[1]!.detail = 'other'; }, [['changed', 2]]],
    ['a row that was taken out', () => audit.splice(1, 1), [['missing', 2]]],
    ['a row sealed with a key nobody has', () => { audit[1]!.sealKey = 'x'; }, [['other_key', 2]]],
    ['a row put in without a seal', () => audit.push({ ...audit[0], _id: 'new', seq: null, createdAt: 500 }), [['unsealed', null]]],
  ])('shows %s', async (_name, harm, found) => {
    await some(3);
    harm();
    expect(await problems()).toEqual(found);
  });

  it('counts rows from before there were seals, and says no more than twenty problems', async () => {
    await some(30);
    audit.push({ ...audit[0], _id: 'old', seq: null, createdAt: 1 });
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ intact: true, beforeSeals: 1 });
    for (const row of audit) row.detail = 'other';
    const report = await Auth.verifyAuditLog('a');
    expect([report.problems.length, report.problemCount]).toEqual([20, 30]);
  });

  it('reads long logs page by page', async () => {
    await some(1001);
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ intact: true, sealed: 1001 });
  });

  it('goes on under a new key while the old one is known', async () => {
    await some(1);
    process.env.AUDIT_LOG_KEY = 'second';
    await some(1);
    expect(await problems()).toEqual([['other_key', 1]]);
    process.env.AUDIT_LOG_PREVIOUS_KEYS = ' first , ';
    expect(await problems()).toEqual([]);
    delete process.env.AUDIT_LOG_KEY; delete process.env.JWT_SECRET;
    expect(() => logKey(ADMIN_LOG)).toThrow('required');
  });

  it('is not written at all when the database did not take it, and the connection is not used again when it is broken', async () => {
    sql.on(/^INSERT INTO audit_logs/, []);
    await expect(write('x')).rejects.toThrow('not written');
    expect(sql.ended()).toBe('ROLLBACK');
    sql.on(/^ROLLBACK/, () => { throw new Error('gone'); });
    await expect(write('x')).rejects.toThrow('not written');
    expect(sql.released.at(-1)?.message).toBe('gone');
  });

  it('stands in the transaction of the caller when there is one', async () => {
    await Auth.insertAuditLog({ serverId: 'a', action: 'x' }, { query: sql.query });
    expect(sql.said.some(({ sql: text }) => text === 'BEGIN')).toBe(false);
    expect(audit).toHaveLength(1);
  });
});

describe('heads outside the database', () => {
  it('show an end that was cut off, in both logs', async () => {
    headsFile();
    await some(3);
    for (const action of ['x', 'y']) await Auth.insertAdminLog({ adminId: 'boss', action });
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ intact: true, headsCompared: 3 });
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 2, headsCompared: 2 });
    const kept = { seq: audit[2]!.seq, seal: audit[2]!.seal };
    audit.pop(); admin.pop();
    expect(await problems()).toEqual([['head_missing', 3]]);
    expect((await Auth.verifyAdminLog()).problems).toEqual([{ problem: 'head_missing', seq: 2, id: null }]);
    delete process.env.AUDIT_LOG_HEADS_FILE;
    expect(await problems()).toEqual([]);
    expect(await problems(kept)).toEqual([['head_missing', 3]]);
    expect((await Auth.verifyAdminLog({ seq: 1, seal: '0'.repeat(64) })).problems).toEqual([{ problem: 'head_missing', seq: 1, id: null }]);
  });

  it('passes over lines that are none, and a file that is not there yet', async () => {
    const path = headsFile();
    expect((await keptHeads()).logs()).toEqual([]);
    await some(2);
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n{"log":"a"}\nnull\n{"log":"b","seq":1,"seal":"x"}\n{"log":"a","se`);
    const kept = await keptHeads();
    expect([kept.logs(), kept.of('a').length, kept.of('nobody')]).toEqual([['a', 'b'], 2, []]);
    expect((await keptHeads('a')).logs()).toEqual(['a']);
    await expect(keptHeads(undefined, folder)).rejects.toThrow();
  });

  it('a file that cannot be written does not undo what was done', async () => {
    process.env.AUDIT_LOG_HEADS_FILE = join(folder, 'no', 'such', 'folder');
    await write('x');
    expect(audit).toHaveLength(1);
  });

  it('takes a head from a request only when it is one', () => {
    const seal = 'a'.repeat(64);
    expect(headAsked({})).toBeNull();
    expect(headAsked({ seq: '7', seal })).toEqual({ seq: 7, seal });
    for (const wrong of [{ seq: '7' }, { seal }, { seq: '0', seal }, { seq: ['7'], seal }, { seq: '7', seal: 'x' }, { seq: '7', seal: [seal] }, { seq: '9999999999999999', seal }]) expect(typeof headAsked(wrong)).toBe('string');
  });
});

describe('letting old rows go', () => {
  it('leaves a sealed cut, and the rest still verifies', async () => {
    await some(5);
    audit.push({ ...audit[0], _id: 'old', seq: null, createdAt: 1 });
    expect(await Auth.letAuditLogsGo(103)).toEqual({ gone: 4, refused: [] });
    expect(audit.map((r) => r.action)).toEqual(['a3', 'a4', 'AUDIT_LOG_CUT']);
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ intact: true, letGo: 3, sealed: 3, head: { seq: 6 } });
    expect(await Auth.letAuditLogsGo(1)).toEqual({ gone: 0, refused: [] });
  });

  it('keeps the last row, and goes on from the cut when all others are gone', async () => {
    await some(3);
    await Auth.letAuditLogsGo(10_000);
    expect(audit.map((r) => r.seq)).toEqual([3, 4]);
    audit = [];
    await write('next');
    expect(audit[0]!.seq).toBe(3);
  });

  it('a cut that was changed counts for nothing', async () => {
    await some(4);
    await Auth.letAuditLogsGo(102);
    cuts[0]!.seq = 1;
    expect((await problems())[0]).toEqual(['cut_changed', 1]);
    cuts[0]!.cutKey = 'x';
    expect((await problems())[0]).toEqual(['other_key', 1]);
  });

  it('nothing goes from a log that is not intact; heads from before the cut are not missed', async () => {
    headsFile();
    await some(4);
    await write('b', { serverId: 'b', createdAt: 50 });
    audit[0]!.detail = 'other';
    expect(await Auth.letAuditLogsGo(103)).toEqual({ gone: 0, refused: ['a'] });
    expect(of('a')).toHaveLength(4);
    audit[0]!.detail = '';
    expect((await Auth.letAuditLogsGo(103)).gone).toBe(3);
    expect(await problems()).toEqual([]);
  });

  it('looks through every community, and says which are gone', async () => {
    headsFile();
    await some(2);
    await write('x', { serverId: 'b' }); await write('x', { serverId: 'c' });
    audit = audit.filter((r) => r.serverId !== 'c');
    of('b')[0]!.detail = 'other';
    expect(await Auth.verifyAuditLogs()).toMatchObject({ intact: false, logs: 2, sealed: 3, goneCommunities: 1, broken: [{ serverId: 'b', problemCount: 1 }] });
  });
});

describe('how long they are kept', () => {
  const DAY = 86_400_000;
  it('for good unless a number of days is said that leaves time for an appeal', () => {
    for (const none of [undefined, ' ']) expect(auditLogRetentionMs({ AUDIT_LOG_RETENTION_DAYS: none } as NodeJS.ProcessEnv)).toBeNull();
    expect(auditLogRetentionMs({ AUDIT_LOG_RETENTION_DAYS: '365' } as unknown as NodeJS.ProcessEnv)).toBe(365 * DAY);
    for (const wrong of ['soon', '1.5', String(FEWEST_DAYS - 1), '36501']) expect(() => auditLogRetentionMs({ AUDIT_LOG_RETENTION_DAYS: wrong } as unknown as NodeJS.ProcessEnv)).toThrow('AUDIT_LOG_RETENTION_DAYS');
  });

  it('a round lets go what is older, once at a time, and a failure is no end', async () => {
    delete process.env.AUDIT_LOG_RETENTION_DAYS;
    await some(3);
    expect(await runAuditLogRetentionTick()).toBe(0);
    process.env.AUDIT_LOG_RETENTION_DAYS = String(FEWEST_DAYS);
    const now = 102 + FEWEST_DAYS * DAY;
    expect(await Promise.all([runAuditLogRetentionTick(now), runAuditLogRetentionTick(now)])).toEqual([2, 0]);
    audit[0]!.detail = 'other';
    expect(await runAuditLogRetentionTick(now + DAY)).toBe(0);
    sql.on(/^SELECT DISTINCT/, () => { throw new Error('down'); });
    expect(await runAuditLogRetentionTick(now)).toBe(0);
  });

  it('starts only where it is asked for, and says a wrong number at once', async () => {
    delete process.env.AUDIT_LOG_RETENTION_DAYS;
    startAuditLogRetentionJob();
    expect(sql.said).toEqual([]);
    process.env.AUDIT_LOG_RETENTION_DAYS = 'soon';
    expect(startAuditLogRetentionJob).toThrow();
    process.env.AUDIT_LOG_RETENTION_DAYS = '365';
    startAuditLogRetentionJob(); startAuditLogRetentionJob();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sql.said.filter(({ sql: text }) => text.startsWith('SELECT DISTINCT'))).toHaveLength(1);
  });
});

describe('without a pool (only in tests) and passkeys', () => {
  it('the logs answer empty instead of claiming something', async () => {
    holder._pool = undefined;
    expect(await Auth.verifyAdminLog()).toMatchObject({ intact: true, sealed: 0, head: null });
    expect(await Auth.verifyAuditLog('a')).toMatchObject({ sealed: 0, head: null });
    expect(await Auth.verifyAuditLogs()).toMatchObject({ logs: 0 });
    expect(await Auth.letAuditLogsGo(1)).toEqual({ gone: 0, refused: [] });
  });

  it.each<[string, string[], string | undefined, boolean, string]>([
    ['one that is not there', ['k2'], 'pw', true, 'missing'],
    ['the last way in', ['k1'], undefined, false, 'last'],
    ['the last one beside a password', ['k1'], 'pw', false, 'removed'],
    ['the last one beside another way', ['k1'], undefined, true, 'removed'],
    ['one of two', ['k1', 'k2'], undefined, false, 'removed'],
  ])('removing a passkey: %s', async (_name, kept, password, otherwise, answer) => {
    sql.on(/^SELECT password, email, "emailVerified" FROM users .* FOR UPDATE$/, [{ password }]).on(/^SELECT _id, "deviceType" FROM webauthn_credentials/, kept.map((_id) => ({ _id }))).on(/^DELETE FROM webauthn_credentials/, []);
    expect(await Auth.removePasskey('k1', 'u', otherwise)).toBe(answer);
    expect(sql.changes()).toEqual(answer === 'removed' ? ['DELETE FROM webauthn_credentials'] : []);
  });
});
