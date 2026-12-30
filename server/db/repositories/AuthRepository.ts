// server/db/repositories/AuthRepository.ts
// Kimlik doğrulama nesneleri (refresh token, WebAuthn, audit log) sorgularını toplar.

import { waysIn } from '../../lib/passkeyKinds';
import { v4 as uuidv4 } from 'uuid';
import db from '../loader';
import { postgresPoolOrTestFallback } from './postgresInvariant';
import { parseTokenVersion } from '../../lib/tokenVersion';
import { parsePersistedEpochMillis } from '../../lib/persistedEpoch';
import { parsePersistedNonNegativeInteger } from '../../lib/persistedInteger';
import logger from '../../lib/logger';
import type { LogHead, LogReport } from '../../lib/logSeal';
import { ADMIN_LOG_NAME, keepHead, keptHeads } from '../../lib/logHeads';
import { auditLogNames, checkAdminLog, checkAuditLog, insertSealedAdmin, insertSealedAudit, letAuditGo } from './sealedAudit';

type Client = import('pg').PoolClient;
const SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

interface PasswordHolder { password?: string; email?: string | null; emailVerified?: unknown; tokenVersion?: unknown }
type Ways = ReturnType<typeof waysIn>;
const isVerified = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 't';
/** Whether the owner still gets in when one of the things that open the account is lost. */
const survivesALoss = (person: PasswordHolder | null, ways: Ways): boolean => ways.places >= 2 || (ways.usable > 0 && !!person?.email && isVerified(person.emailVerified));

class AuthRepository {
  private refreshStore() {
    const store = db.refreshTokens;
    if (!store) throw new Error('Refresh-token store is unavailable');
    return store;
  }
  private adminLogStore() {
    const store = db.adminLogs;
    if (!store) throw new Error('Admin-log store is unavailable');
    return store;
  }
  private auditLogStore() {
    const store = db.auditLogs;
    if (!store) throw new Error('Audit-log store is unavailable');
    return store;
  }

  private credentialCounterTail: Promise<void> = Promise.resolve();

  // ── Refresh Tokens ─────────────────────────────────────────

  async findRefreshToken(token: string) {
    return this.refreshStore().findOne({ token });
  }

  async insertRefreshToken(userId: string, token: string, expiresAt: number, tokenVersion: number) {
    if (typeof userId !== 'string' || userId.length < 1 || userId.length > 256 ||
        typeof token !== 'string' || token.length < 1 || token.length > 512 ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
        !Number.isSafeInteger(tokenVersion) || tokenVersion < 0) {
      throw new TypeError('Invalid refresh-token row');
    }
    return this.refreshStore().insert({ userId, token, expiresAt, tokenVersion, createdAt: Date.now() });
  }

  async revokeRefreshToken(token: string) {
    return this.refreshStore().remove({ token });
  }

  async revokeAllForUser(userId: string) {
    return this.refreshStore().remove({ userId });
  }

  /**
   * Token ailesi saldırısı tespitinde tüm aile token'larını iptal eder.
   * Bir token iki kez kullanıldığında (reuse), aynı family değerine sahip
   * tüm token'lar silinir — meşru oturum da kapatılmış olur.
   * Bu, token çalınması durumunda saldırganı sistemden atar.
   */
  async revokeByFamily(family: string) {
    if (!family) return;
    await this.removeWholeSession({ family });
  }

  /**
   * A renewal that runs at the same time holds the row of the old token while it writes the new one. The first removal
   * waits for it, but cannot see what it wrote; the next one can. Afterwards there is no token left to renew with.
   */
  private async removeWholeSession(query: { family: string; userId?: string }): Promise<void> {
    while (Number((await this.refreshStore().remove(query))?.deleted ?? 0) > 0);
  }

  async findByFamily(family: string) {
    if (!family) return [];
    const result = await this.refreshStore().find({ family });
    if (!Array.isArray(result)) throw new Error('Refresh-token store returned an invalid result');
    return result;
  }

  // ── Sessions: a refresh-token family is one sign-in ────────

  /** Whether the session still has a refresh token that can be used. */
  async sessionIsOpen(userId: string, sid: string): Promise<boolean> {
    const row = await this.refreshStore().findOne({ family: sid, userId, used: false });
    return Boolean(row) && (parsePersistedEpochMillis(row?.expiresAt) ?? 0) > Date.now();
  }

