/**
 * P9 resilience primitives: bounded backoff, a retry budget and a circuit breaker.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P9-STATUS.md). Used by
 * `lib/outboundBreaker.ts` (GIF provider calls) only when
 * `BRIDGE_OUTBOUND_BREAKER=1`, and by `lib/queueDelivery.ts`. Off by default.
 * Putting any further dependency behind a breaker is a separate, reviewed change
 * with its own failure-injection evidence.
 *
 * Design rules:
 *   - No timers and no global state: time and randomness are injected, so every
 *     transition is deterministic under test.
 *   - A breaker never hides the reason for a refusal: callers get a typed error
 *     and decide between degraded service and failure. It never fabricates a
 *     successful result.
 *   - Retries are bounded twice: per call (attempt count) and per dependency
 *     (the budget), so a failing dependency cannot be amplified into a retry storm.
 */

export interface BackoffOptions {
  /** Delay before the first retry. */
  baseMs: number;
  /** Upper bound for a single delay. */
  maxMs: number;
  /** 0 = no jitter, 1 = full jitter (delay drawn from [0, computed]). */
  jitter?: number;
  /** Injected random source in [0, 1). */
  random?: () => number;
}

function requireFiniteNonNegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`Invalid ${label}`);
}

/**
 * Exponential backoff for the given 1-based attempt, capped at `maxMs`.
 * With jitter j the result lies in [(1 - j) * d, d], where d is the capped delay.
 */
export function computeBackoffMs(attempt: number, options: BackoffOptions): number {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('Invalid backoff attempt');
  requireFiniteNonNegative(options.baseMs, 'backoff baseMs');
  requireFiniteNonNegative(options.maxMs, 'backoff maxMs');
  const jitter = options.jitter ?? 0;
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new TypeError('Invalid backoff jitter');

  // 2 ** 52 already exceeds any sane delay; the clamp avoids Infinity for large attempts.
  const exponent = Math.min(attempt - 1, 52);
  const capped = Math.min(options.maxMs, options.baseMs * 2 ** exponent);
  if (jitter === 0) return capped;
  const random = (options.random ?? Math.random)();
  if (!Number.isFinite(random) || random < 0 || random >= 1) throw new TypeError('Invalid backoff random source');
  return capped * (1 - jitter) + capped * jitter * random;
}

export interface RetryBudgetOptions {
  /** Retries allowed per recorded first attempt (for example 0.1 = 10 %). */
  ratio: number;
  /** Retries always available per window, so a quiet dependency can still be retried. */
  minRetriesPerWindow: number;
  /** Length of the accounting window. */
  windowMs: number;
  now?: () => number;
}

/**
 * Dependency-wide retry budget over a fixed window.
 * `recordAttempt()` is called once per original call; `tryConsumeRetry()` once per retry.
 */
export class RetryBudget {
  private readonly ratio: number;
  private readonly minRetries: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private windowStart: number;
  private attempts = 0;
  private retries = 0;

  constructor(options: RetryBudgetOptions) {
    if (!Number.isFinite(options.ratio) || options.ratio < 0 || options.ratio > 1) throw new TypeError('Invalid retry budget ratio');
    if (!Number.isSafeInteger(options.minRetriesPerWindow) || options.minRetriesPerWindow < 0) {
      throw new TypeError('Invalid retry budget minimum');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) throw new TypeError('Invalid retry budget window');
    this.ratio = options.ratio;
    this.minRetries = options.minRetriesPerWindow;
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
    this.windowStart = this.now();
  }

  private roll(): void {
    const now = this.now();
    // A clock that moves backwards starts a fresh window instead of freezing the budget.
    if (now - this.windowStart >= this.windowMs || now < this.windowStart) {
      this.windowStart = now;
      this.attempts = 0;
      this.retries = 0;
    }
  }

  recordAttempt(): void {
    this.roll();
    this.attempts += 1;
  }

  /** True when a retry may be sent; the retry is then counted against the budget. */
  tryConsumeRetry(): boolean {
    this.roll();
    const allowed = this.minRetries + Math.floor(this.attempts * this.ratio);
    if (this.retries >= allowed) return false;
    this.retries += 1;
    return true;
  }

  snapshot(): { attempts: number; retries: number; allowed: number } {
    this.roll();
    return {
      attempts: this.attempts,
      retries: this.retries,
      allowed: this.minRetries + Math.floor(this.attempts * this.ratio),
    };
  }
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Name used in errors and snapshots; never a secret or a user identifier. */
  name: string;
  /** Consecutive failures that open a closed circuit. */
  failureThreshold: number;
  /** First open interval; doubles on every failed probe up to `maxOpenMs`. */
  openMs: number;
  maxOpenMs: number;
  /** Concurrent probes allowed while half-open. */
  halfOpenMaxProbes?: number;
  /** Returns false for errors that must not count (for example a caller's 4xx). */
  isFailure?: (error: unknown) => boolean;
  now?: () => number;
}

export class CircuitOpenError extends Error {
  readonly code = 'CIRCUIT_OPEN';
  constructor(readonly circuit: string, readonly retryAfterMs: number) {
    super(`Circuit "${circuit}" is open`);
    this.name = 'CircuitOpenError';
  }
}

export interface CircuitSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  /** Number of consecutive open periods; drives the open interval. */
  openCount: number;
  /** Milliseconds until the next probe is admitted; 0 unless open. */
  retryAfterMs: number;
}

