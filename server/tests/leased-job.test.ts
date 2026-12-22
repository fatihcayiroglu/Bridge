// P9-D: runLeased / runScheduledJob over fencedLease. Unit level (MemoryLeaseStore + a hand-made failing store).
import { MemoryLeaseStore, type Lease, type LeaseStore } from '../lib/fencedLease';
import { jobLeaseOwner, jobLeasesEnabled, runLeased, runScheduledJob, resetJobLeaseMemoryStore } from '../lib/leasedJob';

const base = { resource: 'job:test', ttlMs: 60_000 };

describe('runLeased', () => {
  it('runs the task, passes the token, and releases afterwards', async () => {
    const store = new MemoryLeaseStore();
    const r = await runLeased({ ...base, store, owner: 'a' }, async ({ lease }) => lease.token);
    expect(r).toEqual({ ran: true, value: 1, leaseLost: false, token: 1 });
    // released: the next owner gets the next, strictly larger token
    expect(await store.acquire('job:test', 'b', 1000)).toMatchObject({ token: 2 });
  });

  it('a second owner is refused while the first runs (held), and the task never starts', async () => {
    const store = new MemoryLeaseStore();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const first = runLeased({ ...base, store, owner: 'a' }, async () => { await gate; return 'a'; });
    await new Promise((r) => setImmediate(r));
    const task = jest.fn(async () => 'b');
    expect(await runLeased({ ...base, store, owner: 'b' }, task)).toEqual({ ran: false, reason: 'held' });
    expect(task).not.toHaveBeenCalled();
    release();
    expect((await first).ran).toBe(true);
  });

  it('releases the lease even when the task throws, and rethrows', async () => {
    const store = new MemoryLeaseStore();
    await expect(runLeased({ ...base, store, owner: 'a' }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await store.acquire('job:test', 'b', 1000)).not.toBeNull();
  });

  it('fails closed when acquire throws: the task does not run', async () => {
    const store: LeaseStore = {
      acquire: async () => { throw new Error('redis down'); },
      renew: async () => null, release: async () => false,
    };
    const task = jest.fn(async () => 1);
    expect(await runLeased({ ...base, store, owner: 'a' }, task)).toEqual({ ran: false, reason: 'store_error' });
    expect(task).not.toHaveBeenCalled();
  });

  it('marks the lease lost when a renewal returns null, and reports it', async () => {
    const lease: Lease = { resource: 'job:test', owner: 'a', token: 7, expiresAt: Date.now() + 10 };
    const store: LeaseStore = { acquire: async () => lease, renew: async () => null, release: async () => true };
    const r = await runLeased({ ...base, store, owner: 'a', ttlMs: 30, renewEveryMs: 5 }, async (ctx) => {
      await new Promise((res) => setTimeout(res, 60));
      return ctx.isLeaseLost();
    });
    expect(r).toEqual({ ran: true, value: true, leaseLost: true, token: 7 });
  });

  it('a renewal that throws also counts as lost; a swallowed release error does not fail the run', async () => {
    const lease: Lease = { resource: 'job:test', owner: 'a', token: 1, expiresAt: 0 };
    const store: LeaseStore = {
      acquire: async () => lease,
      renew: async () => { throw new Error('net'); },
      release: async () => { throw new Error('net'); },
    };
    const r = await runLeased({ ...base, store, owner: 'a', ttlMs: 30, renewEveryMs: 5 }, async () => {
      await new Promise((res) => setTimeout(res, 40));
      return 'done';
    });
    expect(r).toMatchObject({ ran: true, value: 'done', leaseLost: true });
  });

  it('a successful renewal keeps the lease (not lost)', async () => {
    const store = new MemoryLeaseStore();
    const r = await runLeased({ ...base, store, owner: 'a', ttlMs: 200, renewEveryMs: 10 }, async (ctx) => {
      await new Promise((res) => setTimeout(res, 50));
      return ctx.isLeaseLost();
    });
    expect(r).toMatchObject({ ran: true, value: false, leaseLost: false });
  });
});

describe('flag, owner name, scheduled entry', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; resetJobLeaseMemoryStore(); });

  it('is off unless BRIDGE_JOB_LEASES is 1 or true', () => {
    expect(jobLeasesEnabled({})).toBe(false);
    expect(jobLeasesEnabled({ BRIDGE_JOB_LEASES: '0' })).toBe(false);
    expect(jobLeasesEnabled({ BRIDGE_JOB_LEASES: 'yes' })).toBe(false);
    expect(jobLeasesEnabled({ BRIDGE_JOB_LEASES: '1' })).toBe(true);
    expect(jobLeasesEnabled({ BRIDGE_JOB_LEASES: ' TRUE ' })).toBe(true);
  });

  it('turns any INSTANCE_ID into a valid lease owner name', () => {
    expect(jobLeaseOwner({ INSTANCE_ID: 'node A/1' })).toBe('node_A_1');
    expect(jobLeaseOwner({ INSTANCE_ID: '--x' })).toBe('x');
    expect(jobLeaseOwner({ INSTANCE_ID: '---' })).toMatch(/^node-\d+$/);
    expect(jobLeaseOwner({})).toMatch(/^node-\d+$/);
    expect(jobLeaseOwner({ INSTANCE_ID: 'a'.repeat(300) })).toHaveLength(100);
  });

  it('flag off: the body runs directly and no lease is taken', async () => {
    delete process.env.BRIDGE_JOB_LEASES;
    const body = jest.fn(async () => {});
    expect(await runScheduledJob('job:t', 1000, body)).toBe(true);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it('flag on, no Redis: runs under the process-local lease, and a concurrent tick is skipped', async () => {
    process.env.BRIDGE_JOB_LEASES = '1';
    delete process.env.REDIS_URL;
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const slow = runScheduledJob('job:t', 60_000, async () => { await gate; });
    await new Promise((r) => setTimeout(r, 20));
    const second = jest.fn(async () => {});
    expect(await runScheduledJob('job:t', 60_000, second)).toBe(false);
    expect(second).not.toHaveBeenCalled();
    release();
    expect(await slow).toBe(true);
    expect(await runScheduledJob('job:t', 60_000, second)).toBe(true);
  });
});
