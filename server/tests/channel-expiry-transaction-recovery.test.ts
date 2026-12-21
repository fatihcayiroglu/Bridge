import {
  CHANNEL_EXPIRY_BOUNDS, LOCK_CHANNEL_SQL, LOCK_SERVER_SQL, OTHER_PERMANENT_SQL, setChannelExpiry,
  UPDATE_EXPIRY_SQL, type ExpiryConfigClient, type SetChannelExpiryInput,
} from '../lib/channelExpiryConfig';
import {
  CHANNEL_FK_SQL, CLAIM_EXPIRED_CHANNEL_SQL, CLAIM_OBJECT_RELEASES_SQL, claimExpiredChannel,
  cleanupNextTombstone, INSERT_TOMBSTONE_SQL, LOCK_SURVIVOR_SQL, releaseChannelObjects,
  runChannelExpiryTick, type ObjectReleaser,
} from '../lib/channelExpiryWorker';
import { RECORD_REPORT_CHANNEL_VISIBILITY_SQL, REVIEW_DENY_MASK } from '../lib/reportChannelVisibility';

type QueryResult = Awaited<ReturnType<ExpiryConfigClient['query']>>;
type Step = {
  sql: string | RegExp;
  params?: unknown[];
  result?: QueryResult;
  failure?: Error;
};

const channel = 'expiring-channel';
const server = 'selected-server';
const actor = 'server-owner';
const now = 1_780_000_000_000;
const future = now + 3_600_000;
const input = { channelId: channel, serverId: server, actorId: actor, expiresAt: future };
const owner = { ownerId: actor };
const liveRow = { _id: channel, nowMs: String(now), expiresAt: null, expiryVersion: '4', hasTombstone: false };
const expiredRow = { _id: channel, serverId: server, expiresAt: String(now), expiryVersion: '4' };

const sql = (query: string | RegExp, params?: unknown[], result?: QueryResult): Step => ({ sql: query, params, result });
const rows = (...records: Record<string, unknown>[]): QueryResult => ({ rows: records });
const changed = (rowCount: number | null): QueryResult => ({ rows: [], rowCount });
const begin = sql('BEGIN');
const commit = sql('COMMIT');
const rollback = sql('ROLLBACK');
const ownerQuery = (records: QueryResult = rows(owner)) => sql(LOCK_SERVER_SQL, [server], records);
const channelQuery = (records: QueryResult = rows(liveRow)) => sql(LOCK_CHANNEL_SQL, [channel, server], records);
const siblingQuery = (records: QueryResult = rows({ exists: true })) => sql(OTHER_PERMANENT_SQL, [server, channel], records);

function scriptedPool(steps: Step[]) {
  const remaining = [...steps];
  const client = {
    release: jest.fn(),
    query: jest.fn(async (statement: string, params?: unknown[]): Promise<QueryResult> => {
      const step = remaining.shift();
      if (!step) throw new Error('Unexpected database operation: ' + statement);
      if (typeof step.sql === 'string') expect(statement).toBe(step.sql);
      else expect(statement).toMatch(step.sql);
      expect(params).toEqual(step.params);
      if (step.failure) throw step.failure;
      return step.result ?? rows();
    }),
  };
  const pool = { connect: jest.fn(async () => client) };
  return {
    pool, client,
    checked(releases = 1) {
      expect(remaining).toEqual([]);
      expect(client.release).toHaveBeenCalledTimes(releases);
    },
  };
}

