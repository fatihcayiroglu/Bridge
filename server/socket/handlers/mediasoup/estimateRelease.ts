/**
 * MEDIA-11: video that does not come back to a receiver after its link was congested.
 *
 * Measured on mediasoup 3.34.0 (docs/MEDIA_RELIABILITY.md): after a loss the worker's bandwidth estimate may grow to at
 * most 1.5 times what really arrives. A browser that sends can send more; an SFU cannot, it has whole layers to forward
 * or nothing. With audio alone (about 80 kbit/s) the estimate therefore stops at about 120 kbit/s, which pays for no
 * layer, so nothing more is sent, so the estimate never grows. The same happens one layer higher. It lasts until the
 * bitrate of a layer happens to dip, or for good.
 *
 * The way out that mediasoup offers is the lower limit of the outgoing bitrate: raised for a moment, it lifts the
 * estimate, the worker probes from there, and what it measures counts again. This class only decides when, from samples:
 *
 *   · somebody waits for video or for a better layer;
 *   · the estimate stands still, below what would be needed;
 *   · the link is clean: a short round trip and no new loss.
 *
 * A link that really is that narrow must not be disturbed again and again: when raising the estimate made things worse,
 * the next try comes later each time, and it is a small one. Doubling costs the sound of a narrow link a second or two
 * (measured: 447 to 894 kbit/s on a link of 500). An estimate as high as the one that failed proves nothing, because it
 * was lifted there; so steps stay small, and each is judged before the next, until nothing is held back any more or a
 * long congestion ends. That is news, so then it may be tried at once and in full.
 */

export interface EstimateSample {
  /** Milliseconds on a clock that never goes back. */
  at: number;
  /** What the worker believes the link carries, bit/s. */
  available: number;
  /** Round trip to the receiver in milliseconds; null while unknown. */
  roundTripMs: number | null;
  /** Packets the receiver reported lost so far. */
  lost: number;
  /** An active video consumer has no layer, or a lower one than it could have. */
  waiting: boolean;
  /** Above this the estimate is not what holds the video back, bit/s. */
  enough: number;
}

const STANDS_STILL = 0.05;
const STILL_MS = 1_000;
const CLEAN_MS = 1_000;
const LOSS_QUIET_MS = 2_000;
/** A round trip below this holds no queue worth speaking of, whatever the usual one is. */
const SHORT_ROUND_TRIP_MS = 100;
const QUEUE_MS = 60;
const LONG_ROUND_TRIP_MS = 400;
const USUAL_WINDOW_MS = 60_000;
const FIRST_STEP = 300_000;
const BOLD = 2;
const CAREFUL = 1.25;
/** How long a step gets before the next one, and before it is judged. */
const STEP_MS = 2_500;
/** Trouble this soon after a step was caused by it. */
const BLAME_MS = 6_000;
const WAITS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
/** Trouble this long is the link's own; when it ends, what was learnt before no longer holds. */
const EPISODE_MS = 10_000;
/** Nobody waited for this long, so nothing was looked at: the link is judged afresh. */
const GAP_MS = 3_000;

export class EstimateRelease {
  private roundTrips: { at: number; ms: number }[] = [];
  private stillFrom: { at: number; available: number } | null = null;
  private cleanSince: number | null = null;
  private dirtySince: number | null = null;
  private lost: number | null = null;
  private lossAt = -Infinity;
  private step: { at: number; judged: boolean } | null = null;
  private failures = 0;
  /** A lift made things worse: small steps from here on. */
  private careful = false;
  private notBefore = -Infinity;
  private lastAt = -Infinity;

  /** The bitrate to lift the estimate to for a moment, or null to leave it alone. */
  observe(sample: EstimateSample): number | null {
    const { at, available } = sample;
    if (at - this.lastAt > GAP_MS) this.cleanSince = this.dirtySince = this.stillFrom = null;
    this.lastAt = at;
    this.lookAtLink(sample);
    if (!this.stillFrom || Math.abs(available - this.stillFrom.available) > this.stillFrom.available * STANDS_STILL) {
      this.stillFrom = { at, available };
    }
    this.judge(at);
    if (available >= sample.enough) this.careful = false;
    if (!sample.waiting || available <= 0 || available >= sample.enough) return null;
    if (this.cleanSince === null || at - this.cleanSince < CLEAN_MS || at - this.stillFrom.at < STILL_MS || at < this.notBefore) return null;
    this.step = { at, judged: false };
    this.notBefore = at + (this.careful ? BLAME_MS : STEP_MS);
    this.stillFrom = null;
    return Math.round(Math.min(sample.enough, this.careful ? available * CAREFUL : Math.max(available * BOLD, FIRST_STEP)));
  }

  private lookAtLink({ at, roundTripMs, lost }: EstimateSample): void {
    if (this.lost !== null && lost > this.lost) this.lossAt = at;
    this.lost = lost;
    this.roundTrips = this.roundTrips.filter(r => at - r.at < USUAL_WINDOW_MS);
    if (roundTripMs !== null) this.roundTrips.push({ at, ms: roundTripMs });
    const usual = Math.min(...this.roundTrips.map(r => r.ms));
    const short = roundTripMs !== null &&
      (roundTripMs < SHORT_ROUND_TRIP_MS || (roundTripMs < LONG_ROUND_TRIP_MS && roundTripMs <= usual + QUEUE_MS));
    if (short && at - this.lossAt >= LOSS_QUIET_MS) {
      if (this.dirtySince !== null && at - this.dirtySince >= EPISODE_MS) {
        this.failures = 0;
        this.careful = false;
        this.notBefore = -Infinity;
      }
      this.dirtySince = null;
      this.cleanSince ??= at;
    } else {
      this.cleanSince = null;
      this.dirtySince ??= at;
    }
  }

  private judge(at: number): void {
    if (!this.step || this.step.judged) return;
    if (this.dirtySince !== null) {
      this.step.judged = this.careful = true;
      this.notBefore = at + WAITS_MS[Math.min(this.failures, WAITS_MS.length - 1)]!;
      this.failures++;
    } else if (at - this.step.at >= BLAME_MS) {
      this.step.judged = true;
      if (!this.careful) this.failures = 0;
    }
  }
}
