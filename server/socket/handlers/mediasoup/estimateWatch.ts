// Watches the way from the SFU to one receiver and frees its bandwidth estimate when that is what keeps video away.
// Why and when: estimateRelease.ts. SFU_ESTIMATE_RELEASE=off leaves mediasoup to itself.

import logger from '../../../lib/logger';
import { EstimateRelease } from './estimateRelease';
import type { MediasoupConsumer, MediasoupTransport } from './types';

const EVERY_MS = 500;
/** How long the lower limit stays up: the estimator looks at the link about four times a second. */
const LIFT_MS = 800;
/** Room for the sound and one full picture, and for each further picture. */
const FIRST_PICTURE = 2_000_000;
const EACH_PICTURE = 1_200_000;
const MOST = 10_000_000;

/** Whether the SFU forwards less of this consumer than its producer sends and the receiver asked for. */
export function waitsForMore(consumer: MediasoupConsumer): boolean {
  if (consumer.kind !== 'video' || consumer.type === 'simple' || consumer.paused || consumer.producerPaused) return false;
  const scores = consumer.score?.producerScores ?? [];
  const best = scores.reduce((top, score, layer) => (score > 0 ? layer : top), -1);
  if (best < 0) return false;
  const now = consumer.currentLayers?.spatialLayer;
  return now === undefined || now < Math.min(best, consumer.preferredLayers?.spatialLayer ?? best);
}

async function packetsLost(consumers: Iterable<MediasoupConsumer>): Promise<number> {
  let lost = 0;
  for (const consumer of consumers) {
    if (consumer.kind !== 'audio' || !consumer.getStats) continue;
    for (const stat of await consumer.getStats()) if (stat.type === 'outbound-rtp') lost += stat.packetsLost ?? 0;
  }
  return lost;
}

/** Runs until the transport closes. */
export function watchEstimate(transport: MediasoupTransport, consumers: ReadonlyMap<string, MediasoupConsumer>): void {
  if (process.env.SFU_ESTIMATE_RELEASE === 'off' || !transport.getStats || !transport.setMinOutgoingBitrate) return;
  const release = new EstimateRelease();
  let busy = false;

  const look = async (): Promise<void> => {
    const pictures = [...consumers.values()].filter(c => c.kind === 'video');
    // Nobody waits: nothing to ask the worker.
    if (!pictures.some(waitsForMore)) return;
    const [stats] = await transport.getStats!();
    if (!stats?.availableOutgoingBitrate) return;
    const lift = release.observe({
      at: performance.now(),
      available: stats.availableOutgoingBitrate,
      roundTripMs: stats.roundTripTime ?? null,
      lost: await packetsLost(consumers.values()),
      waiting: true,
      enough: Math.min(MOST, FIRST_PICTURE + (pictures.length - 1) * EACH_PICTURE),
    });
    if (lift === null) return;
    logger.debug({ event: 'sfu.estimate.lifted', from: stats.availableOutgoingBitrate, to: lift }, '[SFU] Bandwidth estimate lifted.');
    await transport.setMinOutgoingBitrate!(lift);
    try {
      await new Promise(done => { setTimeout(done, LIFT_MS).unref(); });
    } finally {
      if (!transport.closed) await transport.setMinOutgoingBitrate!(0);
    }
  };

  const timer = setInterval(() => {
    if (transport.closed) return clearInterval(timer);
    if (busy) return;
    busy = true;
    look()
      .catch((err: Error) => { if (!transport.closed) logger.warn({ err: err.message, event: 'sfu.estimate.failed' }, '[SFU] Estimate not watched.'); })
      .finally(() => { busy = false; });
  }, EVERY_MS);
  timer.unref();
}