describe('channel expiry transaction admission and recovery', () => {
  test.each<[string, Partial<SetChannelExpiryInput>, string]>([
    ['missing server', { serverId: '' }, 'not_found'],
    ['oversized channel', { channelId: 'c'.repeat(257) }, 'not_found'],
    ['wrong actor type', { actorId: 11 as unknown as string }, 'not_found'],
    ['wire version string', { expectedVersion: '4' }, 'invalid_request'],
    ['fractional version', { expectedVersion: 4.5 }, 'invalid_request'],
    ['negative version', { expectedVersion: -1 }, 'invalid_request'],
    ['wire timestamp string', { expiresAt: String(future) }, 'invalid_request'],
    ['fractional timestamp', { expiresAt: future + 0.5 }, 'invalid_request'],
    ['zero timestamp', { expiresAt: 0 }, 'invalid_request'],
  ])('refuses %s before acquiring a database connection', async (_case, patch, reason) => {
    const db = scriptedPool([]);
    await expect(setChannelExpiry(db.pool, { ...input, ...patch })).resolves.toEqual({ ok: false, reason });
    expect(db.pool.connect).not.toHaveBeenCalled();
    db.checked(0);
  });

  test.each([
    ['server missing', [ownerQuery(rows())], 'not_found'],
    ['non-owner', [ownerQuery(rows({ ownerId: 'another-account' }))], 'forbidden'],
    ['channel gone', [ownerQuery(), channelQuery(rows())], 'not_found'],
    ['channel identity differs', [ownerQuery(), channelQuery(rows({ ...liveRow, _id: 'another-channel' }))], 'not_found'],
    ['tombstone present', [ownerQuery(), channelQuery(rows({ ...liveRow, hasTombstone: true }))], 'not_found'],
    ['row already expired', [ownerQuery(), channelQuery(rows({ ...liveRow, expiresAt: String(now) }))], 'not_found'],
    ['last permanent channel', [ownerQuery(), channelQuery(), siblingQuery(rows())], 'last_permanent_channel'],
  ] as const)('rolls back when %s without writing expiry', async (_case, querySteps, reason) => {
    const db = scriptedPool([begin, ...querySteps, rollback]);
    await expect(setChannelExpiry(db.pool, input)).resolves.toEqual({ ok: false, reason });
    db.checked();
  });

  test('a stale writer and an out-of-window request remain distinct', async () => {
    const conflict = scriptedPool([begin, ownerQuery(), channelQuery(), rollback]);
    await expect(setChannelExpiry(conflict.pool, { ...input, expectedVersion: 3 }))
      .resolves.toEqual({ ok: false, reason: 'version_conflict' });
    conflict.checked();

    const bounds = scriptedPool([begin, ownerQuery(), channelQuery(), rollback]);
    await expect(setChannelExpiry(bounds.pool, { ...input, expiresAt: future - 1 }))
      .resolves.toEqual({ ok: false, reason: 'outside_window' });
    bounds.checked();

    const policy = scriptedPool([begin, ownerQuery(), channelQuery(), rollback]);
    await expect(setChannelExpiry(policy.pool, input, { ...CHANNEL_EXPIRY_BOUNDS, minLifetimeMs: CHANNEL_EXPIRY_BOUNDS.maxLifetimeMs + 1 }))
      .resolves.toEqual({ ok: false, reason: 'invalid_request' });
    policy.checked();
  });

  test('commits an owner change only after the locked sibling check and returns the stored version', async () => {
    const db = scriptedPool([begin, ownerQuery(), channelQuery(), siblingQuery(),
      sql(UPDATE_EXPIRY_SQL, [channel, server, future], rows({ expiresAt: String(future), expiryVersion: '5' })), commit]);
    await expect(setChannelExpiry(db.pool, { ...input, expectedVersion: 4 }))
      .resolves.toEqual({ ok: true, expiresAt: future, expiryVersion: 5 });
    db.checked();
  });

  test('an existing unexpired channel may become permanent without the sibling query', async () => {
    const db = scriptedPool([begin, ownerQuery(), channelQuery(rows({ ...liveRow, expiresAt: String(now + 1) })),
      sql(UPDATE_EXPIRY_SQL, [channel, server, null], rows({ expiresAt: null, expiryVersion: '5' })), commit]);
    await expect(setChannelExpiry(db.pool, { ...input, expiresAt: null }))
      .resolves.toEqual({ ok: true, expiresAt: null, expiryVersion: 5 });
    db.checked();
  });

  test.each([
    [{ ...liveRow, expiresAt: '0' }, /Corrupt channel expiry/],
    [{ ...liveRow, expiresAt: String(future), expiryVersion: '0' }, /Corrupt channel expiry/],
    [{ ...liveRow, nowMs: 'invalid' }, /database clock/],
  ] as const)('corrupt persisted expiry state fails closed', async (record, reason) => {
    const db = scriptedPool([begin, ownerQuery(), channelQuery(rows(record)), rollback]);
    await expect(setChannelExpiry(db.pool, input)).rejects.toThrow(reason);
    db.checked();
  });

  test('a vanished update or failed commit rolls back and releases the client', async () => {
    const update = sql(UPDATE_EXPIRY_SQL, [channel, server, future]);
    const lost = scriptedPool([begin, ownerQuery(), channelQuery(), siblingQuery(), update, rollback]);
    await expect(setChannelExpiry(lost.pool, input)).rejects.toThrow('update lost its row');
    lost.checked();

    const failure = new Error('commit lost');
    const retry = scriptedPool([begin, ownerQuery(), channelQuery(), siblingQuery(),
      { ...update, result: rows({ expiresAt: future, expiryVersion: 5 }) }, { ...commit, failure },
      { ...rollback, failure: new Error('connection gone') }]);
    await expect(setChannelExpiry(retry.pool, input)).rejects.toBe(failure);
    retry.checked();
  });

  test('a failed BEGIN releases the client without trying to roll back an unopened transaction', async () => {
    const failure = new Error('connection refused transaction');
    const db = scriptedPool([{ ...begin, failure }]);
    await expect(setChannelExpiry(db.pool, input)).rejects.toBe(failure);
    db.checked();
  });
});

