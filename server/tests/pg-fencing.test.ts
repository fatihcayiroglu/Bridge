// P9-D: input validation and call shape of lib/pgFencing.ts. The accept/refuse SEMANTICS are
// enforced by PostgreSQL and are tested against a real database in
// tests/pg-integration/job-fence.pgtest.ts (a fake here would only test the fake).
import { ACCEPT_FENCE_SQL, FenceError, acceptFencedWrite, requireFencedWrite, type Queryable } from '../lib/pgFencing';

const fake = (rowCount: number | null) => {
  const calls: Array<{ text: string; values: readonly unknown[] | undefined }> = [];
  const db: Queryable = { query: async (text, values) => { calls.push({ text, values }); return { rowCount }; } };
  return { db, calls };
};

describe('acceptFencedWrite', () => {
  it('sends one parameterised statement and reports acceptance from the row count', async () => {
    const yes = fake(1);
    expect(await acceptFencedWrite(yes.db, 'job:sweep', 7, 'node-a', 123)).toBe(true);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0].text).toBe(ACCEPT_FENCE_SQL);
    expect(yes.calls[0].values).toEqual(['job:sweep', 7, 'node-a', 123]);
    expect(await acceptFencedWrite(fake(0).db, 'job:sweep', 7, 'node-a')).toBe(false);
    expect(await acceptFencedWrite(fake(null).db, 'job:sweep', 7, 'node-a')).toBe(false);
  });

  it('defaults the timestamp to now', async () => {
    const { db, calls } = fake(1);
    const before = Date.now();
    await acceptFencedWrite(db, 'job:x', 1, 'n');
    const stamped = calls[0].values![3] as number;
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  it('never interpolates input into the SQL text', () => {
    expect(ACCEPT_FENCE_SQL).not.toMatch(/\$\{|' *\+/);
    expect(ACCEPT_FENCE_SQL).toContain('job_fences.token < EXCLUDED.token');
    expect(ACCEPT_FENCE_SQL).toContain('job_fences.owner = EXCLUDED.owner');
  });

  it.each([
    ['', 1, 'n'], ['has space', 1, 'n'], ['x'.repeat(129), 1, 'n'], ["a'; DROP TABLE job_fences;--", 1, 'n'],
    ['job:x', 1, ''], ['job:x', 1, 'bad owner'],
    ['job:x', 0, 'n'], ['job:x', -3, 'n'], ['job:x', 1.5, 'n'], ['job:x', NaN, 'n'], ['job:x', Infinity, 'n'],
    ['job:x', Number.MAX_SAFE_INTEGER + 2, 'n'], ['job:x', '5' as unknown as number, 'n'],
  ])('refuses malformed input (%j, %j, %j) without touching the database', async (resource, token, owner) => {
    const { db, calls } = fake(1);
    await expect(acceptFencedWrite(db, resource, token, owner)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe('requireFencedWrite', () => {
  it('resolves when accepted and throws FenceError (so the transaction rolls back) when refused', async () => {
    await expect(requireFencedWrite(fake(1).db, 'job:x', 2, 'n')).resolves.toBeUndefined();
    const err = await requireFencedWrite(fake(0).db, 'job:x', 2, 'n').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FenceError);
    expect(err).toMatchObject({ resource: 'job:x', token: 2, owner: 'n', name: 'FenceError' });
    expect((err as Error).message).toContain('stale owner');
  });

  it('propagates a database error rather than treating it as acceptance', async () => {
    const db: Queryable = { query: async () => { throw new Error('connection lost'); } };
    await expect(requireFencedWrite(db, 'job:x', 1, 'n')).rejects.toThrow('connection lost');
    await expect(acceptFencedWrite(db, 'job:x', 1, 'n')).rejects.toThrow('connection lost');
  });
});
