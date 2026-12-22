// MEDIA-11 / IMP-04 receive-stall decision contract. TEST_PREPARED_NOT_RUN at
// authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
//
// These tests pin a pure state machine. They are NOT media evidence and do not
// close MEDIA-11: the acceptance evidence is the media lab (`media11` scenario and
// IMP-04) on a real worker, which stays NOT EXECUTED.
import {
  ReceiveStallDetector,
  receiveStallDiagnostic,
  type ConsumerSample,
  type ReceiveStallOptions,
} from '../socket/handlers/mediasoup/receiveStall';

const OPTIONS: ReceiveStallOptions = { stallAfterMs: 5_000, maxRecoveries: 2, recoveryWindowMs: 60_000, minRecoveryIntervalMs: 10_000 };

const video = (overrides: Partial<ConsumerSample> = {}): ConsumerSample => ({
  kind: 'video', paused: false, producerPaused: false, producerScore: 10, currentSpatialLayer: 0, ...overrides,
});
const stalled = (): ConsumerSample => video({ currentSpatialLayer: null });
const audio = (): ConsumerSample => ({ kind: 'audio', paused: false, producerPaused: false, producerScore: 10, currentSpatialLayer: null });

describe('ReceiveStallDetector: the stall signature', () => {
  it('a forwarding video consumer is healthy', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    expect(detector.observe({ at: 0, consumers: [video(), audio()] })).toEqual({ state: 'healthy' });
  });

  it.each([
    ['audio without a layer', audio()],
    ['a consumer paused by the receiver', video({ currentSpatialLayer: null, paused: true })],
    ['a producer paused by the sender', video({ currentSpatialLayer: null, producerPaused: true })],
    ['a producer that delivers nothing (score 0)', video({ currentSpatialLayer: null, producerScore: 0 })],
    ['a producer with an invalid score', video({ currentSpatialLayer: null, producerScore: Number.NaN })],
  ])('%s never counts as a stall, however long it lasts', (_label, consumer) => {
    const detector = new ReceiveStallDetector(OPTIONS);
    expect(detector.observe({ at: 0, consumers: [consumer] })).toEqual({ state: 'healthy' });
    expect(detector.observe({ at: 600_000, consumers: [consumer] })).toEqual({ state: 'healthy' });
  });

  it('an empty session is healthy', () => {
    expect(new ReceiveStallDetector(OPTIONS).observe({ at: 0, consumers: [] })).toEqual({ state: 'healthy' });
  });
});

describe('ReceiveStallDetector: timing', () => {
  it('is suspect until the signature held continuously for stallAfterMs, then recommends recovery', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    expect(detector.observe({ at: 1_000, consumers: [stalled(), stalled(), video()] })).toEqual({ state: 'suspect', stalledConsumers: 2, forMs: 0 });
    expect(detector.observe({ at: 5_999, consumers: [stalled()] })).toEqual({ state: 'suspect', stalledConsumers: 1, forMs: 4_999 });
    expect(detector.observe({ at: 6_000, consumers: [stalled()] })).toEqual({ state: 'recover', stalledConsumers: 1, forMs: 5_000, recoveriesInWindow: 0 });
  });

  it('one healthy sample resets the timer', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    detector.observe({ at: 0, consumers: [stalled()] });
    expect(detector.observe({ at: 4_000, consumers: [video()] })).toEqual({ state: 'healthy' });
    expect(detector.observe({ at: 6_000, consumers: [stalled()] })).toEqual({ state: 'suspect', stalledConsumers: 1, forMs: 0 });
  });

  it('ignores a sample that goes back in time', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    detector.observe({ at: 10_000, consumers: [stalled()] });
    // An old "healthy" sample must not erase the running stall: the previous decision stands …
    expect(detector.observe({ at: 9_000, consumers: [video()] })).toEqual({ state: 'suspect', stalledConsumers: 1, forMs: 0 });
    // … and the timer still counts from 10 000.
    expect(detector.observe({ at: 15_000, consumers: [stalled()] })).toMatchObject({ state: 'recover', forMs: 5_000 });
  });

  it('rejects a non-finite sample time', () => {
    expect(() => new ReceiveStallDetector(OPTIONS).observe({ at: Number.NaN, consumers: [] })).toThrow('Invalid receive sample time');
  });
});

