// P8-03 / X-P8-C — producer encoding normalisation. The previous inline behaviour must be kept exactly for
// every current client; only a single encoding with a valid client-requested scalability mode is new.
import { normalizeProducerRtpParameters, isSupportedScalabilityMode } from '../socket/handlers/mediasoup/encodings';
import { SIMULCAST_ENCODINGS, SCREENSHARE_ENCODINGS, SVC_ENCODINGS } from '../socket/handlers/mediasoup/config';
import type { RtpParameters } from '../socket/handlers/mediasoup/types';

const rtp = (encodings: RtpParameters['encodings']): RtpParameters =>
  ({ mid: '1', codecs: [], headerExtensions: [], encodings, rtcp: { cname: 'c' } } as unknown as RtpParameters);

describe('normalizeProducerRtpParameters', () => {
  it('leaves audio and encoding-less video untouched (same object)', () => {
    const audio = rtp([{ ssrc: 1 }]);
    expect(normalizeProducerRtpParameters(audio, 'audio', false)).toBe(audio);
    const none = rtp([]);
    expect(normalizeProducerRtpParameters(none, 'video', false)).toBe(none);
    const missing = { mid: '1', codecs: [] } as unknown as RtpParameters;
    expect(normalizeProducerRtpParameters(missing, 'video', false)).toBe(missing);
  });

  it('fills rid simulcast layers from the defaults and keeps what the client sent', () => {
    const out = normalizeProducerRtpParameters(rtp([
      { rid: 'r0' }, { rid: 'r1', maxBitrate: 123, scalabilityMode: 'L1T2' }, { rid: 'r2' }, { rid: 'r3' },
    ]), 'video', false);
    expect(out.encodings).toEqual([
      { rid: 'r0', maxBitrate: SIMULCAST_ENCODINGS[0]!.maxBitrate, scalabilityMode: 'S1T3' },
      { rid: 'r1', maxBitrate: 123, scalabilityMode: 'L1T2' },
      { rid: 'r2', maxBitrate: SIMULCAST_ENCODINGS[2]!.maxBitrate, scalabilityMode: 'S1T3' },
      { rid: 'r3', maxBitrate: 500_000, scalabilityMode: 'S1T3' },
    ]);
  });

  it('replaces rid-less encodings with the config defaults when no valid mode is requested (previous behaviour)', () => {
    expect(normalizeProducerRtpParameters(rtp([{ ssrc: 5, maxBitrate: 900_000 }]), 'video', false).encodings).toBe(SIMULCAST_ENCODINGS);
    expect(normalizeProducerRtpParameters(rtp([{ ssrc: 6 }]), 'video', true).encodings).toBe(SCREENSHARE_ENCODINGS);
    expect(normalizeProducerRtpParameters(rtp([{ ssrc: 7, scalabilityMode: 'X9T9' }]), 'video', true).encodings).toBe(SCREENSHARE_ENCODINGS);
    // two rid-less encodings never keep a mode
    expect(normalizeProducerRtpParameters(rtp([{ ssrc: 8, scalabilityMode: 'L1T3' }, { ssrc: 9 }]), 'video', false).encodings).toBe(SIMULCAST_ENCODINGS);
  });

  it('keeps a valid single-encoding SVC mode on the screen and camera defaults', () => {
    const screen = normalizeProducerRtpParameters(rtp([{ ssrc: 3, scalabilityMode: 'L1T3' }]), 'video', true);
    expect(screen.encodings).toEqual([{ ...SCREENSHARE_ENCODINGS[0], scalabilityMode: 'L1T3' }]);
    const camera = normalizeProducerRtpParameters(rtp([{ ssrc: 4, scalabilityMode: 'L3T3_KEY' }]), 'video', false);
    expect(camera.encodings).toEqual([{ ...SVC_ENCODINGS[0], scalabilityMode: 'L3T3_KEY' }]);
    expect(camera.mid).toBe('1');
  });
});

describe('isSupportedScalabilityMode', () => {
  it.each(['L1T1', 'L1T3', 'L3T3', 'L2T2_KEY', 'L3T3_KEY_SHIFT', 'S2T3', 'S3T1'])('accepts %s', (m) => {
    expect(isSupportedScalabilityMode(m)).toBe(true);
  });
  it.each([undefined, null, 3, '', 'L4T1', 'L1T4', 'l1t3', 'L1T3_SHIFT', 'L1T3 ', 'L1T3_KEY_X'])('rejects %p', (m) => {
    expect(isSupportedScalabilityMode(m)).toBe(false);
  });
});