  /** Open sessions, the most recently used first. */
  async listSessions(userId: string) {
    const rows = await this.refreshStore().find({ userId, used: false });
    if (!Array.isArray(rows)) throw new Error('Refresh-token store returned an invalid result');
    const now = Date.now();
    return rows.flatMap((row) => {
      const usedAt = parsePersistedEpochMillis(row.createdAt);
      if (!row.family || (parsePersistedEpochMillis(row.expiresAt) ?? 0) <= now) return [];
      return [{
        id: row.family,
        client: row.client ?? null,
        startedAt: parsePersistedEpochMillis(row.startedAt),
        // A client renews its token about every quarter of an hour while it runs.
        usedAt,
      }];
    }).sort((a, b) => Number(b.usedAt ?? 0) - Number(a.usedAt ?? 0));
  }

  async endSession(userId: string, sid: string): Promise<boolean> {
    if (!sid) return false;
    const open = await this.sessionIsOpen(userId, sid);
    await this.removeWholeSession({ family: sid, userId });
    return open;
  }

  private activityStore() {
    const store = db.accountActivity;
    if (!store) throw new Error('Account-activity store is unavailable');
    return store;
  }

  async insertActivity(userId: string, kind: string, client: string | null) {
    return this.activityStore().insert({ _id: uuidv4(), userId, kind, client, createdAt: Date.now() });
  }

  /** The newest first; `before` goes on from the last one that was shown. */
  async listActivity(userId: string, limit: number, before?: number) {
    return this.activityStore().find(before ? { userId, createdAt: { $lt: before } } : { userId }).sort({ createdAt: -1 }).limit(limit);
  }

  async lastActivityAt(userId: string, kind: string): Promise<number> {
    const [last] = await this.activityStore().find({ userId, kind }).sort({ createdAt: -1 }).limit(1);
    return Number(last?.createdAt ?? 0);
  }

  async removeActivityBefore(time: number) {
    return this.activityStore().remove({ createdAt: { $lt: time } });
  }

  async updateRefreshTokenWhere(filter: Record<string, unknown>, modifier: Record<string, unknown>) {
    return this.refreshStore().update(filter, modifier);
  }

  async removeRefreshTokensWhere(filter: Record<string, unknown>) {
    return this.refreshStore().remove(filter);
  }

