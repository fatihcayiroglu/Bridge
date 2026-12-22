/**
 * P9 worker ownership: leases with fencing tokens.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P9-STATUS.md). No job or
 * socket handler uses this module. The Redis store has never run against a real
 * Redis; its scripts are specified in docs/p7-p10-offline/DEFERRED-VALIDATION.md.
 *
 * Why a lease alone is not enough: a worker can pause (GC, VM freeze, network
 * partition) past its lease expiry, a second worker takes over, and the first
 * resumes still believing it is the owner. A lock service cannot prevent that.
 * The protection is at the RESOURCE: every acquisition gets a strictly larger
 * token, the worker sends its token with each write, and the resource rejects a
 * token lower than one it has already accepted (`FencingGuard`).
 *
 * Limits that remain, stated plainly:
 *   - A Redis failover with asynchronous replication can lose the newest token
 *     counter or lease. Two owners can then hold a lease at once, and a token can
 *     repeat. The fencing check at the resource must therefore be durable in the
 *     resource itself (for PostgreSQL: a column compared inside the same
 *     transaction as the write), not in Redis.
 *   - This is not a consensus lock and makes no linearizability claim.
 */

export interface Lease {
  resource: string;
  owner: string;
  /** Strictly increasing per resource across acquisitions. */
  token: number;
  /** Store-clock time at which the lease lapses unless renewed. */
  expiresAt: number;
}

export interface LeaseStore {
  /** Returns a lease, or null when another owner holds an unexpired one. */
  acquire(resource: string, owner: string, ttlMs: number): Promise<Lease | null>;
  /** Extends the lease only if this exact (owner, token) still holds it. */
  renew(lease: Lease, ttlMs: number): Promise<Lease | null>;
  /** Releases only this exact (owner, token); a lost lease is left untouched. */
  release(lease: Lease): Promise<boolean>;
  /**
   * Raises (never lowers) the token counter to at least `floor`, so the next acquisition is newer than a
   * durable fence. Used after a Redis failover rolled the counter back below what PostgreSQL accepted.
   */
  raiseTokenFloor?(resource: string, floor: number): Promise<number>;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

function validate(resource: string, owner: string, ttlMs: number): void {
  if (typeof resource !== 'string' || !NAME.test(resource)) throw new TypeError('Invalid lease resource');
  if (typeof owner !== 'string' || !NAME.test(owner)) throw new TypeError('Invalid lease owner');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('Invalid lease ttl');
}

/** Single-process store: the single-node deployment and the reference for tests. */
export class MemoryLeaseStore implements LeaseStore {
  private readonly held = new Map<string, Lease>();
  private readonly counters = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  async acquire(resource: string, owner: string, ttlMs: number): Promise<Lease | null> {
    validate(resource, owner, ttlMs);
    const now = this.now();
    const current = this.held.get(resource);
    if (current && current.expiresAt > now) return null;
    const token = (this.counters.get(resource) ?? 0) + 1;
    this.counters.set(resource, token);
    const lease: Lease = { resource, owner, token, expiresAt: now + ttlMs };
    this.held.set(resource, lease);
    return { ...lease };
  }

  async renew(lease: Lease, ttlMs: number): Promise<Lease | null> {
    validate(lease.resource, lease.owner, ttlMs);
    const now = this.now();
    const current = this.held.get(lease.resource);
    if (!current || current.owner !== lease.owner || current.token !== lease.token || current.expiresAt <= now) return null;
    current.expiresAt = now + ttlMs;
    return { ...current };
  }

  async raiseTokenFloor(resource: string, floor: number): Promise<number> {
    validate(resource, 'floor', 1);
    if (!Number.isSafeInteger(floor) || floor < 0) throw new TypeError('Invalid token floor');
    const next = Math.max(this.counters.get(resource) ?? 0, floor);
    this.counters.set(resource, next);
    return next;
  }

  async release(lease: Lease): Promise<boolean> {
    const current = this.held.get(lease.resource);
    if (!current || current.owner !== lease.owner || current.token !== lease.token) return false;
    this.held.delete(lease.resource);
    return true;
  }
}

/**
 * Minimal Redis surface: one atomic script evaluation. Injected so this module
 * does not depend on a client library or on a live connection.
 */
export type RedisEval = (script: string, keys: readonly string[], args: readonly string[]) => Promise<unknown>;

/** KEYS[1] lease key, KEYS[2] token counter. ARGV[1] owner, ARGV[2] ttl ms. Returns the token, or 0 when held. */
export const ACQUIRE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local token = redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. token, 'PX', ARGV[2])
return token`;

/** KEYS[1] lease key. ARGV[1] "owner|token", ARGV[2] ttl ms. Returns 1 when extended. */
export const RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`;

