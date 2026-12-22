// server/socket/handlers/mediasoup/encodings.ts
// Producer encoding normalisation (P8-03 / X-P8-C). Extracted unchanged from the produce handler, plus one
// addition: a single-encoding video producer that names a valid scalability mode (VP9/AV1 SVC, or VP8 temporal
// layers) keeps it. Before, every rid-less producer was replaced by the config defaults, so a client asking for
// VP9 L1T3 was registered as S1T1 and the SFU could never drop temporal layers for a weak receiver
// (real mediasoup 3.31.0 reproduction: sfu-single-encoding-RED-20261125.log). Clients that send no
// scalability mode on a single encoding (every current client) get exactly the previous result.

import type { RtpParameters } from './types';
import { SIMULCAST_ENCODINGS, SCREENSHARE_ENCODINGS, SVC_ENCODINGS } from './config';

/** WebRTC-SVC modes mediasoup can parse (L = full SVC, S = simulcast-style spatial, _KEY variants). */
const SCALABILITY_MODE = /^[LS][1-3]T[1-3](_KEY(_SHIFT)?)?$/;

export function isSupportedScalabilityMode(mode: unknown): mode is string {
  return typeof mode === 'string' && SCALABILITY_MODE.test(mode);
}

export function normalizeProducerRtpParameters(rtpParameters: RtpParameters, kind: string, isScreen: boolean): RtpParameters {
  const encodings = rtpParameters.encodings ?? [];
  if (kind !== 'video' || encodings.length === 0) return rtpParameters;
  const defaultEncodings = isScreen ? SCREENSHARE_ENCODINGS : SIMULCAST_ENCODINGS;
  if (encodings.some(e => e.rid)) {
    return {
      ...rtpParameters,
      encodings: encodings.map((enc, i) => ({
        ...enc,
        maxBitrate:      enc.maxBitrate      ?? (defaultEncodings[i]?.maxBitrate ?? 500_000),
        scalabilityMode: enc.scalabilityMode ?? 'S1T3',
      })),
    };
  }
  const requested = encodings.length === 1 ? encodings[0]!.scalabilityMode : undefined;
  if (isSupportedScalabilityMode(requested)) {
    const base = isScreen ? SCREENSHARE_ENCODINGS[0]! : SVC_ENCODINGS[0]!;
    return { ...rtpParameters, encodings: [{ ...base, scalabilityMode: requested }] };
  }
  return { ...rtpParameters, encodings: defaultEncodings };
}