  /**
   * PostgreSQL refresh rotation must be one transaction guarded by a row lock.
   * Returning null means the caller is running on the in-memory test adapter
   * and should use its serialized fallback instead.
   */
  async rotateRefreshTokenAtomic(input: {
    oldTokenHash: string;
    newTokenHash: string;
    newFamily: string;
    now: number;
    expiresAt: number;
  }): Promise<
    | { status: 'ok'; user: Record<string, unknown>; family: string }
    | { status: 'reuse'; userId: string; client: string | null }
    | { status: 'expired' | 'not_found' | 'user_not_found' | 'revoked' }
    | null
  > {
    if (!input.oldTokenHash || !input.newTokenHash || !input.newFamily ||
        !Number.isSafeInteger(input.now) || input.now < 0 ||
        !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.now) {
      throw new TypeError('Invalid refresh-token rotation input');
    }
    if (process.env.NODE_ENV === 'test') return null;

    const pool = postgresPoolOrTestFallback(
      (db as unknown as { _pool?: import('pg').Pool })._pool,
      'atomic refresh-token rotation',
    );
    if (!pool?.connect) throw new Error('PostgreSQL pool cannot connect for atomic refresh-token rotation');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query<{
        token: string; userId: string; expiresAt: number | string; used: boolean | number; family: string | null; tokenVersion: number | string;
        client: string | null; startedAt: number | string | null;
      }>(
        `SELECT token, "userId", "expiresAt", used, family, "tokenVersion", client, "startedAt"
           FROM refresh_tokens
          WHERE token = $1
          FOR UPDATE`,
        [input.oldTokenHash],
      );
      const row = selected.rows[0];

      if (!row) {
        await client.query('COMMIT');
        return { status: 'not_found' };
      }

      if (row.used === true || row.used === 1) {
        if (row.family) {
          // Again until nothing is left, as in removeWholeSession.
          while ((await client.query('DELETE FROM refresh_tokens WHERE family = $1', [row.family])).rowCount);
        } else {
          await client.query('DELETE FROM refresh_tokens WHERE "userId" = $1', [row.userId]);
        }
        await client.query('COMMIT');
        return { status: 'reuse', userId: row.userId, client: row.client };
      }

      let rowExpiresAt: number | null;
      try {
        rowExpiresAt = parsePersistedEpochMillis(row.expiresAt);
      } catch {
        // A malformed persisted security timestamp is not a usable session.
        // Revoke the row instead of accepting JavaScript coercions such as
        // whitespace, hex, exponent notation or fractional text.
        rowExpiresAt = null;
      }
      if (rowExpiresAt === null || rowExpiresAt <= input.now) {
        await client.query('DELETE FROM refresh_tokens WHERE token = $1', [row.token]);
        await client.query('COMMIT');
        return { status: 'expired' };
      }

      const foundUser = await client.query<Record<string, unknown>>(
        'SELECT * FROM users WHERE _id = $1',
        [row.userId],
      );
      const user = foundUser.rows[0];
      if (!user) {
        await client.query('DELETE FROM refresh_tokens WHERE token = $1', [row.token]);
        await client.query('COMMIT');
        return { status: 'user_not_found' };
      }

      let issuedVersion: number | null = null;
      let currentVersion: number | null = null;
      try {
        // Migration 052 makes the issuance version mandatory. Missing or
        // non-canonical persisted values are therefore security-state
        // corruption and must revoke the session rather than coerce to zero.
        if (row.tokenVersion === null || row.tokenVersion === undefined) throw new TypeError('Missing refresh tokenVersion');
        issuedVersion = parseTokenVersion(row.tokenVersion);
        currentVersion = parseTokenVersion(user.tokenVersion);
      } catch {
        issuedVersion = null;
        currentVersion = null;
      }
      if (issuedVersion === null || currentVersion === null || issuedVersion !== currentVersion) {
        if (row.family) {
          await client.query('DELETE FROM refresh_tokens WHERE family = $1', [row.family]);
        } else {
          await client.query('DELETE FROM refresh_tokens WHERE token = $1', [row.token]);
        }
        await client.query('COMMIT');
        return { status: 'revoked' };
      }

      // Legacy rows may predate token families. Assign one while the row is
      // locked so a later replay revokes exactly this chain, not unrelated sessions.
      const family = row.family || input.newFamily;
      await client.query(
        `UPDATE refresh_tokens
            SET used = TRUE, "usedAt" = $2, family = $3
          WHERE token = $1`,
        [row.token, input.now, family],
      );
      await client.query(
        `INSERT INTO refresh_tokens
           (token, "userId", "expiresAt", "createdAt", used, "usedAt", family, "tokenVersion", client, "startedAt")
         VALUES ($1, $2, $3, $4, FALSE, NULL, $5, $6, $7, $8)`,
        [input.newTokenHash, row.userId, input.expiresAt, input.now, family, currentVersion, row.client, row.startedAt],
      );

      await client.query('COMMIT');
      return { status: 'ok', user, family };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Tam satır ekleme (rotation / family alanları dahil). */
  async insertRefreshTokenRow(row: Record<string, unknown>) {
    const userId = row.userId;
    const token = row.token;
    const expiresAt = row.expiresAt;
    const tokenVersion = row.tokenVersion;
    const family = row.family;
    if (typeof userId !== 'string' || userId.length < 1 || userId.length > 256 ||
        typeof token !== 'string' || token.length < 1 || token.length > 512 ||
        typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
        typeof tokenVersion !== 'number' || !Number.isSafeInteger(tokenVersion) || tokenVersion < 0 ||
        (family !== undefined && family !== null && (typeof family !== 'string' || family.length < 1 || family.length > 256))) {
      throw new TypeError('Invalid refresh-token row');
    }
    const normalizedFamily: string | undefined = typeof family === 'string' ? family : undefined;
    return this.refreshStore().insert({
      ...row,
      userId,
      token,
      expiresAt,
      tokenVersion,
      family: normalizedFamily,
      createdAt: Date.now(),
      used: false,
    });
  }

  // ── WebAuthn Credentials ───────────────────────────────────

  /**
   * WebAuthn credentials have one canonical owner: `webauthn_credentials`.
   * PostgreSQL `users` has no embedded credential / webauthnEnabled columns;
   * silently falling back to those phantom fields turns schema drift into either
   * a 500 or, worse, a second credential authority. Fail closed instead.
   */
  private webauthnCollection() {
    const collection = db.webauthnCredentials;
    if (!collection) throw new Error('WebAuthn credential store is unavailable');
    return collection;
  }

  hasWebauthnCollection() {
    return Boolean(db.webauthnCredentials);
  }

  async findCredential(credentialId: string) {
    return this.webauthnCollection().findOne({ credentialId });
  }

  async findCredentialByDocId(id: string, userId?: string) {
    const query: Record<string, unknown> = { _id: id };
    if (userId) query.userId = userId;
    return this.webauthnCollection().findOne(query);
  }

  async findCredentialsByUser(userId: string) {
    return this.webauthnCollection().find({ userId });
  }

  async insertCredential(data: Record<string, unknown>) {
    return this.webauthnCollection().insert({ _id: uuidv4(), createdAt: Date.now(), ...data });
  }

  async updateCredential(credentialId: string, fields: Record<string, unknown>) {
    return this.webauthnCollection().update({ credentialId }, { $set: fields });
  }

  async updateCredentialByDocId(id: string, fields: Record<string, unknown>) {
    return this.webauthnCollection().update({ _id: id }, { $set: fields });
  }

  /**
   * Monotonically advance the authenticator signature counter. The check and
   * write are one SQL statement so concurrent valid assertions cannot write
   * an older counter after a newer one and weaken clone/replay detection.
   */
  async advanceCredentialCounterByDocId(id: string, observedCounter: number, lastUsedAt = Date.now()): Promise<boolean> {
    if (!id || !Number.isSafeInteger(observedCounter) || observedCounter < 0 || observedCounter > 0xffffffff ||
        !Number.isSafeInteger(lastUsedAt) || lastUsedAt < 0) {
      throw new TypeError('Invalid WebAuthn counter update');
    }
    const rawPool = (db as unknown as { _pool?: import('pg').Pool })._pool;
    const pool = postgresPoolOrTestFallback(rawPool?.query ? rawPool : null, 'AuthRepository advanceCredentialCounterByDocId');
    if (pool) {
      if (observedCounter === 0) {
        // Counterless authenticators are valid only while the stored counter
        // is also zero. Once a credential has ever produced a non-zero counter,
        // accepting a later zero would erase clone/replay detection semantics.
        const res = await pool.query(
          'UPDATE webauthn_credentials SET "lastUsedAt"=$2 WHERE _id=$1 AND counter=0',
          [id, lastUsedAt],
        );
        return res.rowCount === 1;
      }
      const res = await pool.query(
        `UPDATE webauthn_credentials
            SET counter=$2,"lastUsedAt"=$3
          WHERE _id=$1 AND (counter=0 OR counter < $2)`,
        [id, observedCounter, lastUsedAt],
      );
      return res.rowCount === 1;
    }

    let release!: () => void;
    const previous = this.credentialCounterTail;
    this.credentialCounterTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const current = await this.findCredentialByDocId(id) as { counter?: unknown; signCount?: unknown } | null;
      if (!current) return false;
      const rawCurrent = current.counter ?? current.signCount ?? 0;
      const currentCounter = parsePersistedNonNegativeInteger(rawCurrent, 'persisted WebAuthn counter', { max: 0xffffffff });
      if ((observedCounter !== 0 || currentCounter !== 0) && observedCounter <= currentCounter) return false;
      await this.updateCredentialByDocId(id, { counter: observedCounter, lastUsedAt });
      return true;
    } finally {
      release();
    }
  }