const expired = sql(CLAIM_EXPIRED_CHANNEL_SQL, undefined, rows(expiredRow));
const survivor = sql(LOCK_SURVIVOR_SQL, [server, channel], rows({ _id: 'surviving-channel' }));
const tombstone = sql(INSERT_TOMBSTONE_SQL, [channel, server, expiredRow.expiresAt, expiredRow.expiryVersion], changed(1));
const reportVisibility = sql(RECORD_REPORT_CHANNEL_VISIBILITY_SQL, [channel, server, REVIEW_DENY_MASK]);

describe('bounded channel expiry work', () => {
  test.each([
    ['empty', [sql(CLAIM_EXPIRED_CHANNEL_SQL)], { state: 'none' }],
    ['sibling currently locked', [expired, { ...survivor, result: rows() }], { state: 'none' }],
    ['tombstone already committed by another worker', [expired, survivor, { ...tombstone, result: changed(0) }], { state: 'raced' }],
    ['claimed', [expired, survivor, tombstone, reportVisibility], { state: 'claimed', channelId: channel, serverId: server }],
  ] as const)('handles claim outcome %s without duplicate visibility updates', async (_case, statements, result) => {
    const db = scriptedPool([begin, ...statements, result.state === 'claimed' ? commit : rollback]);
    await expect(claimExpiredChannel(db.pool)).resolves.toEqual(result);
    db.checked();
  });

  test('rolls back the tombstone if it cannot durably record who could review reports', async () => {
    const failure = new Error('permission snapshot query failed');
    const db = scriptedPool([begin, expired, survivor, tombstone, { ...reportVisibility, failure }, rollback]);
    await expect(claimExpiredChannel(db.pool)).rejects.toBe(failure);
    db.checked();
  });

  const pending = sql(/FROM channel_expiry_tombstones[\s\S]*FOR UPDATE SKIP LOCKED/, undefined, rows({ channelId: channel, serverId: server }));
  const live = sql(/SELECT 1 FROM channels WHERE _id.*"serverId" <> \$2/, [channel, server]);
  const columns = (tables: Record<string, string[]>) => sql(/FROM information_schema\.columns/, undefined,
    rows(...Object.entries(tables).flatMap(([table_name, names]) => names.map(column_name => ({ table_name, column_name })))));
  const foreignKeys = (...entries: Array<[string, string]>) => sql(CHANNEL_FK_SQL, undefined,
    rows(...entries.map(([table_name, column_name]) => ({ table_name, column_name }))));
  const deletion = (table: string, predicate: RegExp, result?: QueryResult) =>
    sql(new RegExp('DELETE FROM "' + table + '"[\\s\\S]*' + predicate.source + ' LIMIT 2'), [channel], result);

  test.each([0, 1.5, 10_001])('rejects cleanup batch size %s without acquiring a connection', async size => {
    const db = scriptedPool([]);
    await expect(cleanupNextTombstone(db.pool, size)).rejects.toThrow('Invalid cleanup batch size');
    db.checked(0);
  });

  test('an acquired tombstone cannot delete a live or reused channel identity', async () => {
    const db = scriptedPool([begin, pending, { ...live, result: rows({ exists: true }) }, rollback]);
    await expect(cleanupNextTombstone(db.pool, 2)).rejects.toThrow('live channel row');
    db.checked();
  });

  test('one bounded pass drains graph edges and foreign keys, queues owned objects and leaves audit rows alone', async () => {
    const db = scriptedPool([begin, pending, live, columns({
      audit_logs: ['channelId'], message_reports: ['channelId'], channel_object_release_outbox: ['channelId'],
      channel_bridges: ['sourceChannelId', 'targetChannelId'], channel_follows: ['unrelatedField'],
      saved_messages: ['destinationType', 'destinationId'],
      thread_messages: ['channelId', 'threadId'], threads: ['_id', 'channelId'],
      messages: ['channelId', 'fileUrl', 'avatarUrl'], voice_messages: ['channelId', 'url'],
      podcast_settings: ['channelId', 'coverUrl', 'imageUrl'],
      servers: ['_id', 'verificationChannelId', 'unrelatedField'], server_onboarding: ['serverId'],
    }), foreignKeys(['messages', 'channelId'], ['message_reports', 'channelId'], ['server_events', 'channel_id']),
    deletion('channel_bridges', /"sourceChannelId" = \$1 OR "targetChannelId" = \$1/, changed(2)),
    deletion('saved_messages', /"destinationType" = 'channel' AND "destinationId" = \$1/, changed(1)),
    deletion('thread_messages', /"threadId" IN \(SELECT _id FROM threads WHERE "channelId" = \$1\)/, changed(0)),
    deletion('thread_messages', /"channelId" = \$1/, changed(null)),
    sql(/WITH gone AS \([\s\S]*DELETE FROM "messages"[\s\S]*LIMIT 2[\s\S]*RETURNING "fileUrl" AS u0\),[\s\S]*INSERT INTO channel_object_release_outbox[\s\S]*ON CONFLICT \("channelId", url\)/,
      [channel], rows({ deleted: 2 })),
    sql(/DELETE FROM "podcast_settings"[\s\S]*RETURNING "coverUrl" AS u0, "imageUrl" AS u1[\s\S]*INSERT INTO channel_object_release_outbox/,
      [channel], rows({ deleted: 0 })),
    sql(/DELETE FROM "voice_messages"[\s\S]*RETURNING url AS u0[\s\S]*INSERT INTO channel_object_release_outbox/, [channel]),
    deletion('server_events', /"channel_id" = \$1/, changed(2)),
    deletion('threads', /"channelId" = \$1 AND NOT EXISTS \(SELECT 1 FROM thread_messages r WHERE r\."threadId" = "threads"\._id\)/, changed(0)),
    sql(/UPDATE "servers" SET "verificationChannelId" = NULL[\s\S]*WHERE "_id" = \$2 AND "verificationChannelId" = \$1/, [channel, server]),
    commit]);
    await expect(cleanupNextTombstone(db.pool, 2)).resolves.toEqual({ state: 'progress', channelId: channel, deleted: 7 });
    db.checked();
  });

  test('an empty graph pass converges, including a legacy schema without the outbox or linked replies', async () => {
    const db = scriptedPool([begin, pending, live, columns({ threads: ['channelId'], messages: ['channelId', 'fileUrl'] }),
      foreignKeys(), deletion('messages', /"channelId" = \$1/, changed(0)), deletion('threads', /"channelId" = \$1/, changed(0)),
      sql(/DELETE FROM channels WHERE _id = \$1 AND "serverId" = \$2 AND "expiresAt" <=/, [channel, server]),
      sql(/UPDATE channel_expiry_tombstones SET "cleanupState" = 'converged'/, [channel]), commit]);
    await expect(cleanupNextTombstone(db.pool, 2)).resolves.toEqual({ state: 'converged', channelId: channel });
    db.checked();
  });

  test('an empty default tick stops after one claim and one cleanup without opening storage', async () => {
    const db = scriptedPool([begin, sql(CLAIM_EXPIRED_CHANNEL_SQL), rollback, begin, { ...pending, result: rows() }, rollback]);
    await expect(runChannelExpiryTick(db.pool)).resolves.toEqual({ claimed: [], claimedChannels: [], converged: [], deleted: 0 });
    db.checked(2);
  });

  test('a pending row without a valid server id cannot reach cleanup', async () => {
    const invalid = scriptedPool([begin, { ...pending, result: rows({ channelId: channel, serverId: null }) }, rollback]);
    await expect(cleanupNextTombstone(invalid.pool)).resolves.toEqual({ state: 'none' });
    invalid.checked();
  });

  test('a tick moves past a competing claim and observes the cleanup and storage budgets', async () => {
    const db = scriptedPool([
      begin, expired, survivor, { ...tombstone, result: changed(0) }, rollback,
      begin, expired, survivor, tombstone, reportVisibility, commit,
      begin, pending, live, columns({}), foreignKeys(),
      sql(/DELETE FROM channels WHERE/, [channel, server]),
      sql(/UPDATE channel_expiry_tombstones SET "cleanupState" = 'converged'/, [channel]), commit,
      sql(CLAIM_OBJECT_RELEASES_SQL, [2]), sql(/DELETE FROM channel_object_release_outbox/), sql(/DELETE FROM upload_release_keys/),
    ]);
    const releaser = { release: jest.fn(), forBatch: jest.fn() };
    await expect(runChannelExpiryTick(db.pool, { maxClaims: 2, maxCleanupPasses: 1, maxObjectReleases: 2 }, releaser))
      .resolves.toEqual({
        claimed: [channel], claimedChannels: [{ channelId: channel, serverId: server }], converged: [channel], deleted: 0,
        objects: { released: 0, retained: 0, retried: 0, failed: 0, superseded: 0 },
      });
    expect(releaser.forBatch).not.toHaveBeenCalled();
    expect(releaser.release).not.toHaveBeenCalled();
    db.checked(4);
  });
});

