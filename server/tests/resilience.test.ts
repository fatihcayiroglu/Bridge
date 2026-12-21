// P9 resilience primitives. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md); every transition uses an injected clock.
import {
  CircuitBreaker,
  CircuitOpenError,
  RetryBudget,
  computeBackoffMs,
} from '../lib/resilience';

describe('computeBackoffMs', () => {
  it('doubles from the base and caps at the maximum', () => {
    const options = { baseMs: 100, maxMs: 1000 };
    expect([1, 2, 3, 4, 5, 6].map((attempt) => computeBackoffMs(attempt, options))).toEqual([100, 200, 400, 800, 1000, 1000]);
    expect(computeBackoffMs(10_000, options)).toBe(1000);
  });

  it('applies jitter inside [(1 - j) * d, d]', () => {
    expect(computeBackoffMs(2, { baseMs: 100, maxMs: 1000, jitter: 1, random: () => 0 })).toBe(0);
    expect(computeBackoffMs(2, { baseMs: 100, maxMs: 1000, jitter: 0.5, random: () => 0 })).toBe(100);
    expect(computeBackoffMs(2, { baseMs: 100, maxMs: 1000, jitter: 0.5, random: () => 0.5 })).toBe(150);
  });

  it.each([
    [0, { baseMs: 1, maxMs: 1 }, 'Invalid backoff attempt'],
    [1.5, { baseMs: 1, maxMs: 1 }, 'Invalid backoff attempt'],
    [1, { baseMs: -1, maxMs: 1 }, 'Invalid backoff baseMs'],
    [1, { baseMs: 1, maxMs: Number.NaN }, 'Invalid backoff maxMs'],
    [1, { baseMs: 1, maxMs: 1, jitter: 2 }, 'Invalid backoff jitter'],
    [1, { baseMs: 1, maxMs: 1, jitter: 0.5, random: () => 1 }, 'Invalid backoff random source'],
  ])('rejects invalid input (attempt %p)', (attempt, options, message) => {
    expect(() => computeBackoffMs(attempt, options)).toThrow(message);
  });
});

describe('RetryBudget', () => {
  it('allows the minimum plus a ratio of recorded attempts, per window', () => {
    let now = 1_000;
    const budget = new RetryBudget({ ratio: 0.1, minRetriesPerWindow: 1, windowMs: 1_000, now: () => now });
    expect(budget.tryConsumeRetry()).toBe(true);
    expect(budget.tryConsumeRetry()).toBe(false);

    for (let i = 0; i < 20; i += 1) budget.recordAttempt();
    expect(budget.snapshot()).toEqual({ attempts: 20, retries: 1, allowed: 3 });
    expect(budget.tryConsumeRetry()).toBe(true);
    expect(budget.tryConsumeRetry()).toBe(true);
    expect(budget.tryConsumeRetry()).toBe(false);

    now += 1_000;
    expect(budget.snapshot()).toEqual({ attempts: 0, retries: 0, allowed: 1 });
    expect(budget.tryConsumeRetry()).toBe(true);
  });

  it('starts a fresh window when the clock moves backwards', () => {
    let now = 5_000;
    const budget = new RetryBudget({ ratio: 0, minRetriesPerWindow: 1, windowMs: 1_000, now: () => now });
    expect(budget.tryConsumeRetry()).toBe(true);
    expect(budget.tryConsumeRetry()).toBe(false);
    now = 4_000;
    expect(budget.tryConsumeRetry()).toBe(true);
  });

  it.each([
    [{ ratio: -0.1, minRetriesPerWindow: 0, windowMs: 1 }, 'Invalid retry budget ratio'],
    [{ ratio: 1.1, minRetriesPerWindow: 0, windowMs: 1 }, 'Invalid retry budget ratio'],
    [{ ratio: 0.1, minRetriesPerWindow: -1, windowMs: 1 }, 'Invalid retry budget minimum'],
    [{ ratio: 0.1, minRetriesPerWindow: 0, windowMs: 0 }, 'Invalid retry budget window'],
  ])('rejects invalid options %p', (options, message) => {
    expect(() => new RetryBudget(options)).toThrow(message);
  });
});

