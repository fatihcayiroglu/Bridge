// P9 queue delivery contract. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Pure functions and an injected clock.
import {
  DedupWindow,
  deadLetterRecord,
  deliveryDedupKey,
  nextDeliveryAction,
  type RetryPolicy,
} from '../lib/queueDelivery';

const POLICY: RetryPolicy = { maxAttempts: 4, backoff: { baseMs: 1_000, maxMs: 3_000 } };

describe('nextDeliveryAction', () => {
  it('retries transient failures with capped exponential delays until attempts run out', () => {
    expect(nextDeliveryAction(1, 'transient', POLICY)).toEqual({ action: 'retry', attempt: 2, delayMs: 1_000 });
    expect(nextDeliveryAction(2, 'transient', POLICY)).toEqual({ action: 'retry', attempt: 3, delayMs: 2_000 });
    expect(nextDeliveryAction(3, 'transient', POLICY)).toEqual({ action: 'retry', attempt: 4, delayMs: 3_000 });
    expect(nextDeliveryAction(4, 'transient', POLICY)).toEqual({ action: 'dead-letter', reason: 'attempts_exhausted' });
    expect(nextDeliveryAction(9, 'transient', POLICY)).toEqual({ action: 'dead-letter', reason: 'attempts_exhausted' });
  });

  it('never retries permanent failures or poison messages', () => {
    expect(nextDeliveryAction(1, 'permanent', POLICY)).toEqual({ action: 'dead-letter', reason: 'permanent_failure' });
    expect(nextDeliveryAction(1, 'poison', POLICY)).toEqual({ action: 'dead-letter', reason: 'poison_message' });
  });

  it.each([0, -1, 1.5, Number.NaN, '2', null, undefined])(
    'treats corrupt attempt state %p as terminal, not as a fresh start',
    (attempts) => {
      expect(nextDeliveryAction(attempts, 'transient', POLICY)).toEqual({ action: 'dead-letter', reason: 'invalid_state' });
    },
  );

  it('rejects an invalid policy', () => {
    expect(() => nextDeliveryAction(1, 'transient', { ...POLICY, maxAttempts: 0 })).toThrow('Invalid retry policy');
  });

  it('a single-attempt policy dead-letters the first transient failure', () => {
    expect(nextDeliveryAction(1, 'transient', { ...POLICY, maxAttempts: 1 })).toEqual({ action: 'dead-letter', reason: 'attempts_exhausted' });
  });
});

describe('deadLetterRecord', () => {
  it('keeps identifiers and a classification, and drops free-text error content', () => {
    expect(deadLetterRecord({
      queue: 'webhook', messageId: 'd-1', reason: 'attempts_exhausted', attemptsMade: 4, failedAt: 99, errorCode: 'ETIMEDOUT',
    })).toEqual({ queue: 'webhook', messageId: 'd-1', reason: 'attempts_exhausted', attemptsMade: 4, failedAt: 99, errorCode: 'ETIMEDOUT' });

    const record = deadLetterRecord({
      queue: 'webhook', messageId: 'd-1', reason: 'invalid_state', attemptsMade: 'x', failedAt: 99,
      errorCode: 'connect failed for alice@example.com',
    });
    expect(record.attemptsMade).toBeNull();
    expect(record.errorCode).toBeNull();
    expect(Object.keys(record).sort()).toEqual(['attemptsMade', 'errorCode', 'failedAt', 'messageId', 'queue', 'reason']);
  });

  it('rejects malformed identifiers', () => {
    const base = { reason: 'poison_message' as const, attemptsMade: 1, failedAt: 0 };
    expect(() => deadLetterRecord({ ...base, queue: '', messageId: 'm' })).toThrow('Invalid queue name');
    expect(() => deadLetterRecord({ ...base, queue: 'q', messageId: 'a b' })).toThrow('Invalid message id');
  });
});

describe('deliveryDedupKey', () => {
  it('builds a stable key and rejects separators that could alias another queue', () => {
    expect(deliveryDedupKey('webhook', 'delivery-1')).toBe('dedup:webhook:delivery-1');
    expect(() => deliveryDedupKey('web hook', 'x')).toThrow('Invalid queue name');
    expect(() => deliveryDedupKey('webhook', '')).toThrow('Invalid message id');
    expect(() => deliveryDedupKey('webhook', 'x'.repeat(129))).toThrow('Invalid message id');
  });
});

describe('DedupWindow', () => {
  function make(maxEntries = 3) {
    const clock = { now: 0 };
    return { clock, window: new DedupWindow({ ttlMs: 100, maxEntries, now: () => clock.now }) };
  }

  it('reports a key once per window; a duplicate does not extend the window', () => {
    const { clock, window } = make();
    expect(window.firstSeen('a')).toBe(true);
    clock.now = 60;
    expect(window.firstSeen('a')).toBe(false);
    clock.now = 100; // the original expiry, not 160
    expect(window.firstSeen('a')).toBe(true);
  });

  it('evicts expired entries before live ones when full', () => {
    const { clock, window } = make();
    window.firstSeen('a');
    clock.now = 50;
    window.firstSeen('b');
    window.firstSeen('c');
    clock.now = 100; // 'a' expired; 'b' and 'c' are live
    expect(window.firstSeen('d')).toBe(true);
    expect(window.size()).toBe(3);
    expect(window.firstSeen('b')).toBe(false);
    expect(window.firstSeen('c')).toBe(false);
  });

  it('when full of live entries, drops the oldest: a late duplicate of it passes (documented limit)', () => {
    const { window } = make();
    window.firstSeen('a');
    window.firstSeen('b');
    window.firstSeen('c');
    expect(window.firstSeen('d')).toBe(true);
    expect(window.size()).toBe(3);
    expect(window.firstSeen('a')).toBe(true);
    expect(window.firstSeen('d')).toBe(false);
  });

  it.each([
    [{ ttlMs: 0, maxEntries: 1 }, 'Invalid dedup ttl'],
    [{ ttlMs: 1, maxEntries: 0 }, 'Invalid dedup capacity'],
  ])('rejects invalid options %p', (options, message) => {
    expect(() => new DedupWindow(options)).toThrow(message);
  });
});