describe('leased object release retries and completion fences', () => {
  const object = (url: string, attempts: number) => ({ channelId: channel, url, attempts });
  const renew = (url: string, attempt: number, result = changed(1)) =>
    sql(/UPDATE channel_object_release_outbox SET "nextAttemptAt"[\s\S]*attempts = \$3 AND "nextAttemptAt" > /, [channel, url, attempt], result);
  const finish = (url: string, state: string, note: string | null, attempt: number, result = changed(1)) =>
    sql(/UPDATE channel_object_release_outbox SET state = \$3[\s\S]*attempts = \$5 AND "nextAttemptAt" > /, [channel, url, state, note, attempt], result);
  const retention = [sql(/DELETE FROM channel_object_release_outbox[\s\S]*state IN \('released', 'retained'\)/),
    sql(/DELETE FROM upload_release_keys[\s\S]*WHERE NOT reserved[\s\S]*FOR UPDATE SKIP LOCKED/)];

  test('a successor lease prevents old storage work and status writes', async () => {
    const db = scriptedPool([sql(CLAIM_OBJECT_RELEASES_SQL, [50], rows(object('old', 2), object('new', 3))),
      renew('old', 2, changed(0)), renew('new', 3), finish('new', 'released', null, 3, changed(0)), ...retention]);
    const release = jest.fn<ReturnType<ObjectReleaser['release']>, [string]>().mockResolvedValue('released');
    await expect(releaseChannelObjects(db.pool, { release })).resolves.toEqual({
      released: 0, retained: 0, retried: 0, failed: 0, superseded: 2,
    });
    expect(release.mock.calls).toEqual([['new']]);
    db.checked();
  });

  test('a batch outage falls back to the same per-object ownership checks and applies fenced retry and terminal outcomes', async () => {
    const long = 'unavailable'.repeat(70);
    const db = scriptedPool([sql(CLAIM_OBJECT_RELEASES_SQL, [4],
      rows(object('shared', 1), object('absent', 2), object('retry', 3), object('terminal', 8))),
    renew('shared', 1), finish('shared', 'retained', 'still_referenced', 1),
    renew('absent', 2), finish('absent', 'released', 'already_absent', 2),
    renew('retry', 3), sql(/SET "nextAttemptAt" = [\s\S]*\+ \$3, "lastError" = \$4[\s\S]*attempts = \$5/,
      [channel, 'retry', 120_000, 'storage unavailable', 3], changed(1)),
    renew('terminal', 8), finish('terminal', 'failed', long.slice(0, 500), 8), ...retention]);
    const release = jest.fn<ReturnType<ObjectReleaser['release']>, [string]>()
      .mockResolvedValueOnce('still_referenced').mockResolvedValueOnce('absent')
      .mockRejectedValueOnce(new Error('storage unavailable')).mockRejectedValueOnce(long);
    const forBatch = jest.fn().mockRejectedValue(new Error('reference query failed'));
    await expect(releaseChannelObjects(db.pool, { release, forBatch }, 4)).resolves.toEqual({
      released: 1, retained: 1, retried: 1, failed: 1, superseded: 0,
    });
    expect(forBatch).toHaveBeenCalledWith(['shared', 'absent', 'retry', 'terminal']);
    db.checked();
  });

  test('a malformed persisted attempt cannot reach storage and still releases the database connection', async () => {
    const db = scriptedPool([sql(CLAIM_OBJECT_RELEASES_SQL, [50], rows(object('old', 0)))]);
    const release = jest.fn();
    await expect(releaseChannelObjects(db.pool, { release })).rejects.toThrow('Invalid object release attempt');
    expect(release).not.toHaveBeenCalled();
    db.checked();
  });

  test.each([0, 2.5, 1001])('rejects object release limit %s before acquiring a connection', async limit => {
    const db = scriptedPool([]);
    await expect(releaseChannelObjects(db.pool, { release: jest.fn() }, limit)).rejects.toThrow('Invalid object release limit');
    db.checked(0);
  });
});
