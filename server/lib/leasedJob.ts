/**
 * P9-D: run a periodic job on one node at a time, using a fenced lease.
 *
 * Opt-in. `BRIDGE_JOB_LEASES=1` turns it on; without it every job runs exactly
 * as before. When it is on and Redis is configured, the lease lives in Redis
 * (RedisLeaseStore over the authoritative Lua primitive); with no Redis URL it
 * is a process-local MemoryLeaseStore, which is correct for a single node.
 *
 * Fail closed: when the lease cannot be obtained (held elsewhere, or the store
 * errors) the job is skipped for this tick. A skipped tick is repaired by the
 * next one; two nodes running the same sweep at once is not.
 *
 * What this does NOT give: a lease cannot stop a paused owner from finishing
 * after its lease lapsed (see fencedLease.ts). `isLeaseLost()` lets a task stop
 * early, and the token is passed so a task that writes to a resource can apply a
 * fencing check there. Jobs whose writes are idempotent (the upload sweep) use
 * the lease only to avoid duplicate concurrent work.
 */
import { MemoryLeaseStore, RedisLeaseStore, type Lease, type LeaseStore } from './fencedLease';
import logger from './logger';
import { cache } from './redisAdapter';

export interface LeasedJobContext {
  lease: Lease;
  /** True once a renewal failed or returned no lease. */
  isLeaseLost(): boolean;
}

export type LeasedRun<T> =
  | { ran: true; value: T; leaseLost: boolean; token: number }
  | { ran: false; reason: 'held' | 'store_error' };

export interface LeasedJobOptions {
  store: LeaseStore;
  resource: string;
  owner: string;
  ttlMs: number;
  /** Renewal period; defaults to a third of the ttl. */
  renewEveryMs?: number;
}

export async function runLeased<T>(
  options: LeasedJobOptions,
  task: (ctx: LeasedJobContext) => Promise<T>,
): Promise<LeasedRun<T>> {
  const { store, resource, owner, ttlMs } = options;
  let lease: Lease | null;
  try {
    lease = await store.acquire(resource, owner, ttlMs);
  } catch (err) {
    logger.warn({ err, resource, event: 'job_lease.acquire_failed' }, '[job-lease] acquire failed; job skipped this tick');
    return { ran: false, reason: 'store_error' };
  }
  if (!lease) return { ran: false, reason: 'held' };

  let current = lease;
  let lost = false;
  let renewing = false;
  const every = Math.max(1, options.renewEveryMs ?? Math.floor(ttlMs / 3));
  const timer = setInterval(() => {
    if (renewing || lost) return;
    renewing = true;
    store.renew(current, ttlMs).then(
      (next) => { if (next) current = next; else lost = true; },
      () => { lost = true; },
    ).finally(() => { renewing = false; });
  }, every);
  timer.unref?.();

  try {
    const value = await task({ lease, isLeaseLost: () => lost });
    return { ran: true, value, leaseLost: lost, token: lease.token };
  } finally {
    clearInterval(timer);
    try { await store.release(current); } catch { /* the ttl frees it */ }
  }
}

export function jobLeasesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.BRIDGE_JOB_LEASES ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** Lease owner names must match the lease-name grammar; INSTANCE_ID need not. */
export function jobLeaseOwner(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.INSTANCE_ID || `node-${process.pid}`;
  const cleaned = raw.replace(/[^A-Za-z0-9:._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100);
  return cleaned || `node-${process.pid}`;
}

let memoryStore: MemoryLeaseStore | null = null;

/** Redis-backed when REDIS_URL is set, otherwise a process-local store. */
export async function getJobLeaseStore(env: NodeJS.ProcessEnv = process.env): Promise<LeaseStore> {
  if (env.REDIS_URL) {
    return new RedisLeaseStore(
      (script, keys, args) => cache.luaEvalAuthoritative(script, [...keys], [...args]),
      { keyPrefix: 'job:' },
    );
  }
  memoryStore ??= new MemoryLeaseStore();
  return memoryStore;
}

/**
 * Entry point for scheduled jobs: lease off -> run directly; on -> run only if
 * this node wins the lease. Returns whether the job body ran.
 */
export async function runScheduledJob(
  resource: string,
  ttlMs: number,
  body: (ctx?: LeasedJobContext) => Promise<void>,
  owner: string = jobLeaseOwner(),
): Promise<boolean> {
  if (!jobLeasesEnabled()) { await body(); return true; }
  const result = await runLeased(
    { store: await getJobLeaseStore(), resource, owner, ttlMs },
    (ctx) => body(ctx),
  );
  if (!result.ran) {
    logger.info({ resource, reason: result.reason, event: 'job_lease.skipped' }, '[job-lease] another node owns this job; skipped');
    return false;
  }
  if (result.leaseLost) logger.warn({ resource, token: result.token, event: 'job_lease.lost' }, '[job-lease] lease lapsed while the job ran');
  return true;
}

/**
 * After PostgreSQL refused a writer because Redis handed out a token at or below the durable fence (a failover
 * that lost the counter), raise the counter past the fence so the next lease is accepted. Raise-only.
 */
export async function raiseJobTokenFloor(resource: string, floor: number): Promise<number | null> {
  const store = await getJobLeaseStore();
  return store.raiseTokenFloor ? store.raiseTokenFloor(resource, floor) : null;
}

/** Test seam. */
export function resetJobLeaseMemoryStore(): void { memoryStore = null; }
