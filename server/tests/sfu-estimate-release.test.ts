// MEDIA-11: when the SFU's bandwidth estimate for a receiver is lifted, and when it is left alone.
import { EstimateRelease, type EstimateSample } from '../socket/handlers/mediasoup/estimateRelease';
import { waitsForMore, watchEstimate } from '../socket/handlers/mediasoup/estimateWatch';
import type { MediasoupConsumer, MediasoupTransport } from '../socket/handlers/mediasoup/types';

type Link = Partial<EstimateSample> | ((at: number) => Partial<EstimateSample>);
/** Looks twice a second for `seconds` and returns the lifts as [second, bit/s]. */
function watching() {
  const release = new EstimateRelease();
  let at = 0;
  return (seconds: number, link: Link): [number, number][] => {
    const lifts: [number, number][] = [];
    for (const end = at + seconds * 1000; at < end; at += 500) {
      const now = typeof link === 'function' ? link(at) : link;
      const lift = release.observe({ at, available: 113_000, roundTripMs: 1, lost: 0, waiting: true, enough: 2_000_000, ...now });
      if (lift !== null) lifts.push([at / 1000, lift]);
    }
    return lifts;
  };
}

describe('when to lift', () => {
  it('an estimate that stands still on a clean link, in steps, until it is enough', () => {
    const run = watching();
    expect(run(2, {})).toEqual([[1, 300_000]]);
    // It stops again one layer higher, exactly where it was lifted to.
    expect(run(5, { available: 300_000 })).toEqual([[3.5, 600_000], [6, 600_000]]);
    expect(run(5, { available: 1_200_000 })).toEqual([[8.5, 2_000_000], [11, 2_000_000]]);
    expect(run(60, { available: 2_000_000 })).toEqual([]);
  });

  it.each<[string, Link]>([
    ['nobody waits for video', { waiting: false }],
    ['the estimate still moves', at => ({ available: 113_000 * 1.1 ** (at / 500) })],
    ['there is a queue', { roundTripMs: 610 }],
    ['the round trip is not known', { roundTripMs: null }],
    ['packets are being lost', at => ({ lost: at / 500 })],
    ['nothing is known about the link', { available: 0 }],
  ])('not when %s', (_name, link) => { expect(watching()(20, link)).toEqual([]); });

  it('a far receiver has a long round trip without a queue', () => {
    expect(watching()(2, { roundTripMs: 250 })).toHaveLength(1);
    const run = watching();
    run(1, { roundTripMs: 180 });
    expect(run(20, { roundTripMs: 300 })).toEqual([]);
  });

  it('a narrow link is tried less and less often', () => {
    // Every lift fills the queue one second later, for three seconds.
    const release = new EstimateRelease();
    const lifts: number[] = [];
    for (let at = 0; at < 1_800_000; at += 500) {
      const since = at - (lifts.at(-1) ?? -Infinity);
      const queue = since >= 1_000 && since < 4_000;
      if (release.observe({ at, available: 120_000, roundTripMs: queue ? 350 : 20, lost: 0, waiting: true, enough: 2_000_000 }) !== null) lifts.push(at);
    }
    const gaps = lifts.slice(1).map((at, i) => Math.round((at - lifts[i]!) / 1000));
    expect(gaps.slice(0, 6)).toEqual([16, 31, 61, 121, 301, 301]);
    expect(lifts.length).toBeLessThan(12);
  });

  it('after a lift that made things worse the steps are small and each is judged before the next', () => {
    const run = watching();
    // A link of 500 kbit/s: 447 is lifted to 894, the queue fills.
    expect(run(2, { available: 447_000 })).toEqual([[1, 894_000]]);
    expect(run(2, { available: 447_000, roundTripMs: 350 })).toEqual([]);
    expect(run(14, { available: 447_000 })).toEqual([[17, 558_750]]);
    // An estimate that is high again was lifted there, which proves nothing.
    expect(run(12, { available: 900_000 })).toEqual([[23, 1_125_000], [29, 1_125_000]]);
    // Nothing is held back: what was learnt is done with.
    expect(run(2, { available: 2_000_000 })).toEqual([]);
    expect(run(4, { available: 447_000 })).toEqual([[35, 894_000]]);
  });

  it('a small step that fails keeps the next ones small and later', () => {
    const run = watching();
    const queue = { available: 447_000, roundTripMs: 350 };
    run(2, { available: 447_000 }); run(2, queue);
    expect(run(14, { available: 447_000 })).toEqual([[17, 558_750]]);
    run(2, queue);
    expect(run(33, { available: 447_000 }).slice(0, 1)).toEqual([[48, 558_750]]);
  });

  it('the end of a long congestion is news: it is tried at once, whatever failed before', () => {
    const run = watching();
    expect(run(2, {})).toHaveLength(1);
    expect(run(20, { roundTripMs: 610 })).toEqual([]);
    expect(run(3, {})).toEqual([[23, 300_000]]);
  });

  it('after a while without anybody waiting the link is judged afresh', () => {
    const release = new EstimateRelease();
    const sample = { available: 113_000, roundTripMs: 1, lost: 0, waiting: true, enough: 2_000_000 };
    for (const at of [0, 500]) expect(release.observe({ ...sample, at })).toBeNull();
    for (const at of [60_000, 60_500]) expect(release.observe({ ...sample, at })).toBeNull();
    expect(release.observe({ ...sample, at: 61_000 })).toBe(300_000);
  });
});

