// server/db/repositories/sealedAudit.ts
//
// The rows of audit_logs, sealed in one chain for every community (lib/logSeal.ts, migration 114). Everything here works
// on a client inside a transaction of the caller. serverId '' stands for the installation itself.

import { v4 as uuidv4 } from 'uuid';
import {
  ADMIN_LOG, AUDIT_LOG, FIRST_SEAL, LogCheck, cutSealOf, logKey, sealOf,
  type AdminLogRow, type AuditLogRow, type LogCut, type LogHead, type LogReport, type Sealed,
} from '../../lib/logSeal';

export interface Queries { query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }> }

const PAGE = 1000;
const ADMIN_LOG_LOCK = 0x6272_616c; // 'bral': one writer of the administration log at a time, over all nodes
const AUDIT_LOG_LOCK = 0x6272_6175; // 'brau', with the community

/** As the database will give it back. PostgreSQL has no NUL and no half characters; a name with one must not keep the record out. */
const text = (value: unknown): string | null => (value === null || value === undefined
  ? null : Buffer.from(String(value), 'utf8').toString('utf8').replaceAll('\u0000', '\ufffd'));

function clean(value: unknown): unknown {
  if (typeof value === 'string') return text(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), clean(v)]));
}
/** Some callers give JSON as text, some the value. */
function json(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  let said = value;
  if (typeof value === 'string') { try { said = JSON.parse(value); } catch { /* It is the text itself. */ } }
  return clean(JSON.parse(JSON.stringify(said) ?? 'null'));
}

const COLUMNS = ['_id', 'serverId', 'channelId', 'actorId', 'actorName', 'action', 'target', 'targetId', 'targetName', 'old', 'new', 'extra', 'detail', 'createdAt'] as const;

export function auditRow(data: Record<string, unknown>): AuditLogRow {
  const strange = Object.keys(data).filter((name) => !(COLUMNS as readonly string[]).includes(name));
  if (strange.length) throw new TypeError(`Unknown audit column: ${strange.join(', ')}`);
  return {
    _id: text(data._id) ?? uuidv4(), serverId: text(data.serverId) ?? '', channelId: text(data.channelId),
    actorId: text(data.actorId) ?? '', actorName: text(data.actorName) ?? '', action: text(data.action) ?? '',
    target: text(data.target), targetId: text(data.targetId), targetName: text(data.targetName),
    old: json(data.old), new: json(data.new), extra: json(data.extra) ?? {}, detail: text(data.detail) ?? '',
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
  };
}

const lock = (client: Queries, serverId: string) => client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [AUDIT_LOG_LOCK, serverId]);
const cutOf = async (client: Queries, serverId: string): Promise<LogCut | undefined> =>
  (await client.query<LogCut>('SELECT seq, seal, "cutSeal", "cutKey" FROM audit_log_cuts WHERE "serverId" = $1', [serverId])).rows[0];

/** One after the other on one client: the next row is sealed over this one. The community stays locked until the end of the transaction. */
export async function insertSealedAudit(client: Queries, data: Record<string, unknown>): Promise<Sealed<AuditLogRow>> {
  const row = auditRow(data);
  const { key, id } = logKey(AUDIT_LOG);
  await lock(client, row.serverId);
  const last = (await client.query<LogHead>(
    'SELECT seq, seal FROM audit_logs WHERE "serverId" = $1 AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1', [row.serverId])).rows[0]
    ?? await cutOf(client, row.serverId);
  const seq = Number(last?.seq ?? 0) + 1;
  const seal = sealOf(AUDIT_LOG, key, row, seq, last?.seal ?? FIRST_SEAL);
  const written = await client.query<{ _id: string }>(
    `INSERT INTO audit_logs (${COLUMNS.map((name) => `"${name}"`).join(', ')}, seq, seal, "sealKey")
     VALUES (${COLUMNS.map((name, i) => `$${i + 1}${name === 'old' || name === 'new' || name === 'extra' ? '::jsonb' : ''}`).join(', ')}, $15, $16, $17) RETURNING _id`,
    [...COLUMNS.map((name) => (name === 'old' || name === 'new' || name === 'extra'
      ? (row[name] === null ? null : JSON.stringify(row[name])) : row[name])), seq, seal, id]);
  if (written.rows.length !== 1 || written.rows[0]?._id !== row._id) throw new Error('The audit record was not written');
  return { ...row, seq, seal, sealKey: id };
}