describe('ReceiveStallDetector: bounded recovery', () => {
  it('a recovery restarts the stall timer for the new transport', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    detector.observe({ at: 0, consumers: [stalled()] });
    expect(detector.observe({ at: 5_000, consumers: [stalled()] }).state).toBe('recover');
    detector.recordRecovery(5_000);
    expect(detector.observe({ at: 5_500, consumers: [stalled()] })).toEqual({ state: 'suspect', stalledConsumers: 1, forMs: 0 });
  });

  it('spaces recoveries by the minimum interval and gives up at the bound', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    detector.observe({ at: 0, consumers: [stalled()] });
    detector.observe({ at: 5_000, consumers: [stalled()] });
    detector.recordRecovery(5_000);

    detector.observe({ at: 6_000, consumers: [stalled()] });
    // Stalled again for 5 s at 11 000, but only 6 s after the last recovery.
    expect(detector.observe({ at: 11_000, consumers: [stalled()] })).toEqual({ state: 'cooldown', stalledConsumers: 1, forMs: 5_000, retryInMs: 4_000 });
    expect(detector.observe({ at: 15_000, consumers: [stalled()] })).toEqual({ state: 'recover', stalledConsumers: 1, forMs: 9_000, recoveriesInWindow: 1 });
    detector.recordRecovery(15_000);

    detector.observe({ at: 16_000, consumers: [stalled()] });
    expect(detector.observe({ at: 30_000, consumers: [stalled()] })).toEqual({ state: 'give-up', stalledConsumers: 1, forMs: 14_000, recoveriesInWindow: 2 });
  });

  it('allows recovery again once earlier recoveries leave the window', () => {
    const detector = new ReceiveStallDetector(OPTIONS);
    detector.recordRecovery(0);
    detector.recordRecovery(20_000);
    detector.observe({ at: 70_000, consumers: [stalled()] });
    // At 79 999 the recovery at 20 000 is still inside the 60 s window; at 80 000 it is not.
    expect(detector.observe({ at: 79_999, consumers: [stalled()] })).toMatchObject({ state: 'recover', recoveriesInWindow: 1 });
    expect(detector.observe({ at: 80_000, consumers: [stalled()] })).toMatchObject({ state: 'recover', recoveriesInWindow: 0 });
  });

  it('maxRecoveries 0 never recommends a recovery', () => {
    const detector = new ReceiveStallDetector({ ...OPTIONS, maxRecoveries: 0 });
    detector.observe({ at: 0, consumers: [stalled()] });
    expect(detector.observe({ at: 5_000, consumers: [stalled()] })).toEqual({ state: 'give-up', stalledConsumers: 1, forMs: 5_000, recoveriesInWindow: 0 });
  });

  it.each([
    [{ stallAfterMs: 0 }, 'Invalid receive stall timing'],
    [{ recoveryWindowMs: Number.NaN }, 'Invalid receive stall timing'],
    [{ minRecoveryIntervalMs: -1 }, 'Invalid receive stall timing'],
    [{ maxRecoveries: -1 }, 'Invalid receive stall recovery bound'],
    [{ maxRecoveries: 1.5 }, 'Invalid receive stall recovery bound'],
  ])('rejects invalid options %p', (overrides, message) => {
    expect(() => new ReceiveStallDetector({ ...OPTIONS, ...overrides })).toThrow(message);
  });

  it('rejects a non-finite recovery time', () => {
    expect(() => new ReceiveStallDetector(OPTIONS).recordRecovery(Number.NaN)).toThrow('Invalid receive recovery time');
  });
});

describe('receiveStallDiagnostic', () => {
  it('emits nothing while healthy', () => {
    expect(receiveStallDiagnostic({ state: 'healthy' })).toBeNull();
  });

  it('carries counts and durations only', () => {
    expect(receiveStallDiagnostic({ state: 'suspect', stalledConsumers: 2, forMs: 1_200 })).toEqual({
      event: 'sfu.receive_stall', state: 'suspect', stalledConsumers: 2, forMs: 1_200, recoveriesInWindow: 0,
    });
    expect(receiveStallDiagnostic({ state: 'cooldown', stalledConsumers: 1, forMs: 6_000, retryInMs: 4_000 })).toEqual({
      event: 'sfu.receive_stall', state: 'cooldown', stalledConsumers: 1, forMs: 6_000, recoveriesInWindow: 0,
    });
    const giveUp = receiveStallDiagnostic({ state: 'give-up', stalledConsumers: 1, forMs: 9_000, recoveriesInWindow: 2 });
    expect(giveUp).toEqual({ event: 'sfu.receive_stall', state: 'give-up', stalledConsumers: 1, forMs: 9_000, recoveriesInWindow: 2 });
    expect(Object.keys(giveUp ?? {}).sort()).toEqual(['event', 'forMs', 'recoveriesInWindow', 'stalledConsumers', 'state']);
  });
});