/** KEYS[1] lease key. ARGV[1] "owner|token". Returns 1 when deleted. */
export const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

/** KEYS[1] token counter. ARGV[1] floor. Raises the counter to the floor, never lowers it. Returns the counter. */
export const RAISE_FLOOR_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local floor = tonumber(ARGV[1])
if current < floor then redis.call('SET', KEYS[1], floor) return floor end
return current`;

export interface RedisLeaseStoreOptions {
  /** Prefix for both keys, for example a `regionKey(...)` namespace. */
  keyPrefix: string;
  /** Local clock, used only to report `expiresAt`; Redis enforces the real expiry. */
  now?: () => number;
}

/**
 * Redis-backed store. The token counter key has no expiry: deleting it would let
 * tokens restart from 1 and defeat fencing.
 */
export class RedisLeaseStore implements LeaseStore {
  private readonly now: () => number;

  constructor(private readonly evalScript: RedisEval, private readonly options: RedisLeaseStoreOptions) {
    if (typeof options.keyPrefix !== 'string' || options.keyPrefix.length === 0) throw new TypeError('Invalid lease key prefix');
    this.now = options.now ?? Date.now;
  }

  private leaseKey(resource: string): string {
    return `${this.options.keyPrefix}lease:${resource}`;
  }

  private tokenKey(resource: string): string {
    return `${this.options.keyPrefix}lease-token:${resource}`;
  }

  async acquire(resource: string, owner: string, ttlMs: number): Promise<Lease | null> {
    validate(resource, owner, ttlMs);
    const requestedAt = this.now();
    const reply = await this.evalScript(ACQUIRE_SCRIPT, [this.leaseKey(resource), this.tokenKey(resource)], [owner, String(ttlMs)]);
    // Fail closed on any reply that is not a positive safe integer: an
    // unparseable token must never be treated as ownership.
    if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0) throw new Error('Unexpected lease acquire reply');
    if (reply === 0) return null;
    // `requestedAt` (before the round trip) keeps the reported expiry conservative.
    return { resource, owner, token: reply, expiresAt: requestedAt + ttlMs };
  }

  async raiseTokenFloor(resource: string, floor: number): Promise<number> {
    validate(resource, 'floor', 1);
    if (!Number.isSafeInteger(floor) || floor < 0) throw new TypeError('Invalid token floor');
    const reply = await this.evalScript(RAISE_FLOOR_SCRIPT, [this.tokenKey(resource)], [String(floor)]);
    const value = typeof reply === 'number' ? reply : Number(reply);
    if (!Number.isSafeInteger(value) || value < floor) throw new Error('Unexpected token floor reply');
    return value;
  }

  async renew(lease: Lease, ttlMs: number): Promise<Lease | null> {
    validate(lease.resource, lease.owner, ttlMs);
    const requestedAt = this.now();
    const reply = await this.evalScript(RENEW_SCRIPT, [this.leaseKey(lease.resource)], [`${lease.owner}|${lease.token}`, String(ttlMs)]);
    if (reply !== 1) return null;
    return { ...lease, expiresAt: requestedAt + ttlMs };
  }

  async release(lease: Lease): Promise<boolean> {
    validate(lease.resource, lease.owner, 1);
    const reply = await this.evalScript(RELEASE_SCRIPT, [this.leaseKey(lease.resource)], [`${lease.owner}|${lease.token}`]);
    return reply === 1;
  }
}

/**
 * The check a protected resource applies to every write. In production the
 * highest accepted token must live in the resource's own durable storage; this
 * in-memory form documents the rule and serves single-process resources.
 */
export class FencingGuard {
  private highest = 0;

  /** Accepts a token equal to or above the highest seen; rejects a stale one. */
  accept(token: number): boolean {
    if (!Number.isSafeInteger(token) || token < 1) return false;
    if (token < this.highest) return false;
    this.highest = token;
    return true;
  }

  highestAccepted(): number {
    return this.highest;
  }
}