describe('CircuitBreaker', () => {
  const boom = new Error('dependency failed');
  const fail = async (): Promise<never> => { throw boom; };
  const ok = async (): Promise<string> => 'ok';

  function make(overrides: Partial<ConstructorParameters<typeof CircuitBreaker>[0]> = {}) {
    const clock = { now: 0 };
    const breaker = new CircuitBreaker({
      name: 'dep', failureThreshold: 2, openMs: 100, maxOpenMs: 400, now: () => clock.now, ...overrides,
    });
    return { breaker, clock };
  }

  it('opens after the threshold of consecutive failures and refuses calls with the remaining time', async () => {
    const { breaker, clock } = make();
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    expect(breaker.snapshot()).toMatchObject({ state: 'open', openCount: 1, retryAfterMs: 100 });

    clock.now = 40;
    const refusal = await breaker.execute(ok).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CircuitOpenError);
    expect(refusal).toMatchObject({ code: 'CIRCUIT_OPEN', circuit: 'dep', retryAfterMs: 60 });
  });

  it('a success resets the consecutive-failure count while closed', async () => {
    const { breaker } = make();
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    await expect(breaker.execute(ok)).resolves.toBe('ok');
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('half-open: a successful probe closes the circuit and resets the open interval', async () => {
    const { breaker, clock } = make();
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    clock.now = 100;
    await expect(breaker.execute(ok)).resolves.toBe('ok');
    expect(breaker.snapshot()).toEqual({ name: 'dep', state: 'closed', consecutiveFailures: 0, openCount: 0, retryAfterMs: 0 });
  });

  it('half-open: a failed probe re-opens with a doubled interval, capped at the maximum', async () => {
    const { breaker, clock } = make();
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    const expected = [200, 400, 400];
    for (const interval of expected) {
      clock.now += breaker.snapshot().retryAfterMs;
      await expect(breaker.execute(fail)).rejects.toBe(boom);
      expect(breaker.snapshot()).toMatchObject({ state: 'open', retryAfterMs: interval });
    }
  });

  it('half-open: admits only the configured number of concurrent probes', async () => {
    const { breaker, clock } = make();
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    clock.now = 100;
    let release: (value: string) => void = () => undefined;
    const probe = breaker.execute(() => new Promise<string>((resolve) => { release = resolve; }));
    await expect(breaker.execute(ok)).rejects.toMatchObject({ code: 'CIRCUIT_OPEN', retryAfterMs: 0 });
    release('probe');
    await expect(probe).resolves.toBe('probe');
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('a call admitted while closed that fails after the circuit opened does not re-open or extend it', async () => {
    const { breaker } = make({ failureThreshold: 1 });
    let rejectLate: (error: Error) => void = () => undefined;
    const late = breaker.execute(() => new Promise<string>((_resolve, reject) => { rejectLate = reject; }));
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    expect(breaker.snapshot()).toMatchObject({ state: 'open', openCount: 1 });
    rejectLate(boom);
    await expect(late).rejects.toBe(boom);
    expect(breaker.snapshot()).toMatchObject({ state: 'open', openCount: 1 });
  });

  it('errors excluded by isFailure are rethrown without counting', async () => {
    const callerError = Object.assign(new Error('bad request'), { status: 400 });
    const { breaker } = make({ failureThreshold: 1, isFailure: (error) => (error as { status?: number }).status !== 400 });
    await expect(breaker.execute(async () => { throw callerError; })).rejects.toBe(callerError);
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('keeps the circuit open for a full interval when the clock moves backwards', async () => {
    const { breaker, clock } = make({ failureThreshold: 1 });
    clock.now = 1_000;
    await expect(breaker.execute(fail)).rejects.toBe(boom);
    clock.now = 500;
    expect(breaker.snapshot().retryAfterMs).toBe(100);
  });

  it.each([
    [{ name: '' }, 'Invalid circuit name'],
    [{ failureThreshold: 0 }, 'Invalid circuit failure threshold'],
    [{ openMs: 0 }, 'Invalid circuit open interval'],
    [{ maxOpenMs: 50 }, 'Invalid circuit maximum open interval'],
    [{ halfOpenMaxProbes: 0 }, 'Invalid circuit probe limit'],
  ])('rejects invalid options %p', (overrides, message) => {
    expect(() => make(overrides)).toThrow(message);
  });
});

describe('retryWithBudget', () => {
  // Imported here to keep the round-1 import block untouched.
  const { retryWithBudget, RetryAbortedError } = jest.requireActual<typeof import('../lib/resilience')>('../lib/resilience');
  const backoff = { baseMs: 100, maxMs: 1_000 };
  const transient = new Error('timeout');

  function harness(failures: number) {
    const delays: number[] = [];
    const operation = jest.fn(async (attempt: number) => {
      if (attempt <= failures) throw transient;
      return `ok@${attempt}`;
    });
    const sleep = jest.fn(async (ms: number) => { delays.push(ms); });
    return { delays, operation, sleep };
  }

  it('returns the first success without sleeping', async () => {
    const { operation, sleep } = harness(0);
    await expect(retryWithBudget(operation, { maxAttempts: 3, backoff, sleep })).resolves.toBe('ok@1');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries with exponential delays and passes the attempt number', async () => {
    const { delays, operation, sleep } = harness(2);
    await expect(retryWithBudget(operation, { maxAttempts: 4, backoff, sleep })).resolves.toBe('ok@3');
    expect(operation.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 3]);
    expect(delays).toEqual([100, 200]);
  });

  it('rethrows the last error unchanged at the attempt limit, without a trailing sleep', async () => {
    const { delays, operation, sleep } = harness(10);
    await expect(retryWithBudget(operation, { maxAttempts: 3, backoff, sleep })).rejects.toBe(transient);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 200]);
  });

  it('does not retry a non-retryable error', async () => {
    const callerError = Object.assign(new Error('bad request'), { status: 400 });
    const operation = jest.fn(async () => { throw callerError; });
    await expect(retryWithBudget(operation, {
      maxAttempts: 5, backoff, sleep: async () => undefined, isRetryable: (error) => (error as { status?: number }).status !== 400,
    })).rejects.toBe(callerError);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('never retries into an open circuit', async () => {
    const open = new CircuitOpenError('dep', 500);
    const operation = jest.fn(async () => { throw open; });
    await expect(retryWithBudget(operation, { maxAttempts: 5, backoff, sleep: async () => undefined })).rejects.toBe(open);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('stops when the dependency budget refuses another retry', async () => {
    const budget = new RetryBudget({ ratio: 0, minRetriesPerWindow: 1, windowMs: 60_000, now: () => 0 });
    const first = harness(10);
    await expect(retryWithBudget(first.operation, { maxAttempts: 5, backoff, sleep: first.sleep, budget })).rejects.toBe(transient);
    expect(first.operation).toHaveBeenCalledTimes(2); // the single budgeted retry

    const second = harness(10);
    await expect(retryWithBudget(second.operation, { maxAttempts: 5, backoff, sleep: second.sleep, budget })).rejects.toBe(transient);
    expect(second.operation).toHaveBeenCalledTimes(1); // budget spent: no retry at all
    expect(budget.snapshot()).toEqual({ attempts: 2, retries: 1, allowed: 1 });
  });

  it('an abort before the first attempt or during a wait rejects with RetryAbortedError', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const never = jest.fn(async () => 'x');
    await expect(retryWithBudget(never, { maxAttempts: 3, backoff, signal: aborted.signal })).rejects.toBeInstanceOf(RetryAbortedError);
    expect(never).not.toHaveBeenCalled();

    const controller = new AbortController();
    const { operation } = harness(10);
    const run = retryWithBudget(operation, { maxAttempts: 3, backoff: { baseMs: 60_000, maxMs: 60_000 }, signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'RETRY_ABORTED' });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid attempt limit', async () => {
    await expect(retryWithBudget(async () => 'x', { maxAttempts: 0, backoff })).rejects.toThrow('Invalid retry attempt limit');
  });
});
