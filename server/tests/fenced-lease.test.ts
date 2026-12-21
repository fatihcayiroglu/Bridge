// P9 leases with fencing tokens. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). The Redis store is exercised against
// a scripted evaluator only; real-Redis behaviour is NOT covered here.
import {
  ACQUIRE_SCRIPT,
  FencingGuard,
  MemoryLeaseStore,
  RELEASE_SCRIPT,
  RENEW_SCRIPT,
  RedisLeaseStore,
  type Lease,
} from '../lib/fencedLease';

describe('MemoryLeaseStore', () => {
  function make() {
    const clock = { now: 1_000 };
    return { clock, store: new MemoryLeaseStore(() => clock.now) };
  }

  it('grants one owner at a time and issues strictly increasing tokens', async () => {
    const { clock, store } = make();
    const first = await store.acquire('job:expiry', 'worker-a', 100);
    expect(first).toEqual({ resource: 'job:expiry', owner: 'worker-a', token: 1, expiresAt: 1_100 });
    expect(await store.acquire('job:expiry', 'worker-b', 100)).toBeNull();

    clock.now = 1_100; // expiry is exclusive: the lease is free at expiresAt
    const second = await store.acquire('job:expiry', 'worker-b', 100);
    expect(second).toMatchObject({ owner: 'worker-b', token: 2 });
    expect((await store.acquire('other', 'worker-a', 100))?.token).toBe(1);
  });

  it('renews only the current holder and never an expired or superseded lease', async () => {
    const { clock, store } = make();
    const lease = await store.acquire('r', 'a', 100) as Lease;
    clock.now = 1_050;
    expect(await store.renew(lease, 100)).toMatchObject({ token: 1, expiresAt: 1_150 });
    expect(await store.renew({ ...lease, owner: 'b' }, 100)).toBeNull();
    expect(await store.renew({ ...lease, token: 9 }, 100)).toBeNull();

    clock.now = 1_150;
    expect(await store.renew(lease, 100)).toBeNull();
    const next = await store.acquire('r', 'b', 100) as Lease;
    expect(await store.renew(lease, 100)).toBeNull();
    expect(await store.renew(next, 100)).toMatchObject({ owner: 'b', token: 2 });
  });

  it('release frees the resource for the holder only; the token never goes back', async () => {
    const { store } = make();
    const lease = await store.acquire('r', 'a', 100) as Lease;
    expect(await store.release({ ...lease, owner: 'b' })).toBe(false);
    expect(await store.release({ ...lease, token: 2 })).toBe(false);
    expect(await store.release(lease)).toBe(true);
    expect(await store.release(lease)).toBe(false);
    expect((await store.acquire('r', 'b', 100))?.token).toBe(2);
  });

  it('returns copies, so a caller cannot extend its own lease by mutation', async () => {
    const { clock, store } = make();
    const lease = await store.acquire('r', 'a', 100) as Lease;
    lease.expiresAt = Number.MAX_SAFE_INTEGER;
    clock.now = 1_100;
    expect(await store.acquire('r', 'b', 100)).not.toBeNull();
  });

  it.each([
    ['', 'a', 100, 'Invalid lease resource'],
    ['r|x', 'a', 100, 'Invalid lease resource'],
    ['r', 'a|1', 100, 'Invalid lease owner'],
    ['r', '', 100, 'Invalid lease owner'],
    ['r', 'a', 0, 'Invalid lease ttl'],
    ['r', 'a', 1.5, 'Invalid lease ttl'],
  ])('rejects invalid input (%p, %p, %p)', async (resource, owner, ttl, message) => {
    await expect(new MemoryLeaseStore().acquire(resource, owner, ttl)).rejects.toThrow(message);
  });
});