export class CircuitBreaker {
  private readonly options: Required<Omit<CircuitBreakerOptions, 'isFailure' | 'now'>>;
  private readonly isFailure: (error: unknown) => boolean;
  private readonly now: () => number;
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openCount = 0;
  private openedAt = 0;
  private probesInFlight = 0;

  constructor(options: CircuitBreakerOptions) {
    if (!options.name || typeof options.name !== 'string') throw new TypeError('Invalid circuit name');
    if (!Number.isSafeInteger(options.failureThreshold) || options.failureThreshold < 1) {
      throw new TypeError('Invalid circuit failure threshold');
    }
    if (!Number.isFinite(options.openMs) || options.openMs <= 0) throw new TypeError('Invalid circuit open interval');
    if (!Number.isFinite(options.maxOpenMs) || options.maxOpenMs < options.openMs) {
      throw new TypeError('Invalid circuit maximum open interval');
    }
    const probes = options.halfOpenMaxProbes ?? 1;
    if (!Number.isSafeInteger(probes) || probes < 1) throw new TypeError('Invalid circuit probe limit');
    this.options = {
      name: options.name,
      failureThreshold: options.failureThreshold,
      openMs: options.openMs,
      maxOpenMs: options.maxOpenMs,
      halfOpenMaxProbes: probes,
    };
    this.isFailure = options.isFailure ?? (() => true);
    this.now = options.now ?? Date.now;
  }

  private currentOpenMs(): number {
    return computeBackoffMs(Math.max(1, this.openCount), { baseMs: this.options.openMs, maxMs: this.options.maxOpenMs });
  }

  private remainingOpenMs(): number {
    if (this.state !== 'open') return 0;
    const elapsed = this.now() - this.openedAt;
    // A clock that moved backwards keeps the circuit open for a full interval.
    if (elapsed < 0) return this.currentOpenMs();
    return Math.max(0, this.currentOpenMs() - elapsed);
  }

  private open(): void {
    this.state = 'open';
    this.openCount += 1;
    this.openedAt = this.now();
    this.probesInFlight = 0;
  }

  /**
   * Runs `operation` unless the circuit refuses it. A refusal throws
   * `CircuitOpenError`; the operation's own error is rethrown unchanged.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      const remaining = this.remainingOpenMs();
      if (remaining > 0) throw new CircuitOpenError(this.options.name, remaining);
      this.state = 'half-open';
      this.probesInFlight = 0;
    }
    const probing = this.state === 'half-open';
    if (probing) {
      if (this.probesInFlight >= this.options.halfOpenMaxProbes) {
        throw new CircuitOpenError(this.options.name, 0);
      }
      this.probesInFlight += 1;
    }

    try {
      const result = await operation();
      this.onSuccess(probing);
      return result;
    } catch (error) {
      if (this.isFailure(error)) this.onFailure(probing);
      else this.onSuccess(probing);
      throw error;
    }
  }

  private onSuccess(probing: boolean): void {
    if (probing) {
      // A probe that finishes after the circuit re-opened must not close it.
      if (this.state !== 'half-open') return;
      this.state = 'closed';
      this.openCount = 0;
      this.probesInFlight = 0;
    }
    if (this.state === 'closed') this.consecutiveFailures = 0;
  }

  private onFailure(probing: boolean): void {
    if (probing) {
      if (this.state === 'half-open') this.open();
      return;
    }
    if (this.state !== 'closed') return;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.consecutiveFailures = 0;
      this.open();
    }
  }

  snapshot(): CircuitSnapshot {
    return {
      name: this.options.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openCount: this.openCount,
      retryAfterMs: this.remainingOpenMs(),
    };
  }
}

export interface RetryOptions {
  /** Total attempts allowed for this call, including the first. */
  maxAttempts: number;
  backoff: BackoffOptions;
  /** Dependency-wide budget; a retry is sent only if the budget grants it. */
  budget?: RetryBudget;
  /** Returns false for errors that must not be retried (caller errors, refusals). Default: retry everything. */
  isRetryable?: (error: unknown) => boolean;
  /** Stops waiting and retrying. The operation's own cancellation is the caller's concern. */
  signal?: AbortSignal;
  /** Injected delay; defaults to a timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class RetryAbortedError extends Error {
  readonly code = 'RETRY_ABORTED';
  constructor() {
    super('Retry aborted');
    this.name = 'RetryAbortedError';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new RetryAbortedError()); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(new RetryAbortedError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs `operation` with bounded retries. It stops, and rethrows the LAST error
 * of the operation unchanged, when any bound is reached:
 *   - the attempt limit;
 *   - a non-retryable error (`isRetryable` false, or a `CircuitOpenError`: an open
 *     circuit must not be hammered by retries);
 *   - the dependency's retry budget refusing another retry.
 * An abort while waiting rejects with `RetryAbortedError`.
 *
 * Only safe for operations that are idempotent or carry an idempotency key:
 * a retry can repeat an effect whose first attempt succeeded but timed out.
 */
export async function retryWithBudget<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) throw new TypeError('Invalid retry attempt limit');
  const sleep = options.sleep ?? defaultSleep;
  const isRetryable = options.isRetryable ?? (() => true);
  options.budget?.recordAttempt();

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) throw new RetryAbortedError();
    try {
      return await operation(attempt);
    } catch (error) {
      const exhausted = attempt >= options.maxAttempts;
      if (exhausted || error instanceof CircuitOpenError || !isRetryable(error)) throw error;
      if (options.budget && !options.budget.tryConsumeRetry()) throw error;
      await sleep(computeBackoffMs(attempt, options.backoff), options.signal);
    }
  }
}