  async deleteCredential(id: string, userId: string) {
    return this.webauthnCollection().remove({ _id: id, userId });
  }

  /**
   * One passkey goes, unless the account is worse off than its owner can mend: with no password and nothing else that opens it
   * (`opensOtherwise`), one that works has to stay, and where losing one thing could be survived before, it still can be after.
   * Everything is read behind the lock of the account's row, so that several requests at once see one another.
   */
  async removePasskey(id: string, userId: string, opensOtherwise: boolean): Promise<'removed' | 'missing' | 'last'> {
    return this.weigh('removePasskey', userId, async (person, kept, write) => {
      const after = kept.filter((one) => one._id !== id);
      if (after.length === kept.length) return 'missing';
      if (!opensOtherwise && !person?.password) {
        const [before, left] = [kept, after].map((all) => waysIn(all.map((one) => one.deviceType))) as [Ways, Ways];
        if (after.length === 0 || (left.usable === 0 && before.usable > 0) || (survivesALoss(person, before) && !survivesALoss(person, left))) return 'last';
      }
      await write.passkey(id);
      return 'removed';
    });
  }

  /**
   * Takes the password away and ends every token made before. Only where a passkey opens the account and one lost thing does not
   * lose it: a verified address, by which a password can be set again, or passkeys in two places.
   */
  async removePassword(userId: string): Promise<'removed' | 'none' | 'passkey' | 'second'> {
    return this.weigh('removePassword', userId, async (person, kept, write) => {
      const ways = waysIn(kept.map((one) => one.deviceType));
      if (!person?.password) return 'none';
      if (ways.usable === 0) return 'passkey';
      if (!survivesALoss(person, ways)) return 'second';
      await write.noPassword(person);
      return 'removed';
    });
  }

