// raiseJobTokenFloor on the process-local store (no REDIS_URL): raise-only, next lease is newer.
import { getJobLeaseStore, raiseJobTokenFloor, resetJobLeaseMemoryStore } from '../lib/leasedJob';

describe('raiseJobTokenFloor', () => {
  const saved = process.env.REDIS_URL;
  beforeEach(() => { delete process.env.REDIS_URL; resetJobLeaseMemoryStore(); });
  afterAll(() => { if (saved !== undefined) process.env.REDIS_URL = saved; });

  it('raises the counter of the store the jobs use', async () => {
    expect(await raiseJobTokenFloor('job:repair', 10)).toBe(10);
    expect(await raiseJobTokenFloor('job:repair', 3)).toBe(10);
    const store = await getJobLeaseStore();
    expect((await store.acquire('job:repair', 'n', 1000))!.token).toBe(11);
  });

  it('returns null for a store that cannot raise its floor', async () => {
    const leased = await import('../lib/leasedJob');
    const store = await leased.getJobLeaseStore();
    const original = store.raiseTokenFloor;
    (store as { raiseTokenFloor?: unknown }).raiseTokenFloor = undefined;
    try { expect(await raiseJobTokenFloor('job:x', 1)).toBeNull(); }
    finally { (store as { raiseTokenFloor?: unknown }).raiseTokenFloor = original; }
  });
});
