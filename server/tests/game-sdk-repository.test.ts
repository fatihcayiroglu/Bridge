// Game SDK grant storage: SQL contract (real PostgreSQL: tests/pg-integration/game-sdk-grants.pgtest.ts).
const query = jest.fn();
const client = { query: jest.fn() };
jest.mock('../db/postgres/pool', () => ({ pool: { query } }));
jest.mock('../db/postgres/transaction', () => ({ withTransaction: async (fn: (c: unknown) => unknown) => fn(client) }));

import { GameSdkGrants, MAX_ACTIVE_GRANTS, type GameSdkGrantRow } from '../db/repositories/GameSdkGrantRepository';

const row: GameSdkGrantRow = { _id: 'g1', userId: 'u1', gameId: 'game', scopes: ['presence:write'], visibility: 'friends', tokenVersion: 0, createdAt: 1000, expiresAt: 2000, lastUsedAt: null };
const flat = (s: unknown) => String(s).replace(/\s+/g, ' ').trim();
beforeEach(() => { query.mockReset(); client.query.mockReset(); });

describe('GameSdkGrantRepository', () => {
  it('serializes per user, purges expired grants and inserts only the hash', async () => {
    client.query.mockResolvedValue({ rows: [{ n: 0 }] });
    await expect(GameSdkGrants.create(row, 'hash')).resolves.toBe(true);
    const [lock, purge, count, insert] = client.query.mock.calls;
    expect(lock).toEqual(['SELECT pg_advisory_xact_lock(hashtext($1))', ['game-sdk:u1']]);
    expect(purge[0]).toContain('"expiresAt" <= $2');
    expect(count[0]).toContain('COUNT(*)');
    expect(flat(insert[0])).toContain('INSERT INTO game_sdk_grants');
    expect(insert[1]).toEqual(['g1', 'u1', 'game', ['presence:write'], 'friends', 'hash', 0, 1000, 2000]);
  });

  it('refuses beyond the limit without inserting', async () => {
    client.query.mockResolvedValue({ rows: [{ n: MAX_ACTIVE_GRANTS }] });
    await expect(GameSdkGrants.create(row, 'hash')).resolves.toBe(false);
    expect(client.query).toHaveBeenCalledTimes(3);
    client.query.mockReset().mockResolvedValue({ rows: [] });
    await expect(GameSdkGrants.create(row, 'hash')).resolves.toBe(true);
  });

  it('lists, finds and revokes with numbers converted and no token hash selected', async () => {
    const stored = { ...row, createdAt: '1000', expiresAt: '2000', lastUsedAt: '1500' };
    query.mockResolvedValueOnce({ rows: [stored] }).mockResolvedValueOnce({ rows: [{ ...stored, lastUsedAt: null }] })
      .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [stored] }).mockResolvedValueOnce({ rows: [] });
    expect(await GameSdkGrants.listByUser('u1', 1)).toEqual([{ ...row, lastUsedAt: 1500 }]);
    expect(await GameSdkGrants.findByTokenHash('h')).toEqual(row);
    expect(await GameSdkGrants.findByTokenHash('missing')).toBeNull();
    expect(await GameSdkGrants.revoke('u1', 'g1')).toEqual({ ...row, lastUsedAt: 1500 });
    expect(await GameSdkGrants.revoke('u1', 'nope')).toBeNull();
    for (const [sql] of query.mock.calls) expect(String(sql)).not.toMatch(/SELECT[^;]*"tokenHash",/);
    expect(query.mock.calls[3]).toEqual([expect.stringContaining('WHERE _id = $1 AND "userId" = $2'), ['g1', 'u1']]);
  });

  it('touches at most once a minute', async () => {
    query.mockResolvedValue({ rows: [] });
    await GameSdkGrants.touch('g1', 5000);
    expect(query.mock.calls[0]).toEqual([expect.stringContaining('"lastUsedAt" <= $2::bigint - 60000'), ['g1', 5000]]);
  });

  it('locks the current account before the scoped grant and publishes the fresh row', async () => {
    const current = { ...row, visibility: 'hidden', expiresAt: String(Date.now() + 60_000) };
    client.query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [current] });
    const publish = jest.fn(async () => 'stored');

    await expect(GameSdkGrants.withActivePresenceGrant(row, publish)).resolves.toBe('stored');
    expect(client.query.mock.calls).toEqual([
      [expect.stringMatching(/FROM users.*"tokenVersion" = \$2 FOR SHARE/s), ['u1', 0]],
      [expect.stringMatching(/FROM game_sdk_grants.*'presence:write' = ANY\(scopes\) FOR SHARE/s), ['g1', 'u1', 0]],
    ]);
    expect(publish).toHaveBeenCalledWith({ ...current, expiresAt: Number(current.expiresAt) }, expect.any(Number));
  });

  it('does not publish when the current account, owned scoped grant or lifetime no longer matches', async () => {
    const publish = jest.fn(async () => 'stored');
    client.query.mockResolvedValueOnce({ rows: [] });
    await expect(GameSdkGrants.withActivePresenceGrant(row, publish)).resolves.toBeNull();
    expect(client.query).toHaveBeenCalledTimes(1);

    client.query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
    await expect(GameSdkGrants.withActivePresenceGrant(row, publish)).resolves.toBeNull();

    client.query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [row] });
    await expect(GameSdkGrants.withActivePresenceGrant(row, publish)).resolves.toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });
});