const video = (more: object = {}): MediasoupConsumer => ({
  kind: 'video', type: 'simulcast', paused: false, producerPaused: false, score: { producerScores: [10, 10] }, ...more,
}) as unknown as MediasoupConsumer;

describe('who waits', () => {
  it.each<[string, object, boolean]>([
    ['no layer at all', {}, true],
    ['a lower layer than is sent', { currentLayers: { spatialLayer: 0 } }, true],
    ['the best layer', { currentLayers: { spatialLayer: 1 } }, false],
    ['the best that its sender manages now', { currentLayers: { spatialLayer: 0 }, score: { producerScores: [10, 0] } }, false],
    ['the layer the receiver asked for', { currentLayers: { spatialLayer: 0 }, preferredLayers: { spatialLayer: 0 } }, false],
    ['a sender that sends nothing', { score: { producerScores: [0, 0] } }, false],
    ['a receiver that paused it', { paused: true }, false],
    ['a sender that paused it', { producerPaused: true }, false],
    ['one plain stream, which has no layers', { type: 'simple' }, false],
    ['sound', { kind: 'audio' }, false],
  ])('%s', (_name, more, waits) => { expect(waitsForMore(video(more))).toBe(waits); });
});

describe('on a transport', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); delete process.env.SFU_ESTIMATE_RELEASE; });
  function transport() {
    const limits: number[] = [];
    const t = {
      closed: false,
      getStats: jest.fn(async () => [{ availableOutgoingBitrate: 113_000, roundTripTime: 1 }]),
      setMinOutgoingBitrate: jest.fn(async (bitrate: number) => { limits.push(bitrate); }),
    };
    return { t: t as typeof t & MediasoupTransport, limits };
  }
  const audio = { kind: 'audio', getStats: async () => [{ type: 'outbound-rtp', packetsLost: 0 }] } as unknown as MediasoupConsumer;

  it('raises the lower limit for a moment only, and stops with the transport', async () => {
    const { t, limits } = transport();
    watchEstimate(t, new Map([['a', audio], ['v', video()]]));
    await jest.advanceTimersByTimeAsync(1_600);
    expect(limits).toEqual([300_000]);
    await jest.advanceTimersByTimeAsync(900);
    expect(limits).toEqual([300_000, 0]);
    (t as { closed: boolean }).closed = true;
    const asked = t.getStats.mock.calls.length;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(t.getStats).toHaveBeenCalledTimes(asked);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('asks the worker nothing while nobody waits, or when it is switched off', async () => {
    const { t } = transport();
    watchEstimate(t, new Map([['v', video({ currentLayers: { spatialLayer: 1 } })]]));
    process.env.SFU_ESTIMATE_RELEASE = 'off';
    watchEstimate(t, new Map([['v', video()]]));
    await jest.advanceTimersByTimeAsync(10_000);
    expect(t.getStats).not.toHaveBeenCalled();
  });

  it('goes on after the worker failed to answer', async () => {
    const { t, limits } = transport();
    t.getStats.mockRejectedValueOnce(new Error('worker busy'));
    watchEstimate(t, new Map([['v', video()]]));
    await jest.advanceTimersByTimeAsync(4_000);
    expect(limits.slice(0, 2)).toEqual([300_000, 0]);
  });
});
