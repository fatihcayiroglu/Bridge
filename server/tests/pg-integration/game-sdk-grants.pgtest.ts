// Migration 103 on a real PostgreSQL: constraints, the per-user limit under concurrency, cascade and the queries.
import { GameSdkGrants, MAX_ACTIVE_GRANTS } from '../../db/repositories/GameSdkGrantRepository';

const db = require('../../db/loader').default;
const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const U = 'pgt-sdk-u';

RUN('real PostgreSQL — game SDK grants (103)', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows;
  const cleanup = () => q('DELETE FROM users WHERE _id = $1', [U]);
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    _id: id, userId: U, gameId: 'pg-game', scopes: ['presence:write'], visibility: 'friends' as const, tokenVersion: 0,
    createdAt: Date.now(), expiresAt: Date.now() + 86_400_000, lastUsedAt: null, ...over,
  });
  beforeAll(async () => { await cleanup(); await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_sdk', 'x', 'u', 1)`, [U]); });
  afterAll(cleanup);
  beforeEach(() => q('DELETE FROM game_sdk_grants WHERE "userId" = $1', [U]));

  it('refuses bad scopes, visibility and lifetimes', async () => {
    const bad = [{ scopes: [] }, { scopes: ['position:share'] }, { scopes: ['presence:write', null] }, { visibility: 'public' }, { expiresAt: Date.now() + 31 * 86_400_000 }, { expiresAt: 1 }];
    for (const [i, over] of bad.entries()) await expect(GameSdkGrants.create(row(`bad-${i}`, over) as never, `h-${i}`)).rejects.toThrow(/game_sdk_grants|check constraint/i);
  });

  it('concurrent creates never exceed the limit, token hashes are unique, revoke is owner-only', async () => {
    const results = await Promise.all(Array.from({ length: MAX_ACTIVE_GRANTS + 5 }, (_, i) => GameSdkGrants.create(row(`c-${i}`), `hash-${i}`)));
    expect(results.filter(Boolean)).toHaveLength(MAX_ACTIVE_GRANTS);
    const [{ n }] = await q('SELECT COUNT(*)::int AS n FROM game_sdk_grants WHERE "userId" = $1', [U]);
    expect(n).toBe(MAX_ACTIVE_GRANTS);
    await q('DELETE FROM game_sdk_grants WHERE "userId" = $1', [U]);
    await GameSdkGrants.create(row('one'), 'same-hash');
    await expect(GameSdkGrants.create(row('two'), 'same-hash')).rejects.toThrow(/unique|duplicate/i);
    expect(await GameSdkGrants.revoke('someone-else', 'one')).toBeNull();
    expect((await GameSdkGrants.findByTokenHash('same-hash'))!._id).toBe('one');
    expect((await GameSdkGrants.revoke(U, 'one'))!._id).toBe('one');
    expect(await GameSdkGrants.findByTokenHash('same-hash')).toBeNull();
  });

  it('keeps the current account and grant locked until presence publication completes', async () => {
    const current = row('publishing');
    await GameSdkGrants.create(current, 'publishing-hash');

    await expect(GameSdkGrants.withActivePresenceGrant(current, async (fresh) => {
      expect(fresh._id).toBe(current._id);
      await expect(q('SELECT _id FROM users WHERE _id = $1 FOR NO KEY UPDATE NOWAIT', [U]))
        .rejects.toMatchObject({ code: '55P03' });
      await expect(q('SELECT _id FROM game_sdk_grants WHERE _id = $1 FOR UPDATE NOWAIT', [current._id]))
        .rejects.toMatchObject({ code: '55P03' });
      return 'published';
    })).resolves.toBe('published');

    expect(await GameSdkGrants.revoke(U, current._id)).toMatchObject({ _id: current._id });
    const publish = jest.fn(async () => 'unexpected');
    await expect(GameSdkGrants.withActivePresenceGrant(current, publish)).resolves.toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses to publish expired, voice-only, or prior-session grants', async () => {
    const expired = row('expired-presence', { createdAt: Date.now() - 172_800_000, expiresAt: Date.now() - 86_400_000 });
    const voiceOnly = row('voice-only', { scopes: ['voice:party'] });
    const priorSession = row('prior-session');
    const publish = jest.fn(async () => 'unexpected');
    await GameSdkGrants.create(expired, 'expired-presence-hash');
    await expect(GameSdkGrants.withActivePresenceGrant(expired, publish)).resolves.toBeNull();
    await GameSdkGrants.create(voiceOnly, 'voice-only-hash');
    await expect(GameSdkGrants.withActivePresenceGrant(voiceOnly, publish)).resolves.toBeNull();
    await GameSdkGrants.create(priorSession, 'prior-session-hash');
    await q('UPDATE users SET "tokenVersion" = 1 WHERE _id = $1', [U]);
    try {
      await expect(GameSdkGrants.withActivePresenceGrant(priorSession, publish)).resolves.toBeNull();
    } finally {
      await q('UPDATE users SET "tokenVersion" = 0 WHERE _id = $1', [U]);
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it('expired grants are not listed and are purged on the next create; touch is coarse; user deletion cascades', async () => {
    await GameSdkGrants.create(row('old', { createdAt: Date.now() - 172_800_000, expiresAt: Date.now() - 86_400_000 }), 'old-hash');
    expect(await GameSdkGrants.listByUser(U, Date.now())).toEqual([]);
    await GameSdkGrants.create(row('new'), 'new-hash');
    expect((await q('SELECT _id FROM game_sdk_grants WHERE "userId" = $1', [U])).map((r: { _id: string }) => r._id)).toEqual(['new']);
    await GameSdkGrants.touch('new', 100_000);
    await GameSdkGrants.touch('new', 120_000);
    expect((await GameSdkGrants.findByTokenHash('new-hash'))!.lastUsedAt).toBe(100_000);
    await cleanup();
    expect(await GameSdkGrants.findByTokenHash('new-hash')).toBeNull();
    await q(`INSERT INTO users (_id, username, password, "displayName", "createdAt") VALUES ($1, 'pgt_sdk', 'x', 'u', 1)`, [U]);
  });
});
