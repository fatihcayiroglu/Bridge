/**
 * MEDIA-11 / IMP-04: receive-side stall detection contract (fix option 3 in
 * MEDIA11-ROOT-CAUSE.md, "Bridge-side mitigation").
 *
 * STATUS: PREPARED, NOT WIRED, NOT VERIFIED. No handler imports this module, so
 * production behaviour is unchanged and MEDIA-11 stays OPEN. This is not the fix:
 * the established root cause is in the mediasoup 3.26.0 worker (shared probation
 * buffer) and the preferred fix is a validated worker upgrade. Recreating the
 * receive transport treats the symptom and has a user-visible cost (every stream
 * is re-consumed) that has not been measured.
 *
 * What is encoded here is only the DECISION, as a pure state machine, so that it
 * can be reviewed and regression-tested before anyone connects it to a transport:
 *
 *   signature (root-cause document): a video consumer that should be forwarding
 *   (not paused, producer not paused, producer scoring > 0) has NO selected layer,
 *   continuously, for `stallAfterMs`.
 *
 *   safety constraints:
 *     - audio-only sessions and deliberately paused video never count;
 *     - a single healthy sample resets the timer (no accumulation across gaps);
 *     - recoveries are bounded per window and spaced by a minimum interval, so a
 *       genuinely congested receiver cannot be driven into a recreate loop;
 *     - when the bound is reached the decision is `give-up`: report it, do nothing;
 *     - samples that go backwards in time are ignored rather than trusted.
 *
 * The emitted diagnostic carries counts and durations only: no user, channel,
 * transport or consumer identifier, no addresses and no SDP.
 */

export interface ConsumerSample {
  kind: 'audio' | 'video';
  paused: boolean;
  producerPaused: boolean;
  /** Highest current producer score; 0 means the producer is not delivering. */
  producerScore: number;
  /** Selected spatial layer, or null when the SFU forwards no layer. */
  currentSpatialLayer: number | null;
}

export interface ReceiveSample {
  /** Monotonic or wall time in ms; must not decrease between samples. */
  at: number;
  consumers: readonly ConsumerSample[];
}

export interface ReceiveStallOptions {
  /** Continuous time in the stall signature before recovery is recommended. */
  stallAfterMs: number;
  /** Recoveries allowed inside `recoveryWindowMs`. */
  maxRecoveries: number;
  recoveryWindowMs: number;
  /** Minimum time between two recoveries. */
  minRecoveryIntervalMs: number;
}

export type ReceiveStallDecision =
  | { state: 'healthy' }
  | { state: 'suspect'; stalledConsumers: number; forMs: number }
  | { state: 'recover'; stalledConsumers: number; forMs: number; recoveriesInWindow: number }
  | { state: 'cooldown'; stalledConsumers: number; forMs: number; retryInMs: number }
  | { state: 'give-up'; stalledConsumers: number; forMs: number; recoveriesInWindow: number };

/** Content-free diagnostic event for the media evidence pipeline. */
export interface ReceiveStallDiagnostic {
  event: 'sfu.receive_stall';
  state: Exclude<ReceiveStallDecision['state'], 'healthy'>;
  stalledConsumers: number;
  forMs: number;
  recoveriesInWindow: number;
}

function matchesStallSignature(consumer: ConsumerSample): boolean {
  return consumer.kind === 'video'
    && consumer.paused === false
    && consumer.producerPaused === false
    && Number.isFinite(consumer.producerScore) && consumer.producerScore > 0
    && consumer.currentSpatialLayer === null;
}

export class ReceiveStallDetector {
  private stalledSince: number | null = null;
  private lastSampleAt: number | null = null;
  private recoveries: number[] = [];
  private lastDecision: ReceiveStallDecision = { state: 'healthy' };

  constructor(private readonly options: ReceiveStallOptions) {
    const positive = (value: number): boolean => Number.isFinite(value) && value > 0;
    if (!positive(options.stallAfterMs) || !positive(options.recoveryWindowMs) || !positive(options.minRecoveryIntervalMs)) {
      throw new TypeError('Invalid receive stall timing');
    }
    if (!Number.isSafeInteger(options.maxRecoveries) || options.maxRecoveries < 0) throw new TypeError('Invalid receive stall recovery bound');
  }

  /** Evaluates one sample. Pure with respect to I/O; it only updates the detector's own state. */
  observe(sample: ReceiveSample): ReceiveStallDecision {
    if (!Number.isFinite(sample.at)) throw new TypeError('Invalid receive sample time');
    // An out-of-order sample is dropped: acting on it could invent or erase a stall.
    // The previous decision stands.
    if (this.lastSampleAt !== null && sample.at < this.lastSampleAt) return this.lastDecision;
    this.lastSampleAt = sample.at;

    const stalledConsumers = sample.consumers.filter(matchesStallSignature).length;
    if (stalledConsumers === 0) {
      this.stalledSince = null;
      this.lastDecision = { state: 'healthy' };
    } else {
      if (this.stalledSince === null) this.stalledSince = sample.at;
      this.lastDecision = this.decision(sample.at, this.stalledSince, stalledConsumers);
    }
    return this.lastDecision;
  }

  private decision(now: number, stalledSince: number, stalledConsumers: number): ReceiveStallDecision {
    const forMs = now - stalledSince;
    if (forMs < this.options.stallAfterMs) return { state: 'suspect', stalledConsumers, forMs };

    this.recoveries = this.recoveries.filter((at) => now - at < this.options.recoveryWindowMs);
    const recoveriesInWindow = this.recoveries.length;
    if (recoveriesInWindow >= this.options.maxRecoveries) return { state: 'give-up', stalledConsumers, forMs, recoveriesInWindow };
    const last = this.recoveries[recoveriesInWindow - 1];
    if (last !== undefined && now - last < this.options.minRecoveryIntervalMs) {
      return { state: 'cooldown', stalledConsumers, forMs, retryInMs: this.options.minRecoveryIntervalMs - (now - last) };
    }
    return { state: 'recover', stalledConsumers, forMs, recoveriesInWindow };
  }

  /**
   * The caller reports that it started a recovery (after a `recover` decision).
   * The stall timer restarts: the new transport gets a full `stallAfterMs` to
   * select a layer before it can be judged.
   */
  recordRecovery(at: number): void {
    if (!Number.isFinite(at)) throw new TypeError('Invalid receive recovery time');
    this.recoveries.push(at);
    this.stalledSince = null;
  }
}

export function receiveStallDiagnostic(decision: ReceiveStallDecision): ReceiveStallDiagnostic | null {
  if (decision.state === 'healthy') return null;
  return {
    event: 'sfu.receive_stall',
    state: decision.state,
    stalledConsumers: decision.stalledConsumers,
    forMs: decision.forMs,
    recoveriesInWindow: 'recoveriesInWindow' in decision ? decision.recoveriesInWindow : 0,
  };
}