  private async weigh<T>(what: string, userId: string, judge: (person: PasswordHolder | null, kept: Array<{ _id: string; deviceType?: unknown }>, write: {
    passkey(id: string): Promise<unknown>; noPassword(person: PasswordHolder): Promise<unknown>;
  }) => Promise<T>): Promise<T> {
    const pool = this.logPool(what);
    if (pool) {
      return this.inTransaction(pool, async (client) => {
        const person = (await client.query('SELECT password, email, "emailVerified" FROM users WHERE _id = $1 FOR UPDATE', [userId])).rows[0] as PasswordHolder | undefined;
        const kept = (await client.query('SELECT _id, "deviceType" FROM webauthn_credentials WHERE "userId" = $1', [userId])).rows as Array<{ _id: string; deviceType?: unknown }>;
        return judge(person ?? null, kept, {
          passkey: (id) => client.query('DELETE FROM webauthn_credentials WHERE _id = $1 AND "userId" = $2', [id, userId]),
          noPassword: () => client.query(`UPDATE users SET password = '', "tokenVersion" = "tokenVersion" + 1 WHERE _id = $1`, [userId]),
        });
      });
    }
    return judge(await db.users.findOne({ _id: userId }) as PasswordHolder | null, await this.findCredentialsByUser(userId) as Array<{ _id: string; deviceType?: unknown }>, {
      passkey: (id) => this.deleteCredential(id, userId),
      noPassword: (person) => db.users.update({ _id: userId }, { $set: { password: '', tokenVersion: Number(person.tokenVersion ?? 0) + 1 } }),
    });
  }

  // ── Admin / Audit Logs ─────────────────────────────────────

  private logPool(operation: string) {
    const raw = (db as unknown as { _pool?: import('pg').Pool })._pool;
    return postgresPoolOrTestFallback(typeof raw?.connect === 'function' ? raw : null, `AuthRepository ${operation}`);
  }

  private async inTransaction<T>(pool: import('pg').Pool, work: (client: Client) => Promise<T>, begin = 'BEGIN'): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (e) { broken = e as Error; }
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** Written together with a seal over it and the row before (lib/logSeal.ts). */
  async insertAdminLog(data: Record<string, unknown>) {
    const pool = this.logPool('insertAdminLog');
    if (!pool) return this.adminLogStore().insert({ _id: uuidv4(), createdAt: Date.now(), ...data });
    const row = await this.inTransaction(pool, (client) => insertSealedAdmin(client, data));
    // Outside the database: rows cut off at the end show against a head that was kept here.
    logger.info({ event: 'admin.log.head', seq: row.seq, seal: row.seal }, 'Administration log sealed');
    await keepHead(ADMIN_LOG_NAME, row);
    return row;
  }

  /** Reads the whole log in one snapshot. `expected`: a head somebody kept, which must still be there. */
  async verifyAdminLog(expected: LogHead | null = null): Promise<LogReport> {
    const pool = this.logPool('verifyAdminLog');
    const heads = [...(await keptHeads(ADMIN_LOG_NAME)).of(ADMIN_LOG_NAME), ...(expected ? [expected] : [])];
    if (!pool) return checkAdminLog({ query: async () => ({ rows: [] }) }, heads);
    return this.inTransaction(pool, (client) => checkAdminLog(client, heads), SNAPSHOT);
  }

  async verifyAuditLog(serverId: string, expected: LogHead | null = null): Promise<LogReport> {
    const pool = this.logPool('verifyAuditLog');
    // The heads first: one written meanwhile would be missing in the snapshot.
    const heads = [...(await keptHeads(serverId)).of(serverId), ...(expected ? [expected] : [])];
    if (!pool) return checkAuditLog({ query: async () => ({ rows: [] }) }, serverId, heads);
    return this.inTransaction(pool, (client) => checkAuditLog(client, serverId, heads), SNAPSHOT);
  }