describe('RedisLeaseStore (scripted evaluator)', () => {
  function make(replies: unknown[]) {
    const calls: Array<{ script: string; keys: readonly string[]; args: readonly string[] }> = [];
    const store = new RedisLeaseStore(async (script, keys, args) => {
      calls.push({ script, keys, args });
      return replies.shift();
    }, { keyPrefix: 'r:eu:', now: () => 5_000 });
    return { calls, store };
  }

  it('acquire sends the lease and counter keys and returns the issued token', async () => {
    const { calls, store } = make([7]);
    expect(await store.acquire('job', 'worker-a', 250)).toEqual({ resource: 'job', owner: 'worker-a', token: 7, expiresAt: 5_250 });
    expect(calls).toEqual([{ script: ACQUIRE_SCRIPT, keys: ['r:eu:lease:job', 'r:eu:lease-token:job'], args: ['worker-a', '250'] }]);
  });

  it('acquire returns null when the lease is held', async () => {
    expect(await make([0]).store.acquire('job', 'worker-a', 250)).toBeNull();
  });

  it.each([[undefined], [null], ['7'], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 2]])(
    'acquire fails closed on an unexpected reply %p',
    async (reply) => {
      await expect(make([reply]).store.acquire('job', 'worker-a', 250)).rejects.toThrow('Unexpected lease acquire reply');
    },
  );

  it('renew and release compare the exact owner|token value', async () => {
    const lease: Lease = { resource: 'job', owner: 'worker-a', token: 7, expiresAt: 0 };
    const { calls, store } = make([1, 0, 1, 0]);
    expect(await store.renew(lease, 300)).toEqual({ ...lease, expiresAt: 5_300 });
    expect(await store.renew(lease, 300)).toBeNull();
    expect(await store.release(lease)).toBe(true);
    expect(await store.release(lease)).toBe(false);
    expect(calls[0]).toEqual({ script: RENEW_SCRIPT, keys: ['r:eu:lease:job'], args: ['worker-a|7', '300'] });
    expect(calls[2]).toEqual({ script: RELEASE_SCRIPT, keys: ['r:eu:lease:job'], args: ['worker-a|7'] });
  });

  it('propagates evaluator errors instead of assuming ownership', async () => {
    const store = new RedisLeaseStore(async () => { throw new Error('redis down'); }, { keyPrefix: 'p:' });
    await expect(store.acquire('job', 'a', 100)).rejects.toThrow('redis down');
    await expect(store.renew({ resource: 'job', owner: 'a', token: 1, expiresAt: 0 }, 100)).rejects.toThrow('redis down');
  });

  it('requires a key prefix', () => {
    expect(() => new RedisLeaseStore(async () => 0, { keyPrefix: '' })).toThrow('Invalid lease key prefix');
  });

  it('the scripts keep the token counter out of the expiring key', () => {
    expect(ACQUIRE_SCRIPT).toContain("redis.call('INCR', KEYS[2])");
    expect(ACQUIRE_SCRIPT).toContain("'PX', ARGV[2]");
    expect(RENEW_SCRIPT).not.toContain('KEYS[2]');
    expect(RELEASE_SCRIPT).not.toContain('KEYS[2]');
  });
});

describe('FencingGuard', () => {
  it('rejects a stale token after a newer one was accepted', () => {
    const guard = new FencingGuard();
    expect(guard.accept(1)).toBe(true);
    expect(guard.accept(1)).toBe(true); // the same holder writes repeatedly
    expect(guard.accept(3)).toBe(true);
    expect(guard.accept(2)).toBe(false);
    expect(guard.accept(1)).toBe(false);
    expect(guard.highestAccepted()).toBe(3);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects the invalid token %p', (token) => {
    const guard = new FencingGuard();
    expect(guard.accept(token)).toBe(false);
    expect(guard.highestAccepted()).toBe(0);
  });

  it('with a memory store: a paused first owner is fenced out after takeover', async () => {
    const clock = { now: 0 };
    const store = new MemoryLeaseStore(() => clock.now);
    const guard = new FencingGuard();
    const paused = await store.acquire('r', 'a', 100) as Lease;
    clock.now = 100;
    const successor = await store.acquire('r', 'b', 100) as Lease;
    expect(guard.accept(successor.token)).toBe(true);
    expect(guard.accept(paused.token)).toBe(false);
  });
});
