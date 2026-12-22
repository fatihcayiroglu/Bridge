// server/tests/pg-integration/job-fence.pgtest.ts
//
// P9-D on a REAL PostgreSQL: the durable fence (lib/pgFencing.ts + migration 097). This is where the
// accept/refuse rule is proved, because it is enforced by the database. Runs only with PG_TEST_URL.

import { FenceError, acceptFencedWrite, requireFencedWrite } from '../../lib/pgFencing';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = `pgt-fence-${Date.now()}`;

RUN('gerçek PostgreSQL — dayanıklı yazma çiti (P9-D)', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows;
  const res = (label: string) => `job:${P}-${label}`;
  // The repo's pg driver returns BIGINT as a number; compare numerically either way.
  const row = async (resource: string) => {
    const r = (await q('SELECT token, owner FROM job_fences WHERE resource = $1', [resource]))[0];
    return r && { token: Number(r.token), owner: r.owner };
  };
  const cleanup = () => q('DELETE FROM job_fences WHERE resource LIKE $1', [`job:${P}-%`]);

  beforeAll(cleanup);
  afterAll(cleanup);

  it('the table exists with the declared shape', async () => {
    const cols = await q(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'job_fences' ORDER BY column_name`);
    expect(cols).toEqual([
      { column_name: 'owner', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'resource', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'token', data_type: 'bigint', is_nullable: 'NO' },
      { column_name: 'updatedAt', data_type: 'bigint', is_nullable: 'NO' },
    ]);
  });

  it('accepts a first writer, a newer token, and the same owner repeating its own token', async () => {
    const r = res('basic');
    expect(await acceptFencedWrite(db._pool, r, 1, 'node-a')).toBe(true);
    expect(await acceptFencedWrite(db._pool, r, 1, 'node-a')).toBe(true);     // same owner, same token
    expect(await acceptFencedWrite(db._pool, r, 2, 'node-b')).toBe(true);     // a newer lease
    expect(await row(r)).toEqual({ token: 2, owner: 'node-b' });
  });

  it('refuses a stale owner after a newer token was accepted, and leaves the fence untouched', async () => {
    const r = res('stale');
    expect(await acceptFencedWrite(db._pool, r, 5, 'node-new')).toBe(true);
    expect(await acceptFencedWrite(db._pool, r, 4, 'node-old')).toBe(false);
    expect(await acceptFencedWrite(db._pool, r, 1, 'node-old')).toBe(false);
    expect(await row(r)).toEqual({ token: 5, owner: 'node-new' });
  });

  it('refuses a REPEATED token from a different owner (what a lost Redis counter produces)', async () => {
    const r = res('repeat');
    expect(await acceptFencedWrite(db._pool, r, 3, 'node-a')).toBe(true);
    expect(await acceptFencedWrite(db._pool, r, 3, 'node-b')).toBe(false);
    expect(await row(r)).toEqual({ token: 3, owner: 'node-a' });
    expect(await acceptFencedWrite(db._pool, r, 4, 'node-b')).toBe(true);     // it recovers by re-acquiring
  });

  it('fences are independent per resource', async () => {
    expect(await acceptFencedWrite(db._pool, res('ind-a'), 9, 'n1')).toBe(true);
    expect(await acceptFencedWrite(db._pool, res('ind-b'), 1, 'n2')).toBe(true);
  });

  it('a refused stale write inside a transaction rolls the whole protected write back', async () => {
    const r = res('txn');
    await q('CREATE TABLE IF NOT EXISTS job_fence_probe (k TEXT PRIMARY KEY, v TEXT)');
    await q('DELETE FROM job_fence_probe WHERE k LIKE $1', [`${P}-%`]);
    try {
      expect(await acceptFencedWrite(db._pool, r, 10, 'node-new')).toBe(true);
      const client = await db._pool.connect();
      try {
        await client.query('BEGIN');
        await expect(requireFencedWrite(client, r, 9, 'node-stale')).rejects.toBeInstanceOf(FenceError);
        await client.query('ROLLBACK');
      } finally { client.release(); }
      // and an accepted owner's protected write commits together with its fence
      const ok = await db._pool.connect();
      try {
        await ok.query('BEGIN');
        await requireFencedWrite(ok, r, 11, 'node-next');
        await ok.query('INSERT INTO job_fence_probe (k, v) VALUES ($1, $2)', [`${P}-ok`, 'written']);
        await ok.query('COMMIT');
      } finally { ok.release(); }
      expect((await q('SELECT v FROM job_fence_probe WHERE k = $1', [`${P}-ok`]))[0]).toEqual({ v: 'written' });
      expect(await q('SELECT v FROM job_fence_probe WHERE k = $1', [`${P}-stale`])).toEqual([]);
    } finally { await q('DROP TABLE IF EXISTS job_fence_probe'); }
  });

  it('a stale owner that races a newer one is serialised behind it and then refused', async () => {
    const r = res('race');
    expect(await acceptFencedWrite(db._pool, r, 1, 'node-old')).toBe(true);
    const newer = await db._pool.connect();
    try {
      await newer.query('BEGIN');
      expect(await acceptFencedWrite(newer, r, 2, 'node-new')).toBe(true);    // holds the row lock
      let settled = false;
      const stale = acceptFencedWrite(db._pool, r, 1, 'node-old').then((v) => { settled = true; return v; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);                                            // blocked, not racing past
      await newer.query('COMMIT');
      expect(await stale).toBe(false);                                        // refused once the newer commit is visible
    } finally { newer.release(); }
    expect(await row(r)).toEqual({ token: 2, owner: 'node-new' });
  });

  it('concurrent owners with distinct tokens always end on the highest token', async () => {
    const r = res('many');
    const attempts = Array.from({ length: 12 }, (_, i) => acceptFencedWrite(db._pool, r, i + 1, `node-${i + 1}`));
    const results = await Promise.all(attempts);
    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect((await row(r)).token).toBe(12);
  });
});