  /** The logs of all communities; `broken` has only those with something wrong. */
  async verifyAuditLogs(): Promise<{ intact: boolean; logs: number; sealed: number; goneCommunities: number; broken: Array<LogReport & { serverId: string }> }> {
    const answer = { intact: true, logs: 0, sealed: 0, goneCommunities: 0, broken: [] as Array<LogReport & { serverId: string }> };
    const pool = this.logPool('verifyAuditLogs');
    if (!pool) return answer;
    const heads = await keptHeads();
    const named = heads.logs().filter((log) => log !== ADMIN_LOG_NAME);
    const names = await this.inTransaction(pool, (client) => auditLogNames(client, named), SNAPSHOT);
    for (const { serverId, exists } of names) {
      // The log of a community goes with it; that it went is all that can be said here.
      if (!exists) { answer.goneCommunities += 1; continue; }
      const report = await this.inTransaction(pool, (client) => checkAuditLog(client, serverId, heads.of(serverId)), SNAPSHOT);
      answer.logs += 1;
      answer.sealed += report.sealed;
      if (!report.intact) { answer.intact = false; answer.broken.push({ serverId, ...report }); }
    }
    return answer;
  }

  /** Rows of all communities from before `before`. `refused`: logs that are not intact, of which nothing goes. */
  async letAuditLogsGo(before: number): Promise<{ gone: number; refused: string[] }> {
    const pool = this.logPool('letAuditLogsGo');
    const answer = { gone: 0, refused: [] as string[] };
    if (!pool) return answer;
    const old = await pool.query<{ serverId: string }>('SELECT DISTINCT "serverId" FROM audit_logs WHERE "createdAt" < $1', [before]);
    const heads = old.rows.length ? await keptHeads() : null;
    for (const { serverId } of old.rows) {
      const gone = await this.inTransaction(pool, (client) => letAuditGo(client, serverId, before, heads!.of(serverId)));
      if (gone === null) answer.refused.push(serverId); else answer.gone += gone;
    }
    return answer;
  }

  async findAdminLogs(query: Record<string, unknown> = {}, limit = 100) {
    return this.adminLogStore().find(query).sort({ createdAt: -1 }).limit(limit) ?? [];
  }

  /**
   * Sealed over the row before in the same community. `client`: the transaction the record belongs to, so that neither is
   * there without the other; several records on one client have to be written one after the other.
   */
  async insertAuditLog(data: Record<string, unknown>, client?: Client) {
    // Whether it stays is not known yet, so its head is not kept: the next one stands for it.
    if (client) return insertSealedAudit(client, data);
    const pool = this.logPool('insertAuditLog');
    if (!pool) return this.auditLogStore().insert({ _id: uuidv4(), createdAt: Date.now(), ...data });
    const row = await this.inTransaction(pool, (own) => insertSealedAudit(own, data));
    await keepHead(row.serverId, row);
    return row;
  }

  async findAuditLogs(serverId: string, limit = 50) {
    return this.auditLogStore().find({ serverId }).sort({ createdAt: -1 }).limit(limit) ?? [];
  }

  async getAuditLog(serverId: string, opts: number | {
    limit?: number; offset?: number; action?: string; after?: number; before?: number;
  } = 50) {
    const limit = typeof opts === 'number' ? opts : (opts.limit ?? 50);
    const offset = typeof opts === 'number' ? 0 : (opts.offset ?? 0);
    const action = typeof opts === 'number' ? undefined : opts.action;
    const query: Record<string, unknown> = { serverId };
    if (action) query.action = action;
    if (typeof opts !== 'number' && (opts.after !== undefined || opts.before !== undefined)) {
      query.createdAt = {
        ...(opts.after !== undefined ? { $gte: opts.after } : {}),
        ...(opts.before !== undefined ? { $lte: opts.before } : {}),
      };
    }
    const entries = await this.auditLogStore().find(query).sort({ createdAt: -1 }).skip(offset).limit(limit) ?? [];
    const total = await this.auditLogStore().count(query) ?? entries.length;
    return { entries, total };
  }

  async findAuditLogsWhere(query: Record<string, unknown>) {
    return this.auditLogStore().find(query).sort({ createdAt: -1 }) ?? [];
  }

  auditLogsFind(query: Record<string, unknown>) {
    return this.auditLogStore().find(query);
  }
}

const authRepository = new AuthRepository();
export default authRepository;

// CommonJS compatibility for legacy test suites/importers.
module.exports = authRepository;
module.exports.default = authRepository;
