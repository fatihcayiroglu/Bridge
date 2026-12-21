/**
 * P9 queue delivery contract: deduplication, bounded retry and dead-letter decisions.
 *
 * ActivityPub delivery reuses the terminal record shape. Each durable queue
 * owns its storage, claim semantics and retry schedule.
 *
 * Delivery model: AT-LEAST-ONCE. A broker or a regional failover can redeliver a
 * message, so a consumer must be idempotent. `DedupWindow` suppresses redeliveries
 * inside a bounded window; it is an optimisation, not an exactly-once guarantee:
 *   - it is bounded in size and time, so a very late duplicate passes;
 *   - the in-memory form is per process. Across processes or regions the same
 *     contract needs a shared store (`SET key NX PX ttl`) — and the handler's own
 *     effect must still be idempotent (a unique key or a compare-and-set).
 */
import { computeBackoffMs, type BackoffOptions } from './resilience';

export type FailureClass =
  /** Worth retrying: timeouts, 5xx, connection resets. */
  | 'transient'
  /** Will not succeed unchanged: 4xx, validation, unknown destination. */
  | 'permanent'
  /** The message itself cannot be processed (corrupt, unparseable, unsupported version). */
  | 'poison';

export interface RetryPolicy {
  /** Total delivery attempts allowed, including the first. */
  maxAttempts: number;
  backoff: BackoffOptions;
}

export type DeliveryAction =
  | { action: 'retry'; attempt: number; delayMs: number }
  | { action: 'dead-letter'; reason: 'attempts_exhausted' | 'permanent_failure' | 'poison_message' | 'invalid_state' };

/**
 * What to do after a failed delivery. `attemptsMade` is the number of attempts
 * already performed, including the one that just failed.
 *
 * Corrupt persisted attempt state is terminal (dead-letter), never a fresh start:
 * resetting it would turn a damaged row into an unbounded retry loop.
 */
export function nextDeliveryAction(attemptsMade: unknown, failure: FailureClass, policy: RetryPolicy): DeliveryAction {
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) throw new TypeError('Invalid retry policy');
  if (typeof attemptsMade !== 'number' || !Number.isSafeInteger(attemptsMade) || attemptsMade < 1) {
    return { action: 'dead-letter', reason: 'invalid_state' };
  }
  if (failure === 'poison') return { action: 'dead-letter', reason: 'poison_message' };
  if (failure === 'permanent') return { action: 'dead-letter', reason: 'permanent_failure' };
  if (attemptsMade >= policy.maxAttempts) return { action: 'dead-letter', reason: 'attempts_exhausted' };
  return { action: 'retry', attempt: attemptsMade + 1, delayMs: computeBackoffMs(attemptsMade, policy.backoff) };
}

/**
 * A dead-letter record. It carries identifiers and a classification, not the
 * payload: a dead-letter store must not become a second copy of user content.
 */
export interface DeadLetterRecord {
  queue: string;
  messageId: string;
  reason: Extract<DeliveryAction, { action: 'dead-letter' }>['reason'];
  attemptsMade: number | null;
  failedAt: number;
  /** Error class or code only; never an error message that may embed user data. */
  errorCode: string | null;
}

const IDENT = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function deadLetterRecord(input: {
  queue: string;
  messageId: string;
  reason: DeadLetterRecord['reason'];
  attemptsMade: unknown;
  failedAt: number;
  errorCode?: unknown;
}): DeadLetterRecord {
  if (!IDENT.test(input.queue)) throw new TypeError('Invalid queue name');
  if (!IDENT.test(input.messageId)) throw new TypeError('Invalid message id');
  const attempts = typeof input.attemptsMade === 'number' && Number.isSafeInteger(input.attemptsMade) && input.attemptsMade >= 0
    ? input.attemptsMade
    : null;
  const errorCode = typeof input.errorCode === 'string' && ERROR_CODE.test(input.errorCode) ? input.errorCode : null;
  return { queue: input.queue, messageId: input.messageId, reason: input.reason, attemptsMade: attempts, failedAt: input.failedAt, errorCode };
}

/** Deduplication key shared by every consumer of a queue: `dedup:{queue}:{messageId}`. */
export function deliveryDedupKey(queue: string, messageId: string): string {
  if (!IDENT.test(queue)) throw new TypeError('Invalid queue name');
  if (!IDENT.test(messageId)) throw new TypeError('Invalid message id');
  return `dedup:${queue}:${messageId}`;
}

export interface DedupWindowOptions {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}

/** Bounded, time-limited record of recently seen keys (per process). */
export class DedupWindow {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: DedupWindowOptions) {
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) throw new TypeError('Invalid dedup ttl');
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1) throw new TypeError('Invalid dedup capacity');
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries;
    this.now = options.now ?? Date.now;
  }

  /**
   * True the first time a key is seen inside the window; false for a duplicate.
   * A duplicate does not extend the window: a redelivery storm cannot keep a key
   * alive forever.
   */
  firstSeen(key: string): boolean {
    const now = this.now();
    const expiresAt = this.seen.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.seen.delete(key);
    if (this.seen.size >= this.maxEntries) this.evict(now);
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  private evict(now: number): void {
    for (const [key, expiresAt] of this.seen) if (expiresAt <= now) this.seen.delete(key);
    // Still full: drop the oldest insertions (Map preserves insertion order).
    for (const key of this.seen.keys()) {
      if (this.seen.size < this.maxEntries) break;
      this.seen.delete(key);
    }
  }

  size(): number {
    return this.seen.size;
  }
}