/** The administration log, in the same way. */
export async function insertSealedAdmin(client: Queries, data: Record<string, unknown>): Promise<Sealed<AdminLogRow>> {
  const row: AdminLogRow = {
    _id: text(data._id) ?? uuidv4(), adminId: text(data.adminId) ?? '', action: text(data.action) ?? '',
    target: text(data.target), detail: text(data.detail), createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
  };
  const { key, id } = logKey(ADMIN_LOG);
  await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_LOG_LOCK]);
  const last = (await client.query<LogHead>('SELECT seq, seal FROM admin_logs WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1')).rows[0];
  const seq = (last?.seq ?? 0) + 1;
  const seal = sealOf(ADMIN_LOG, key, row, seq, last?.seal ?? FIRST_SEAL);
  await client.query(
    `INSERT INTO admin_logs (_id, "adminId", action, target, detail, "createdAt", seq, seal, "sealKey")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [row._id, row.adminId, row.action, row.target, row.detail, row.createdAt, seq, seal, id]);
  return { ...row, seq, seal, sealKey: id };
}

const SEAL = `seq, COALESCE(seal, '') AS seal, COALESCE("sealKey", '') AS "sealKey"`;

async function readThrough<Row extends { _id: string }>(client: Queries, check: LogCheck<Row>, columns: string, table: string, where: string, params: unknown[]): Promise<LogReport> {
  const n = params.length + 1;
  for (let after = 0; ;) {
    const { rows } = await client.query<Sealed<Row>>(
      `SELECT ${columns}, ${SEAL} FROM ${table} WHERE ${where} AND seq > $${n} ORDER BY seq LIMIT ${PAGE}`, [...params, after]);
    check.read(rows);
    if (rows.length < PAGE) break;
    after = rows[rows.length - 1]!.seq;
  }
  const first = `(SELECT "createdAt" FROM ${table} WHERE ${where} AND seq IS NOT NULL ORDER BY seq LIMIT 1)`;
  const unsealed = await client.query<{ _id: string }>(
    `SELECT _id FROM ${table} WHERE ${where} AND seq IS NULL AND "createdAt" > ${first} ORDER BY "createdAt" LIMIT ${PAGE}`, params);
  const older = await client.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where} AND seq IS NULL AND ("createdAt" > ${first}) IS NOT TRUE`, params);
  return check.end(older.rows[0]?.n ?? 0, unsealed.rows);
}

/** In a snapshot of the caller, so that rows written meanwhile do not look like problems. */
export const checkAdminLog = (client: Queries, heads: LogHead[]): Promise<LogReport> =>
  readThrough(client, new LogCheck(ADMIN_LOG, heads), '_id, "adminId", action, target, detail, "createdAt"', 'admin_logs', 'TRUE', []);

export async function checkAuditLog(client: Queries, serverId: string, heads: LogHead[]): Promise<LogReport> {
  const check = new LogCheck(AUDIT_LOG, heads);
  const cut = await cutOf(client, serverId);
  if (cut) check.cut(serverId, { ...cut, seq: Number(cut.seq) });
  return readThrough(client, check, COLUMNS.map((name) => (name === 'detail' ? 'COALESCE(detail, \'\') AS detail' : `"${name}"`)).join(', '),
    'audit_logs', '"serverId" = $1', [serverId]);
}

/** Every community with a log, or with something that says there was one. `exists`: whether the community does. */
export async function auditLogNames(client: Queries, alsoNamed: string[]): Promise<Array<{ serverId: string; exists: boolean }>> {
  return (await client.query<{ serverId: string; exists: boolean }>(
    `SELECT n."serverId", (n."serverId" = '' OR EXISTS (SELECT 1 FROM servers s WHERE s._id = n."serverId")
                           OR EXISTS (SELECT 1 FROM audit_logs a WHERE a."serverId" = n."serverId")) AS exists
       FROM (SELECT DISTINCT "serverId" FROM audit_logs UNION SELECT "serverId" FROM audit_log_cuts UNION SELECT unnest($1::text[])) n
      ORDER BY n."serverId"`, [alsoNamed])).rows;
}

/**
 * Lets rows from before `before` go, up to the first one that is younger; the newest always stays. Nothing goes from a log
 * that is not intact: what is wrong with it would go too. The answer: how many went, or null where nothing may.
 */
export async function letAuditGo(client: Queries, serverId: string, before: number, heads: LogHead[]): Promise<number | null> {
  await lock(client, serverId);
  const to = (await client.query<LogHead>(
    `SELECT seq, seal FROM audit_logs WHERE "serverId" = $1 AND seq < COALESCE(
        (SELECT MIN(seq) FROM audit_logs WHERE "serverId" = $1 AND "createdAt" >= $2),
        (SELECT MAX(seq) FROM audit_logs WHERE "serverId" = $1))
      ORDER BY seq DESC LIMIT 1`, [serverId, before])).rows[0];
  if (to) {
    if (!(await checkAuditLog(client, serverId, heads)).intact) return null;
    const { key, id } = logKey(AUDIT_LOG);
    await client.query(
      `INSERT INTO audit_log_cuts ("serverId", seq, seal, "cutSeal", "cutKey", "cutAt") VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ("serverId") DO UPDATE SET seq = EXCLUDED.seq, seal = EXCLUDED.seal, "cutSeal" = EXCLUDED."cutSeal",
         "cutKey" = EXCLUDED."cutKey", "cutAt" = EXCLUDED."cutAt"`,
      [serverId, to.seq, to.seal, cutSealOf(key, serverId, { seq: Number(to.seq), seal: to.seal }), id, Date.now()]);
  }
  const gone = (await client.query<{ n: number }>(
    `WITH gone AS (DELETE FROM audit_logs WHERE "serverId" = $1 AND (seq <= $2 OR (seq IS NULL AND "createdAt" < $3)) RETURNING 1)
     SELECT COUNT(*)::int AS n FROM gone`, [serverId, to?.seq ?? 0, before])).rows[0]?.n ?? 0;
  if (gone) await insertSealedAudit(client, { serverId, actorId: 'system', actorName: 'Bridge', action: 'AUDIT_LOG_CUT', extra: { rows: gone, before } });
  return gone;
}
