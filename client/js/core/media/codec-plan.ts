// client/js/core/media/codec-plan.ts
// P8-03 / P8-04 / X-P8-C — capability-based video codec choice for SFU producers, with fallback.
//
// Off by default (localStorage `bridge:media:codec-negotiation` = `on` enables it). With it off, or whenever
// anything is unknown, the producer keeps the proven default: mediasoup's first common codec (VP8) with the
// existing simulcast / single-encoding layout. mediasoup and its router codec list are not changed here.
//
// A codec is only chosen when (1) the router and this browser share it (mediasoup Device rtpCapabilities are
// that intersection) and (2) the browser's MediaCapabilities says it can encode it in WebRTC with the requested
// scalability mode. `powerEfficient` is the only portable hint of hardware encoding; it is required for AV1 and
// for camera SVC, where software encoding costs too much CPU. Nothing here measures CPU or quality: that still
// needs the browser/hardware matrix (P8-04).

export type VideoSource = 'camera' | 'screen';

export interface CodecLike {
  kind?: string;
  mimeType: string;
  parameters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface EncodeProbe { supported: boolean; smooth: boolean; powerEfficient: boolean }
export type EncodeProbeFn = (mimeType: string, scalabilityMode: string, source: VideoSource) => Promise<EncodeProbe | null>;

export interface CodecPlan {
  /** Codec to pass to mediasoup `produce({ codec })`, or null for the default. */
  codec: CodecLike | null;
  /** Single-encoding scalability mode to request, only when `codec` is set. */
  scalabilityMode: string | null;
  reason: string;
}

export const CODEC_NEGOTIATION_FLAG = 'bridge:media:codec-negotiation';

export function codecNegotiationEnabled(storage: Pick<Storage, 'getItem'> | null | undefined = globalThis.localStorage): boolean {
  try { return storage?.getItem(CODEC_NEGOTIATION_FLAG) === 'on'; } catch { return false; }
}

const DEFAULT_PLAN = (reason: string): CodecPlan => ({ codec: null, scalabilityMode: null, reason });

/** Candidates in order of preference; the first that passes every check wins. */
const CANDIDATES: Record<VideoSource, Array<{ mimeType: string; mode: string; needsPowerEfficient: boolean }>> = {
  // Screen content: temporal SVC lets the SFU drop frame rate for weak receivers without a keyframe.
  screen: [
    { mimeType: 'video/AV1', mode: 'L1T3', needsPowerEfficient: true },
    { mimeType: 'video/VP9', mode: 'L1T3', needsPowerEfficient: false },
  ],
  // Camera: VP8 simulcast is the proven path; spatial SVC only with a hardware encoder.
  camera: [
    { mimeType: 'video/AV1', mode: 'L3T3_KEY', needsPowerEfficient: true },
    { mimeType: 'video/VP9', mode: 'L3T3_KEY', needsPowerEfficient: true },
  ],
};

function findCodec(codecs: readonly CodecLike[], mimeType: string): CodecLike | null {
  const want = mimeType.toLowerCase();
  return codecs.find(c => typeof c?.mimeType === 'string' && c.mimeType.toLowerCase() === want) ?? null;
}

export function deviceVideoCodecs(rtpCapabilities: unknown): CodecLike[] {
  const codecs = (rtpCapabilities as { codecs?: unknown } | null | undefined)?.codecs;
  return Array.isArray(codecs) ? codecs.filter((c): c is CodecLike => !!c && typeof (c as CodecLike).mimeType === 'string') : [];
}

export async function planVideoCodec(input: {
  source: VideoSource;
  enabled: boolean;
  deviceCodecs: readonly CodecLike[];
  probe: EncodeProbeFn | null;
}): Promise<CodecPlan> {
  if (!input.enabled) return DEFAULT_PLAN('disabled');
  if (!input.probe) return DEFAULT_PLAN('no-capability-api');
  const reasons: string[] = [];
  for (const candidate of CANDIDATES[input.source]) {
    const codec = findCodec(input.deviceCodecs, candidate.mimeType);
    if (!codec) { reasons.push(`${candidate.mimeType}:not-shared`); continue; }
    let probe: EncodeProbe | null;
    try { probe = await input.probe(candidate.mimeType, candidate.mode, input.source); }
    catch { reasons.push(`${candidate.mimeType}:probe-failed`); continue; }
    if (!probe?.supported) { reasons.push(`${candidate.mimeType}:unsupported`); continue; }
    if (!probe.smooth) { reasons.push(`${candidate.mimeType}:not-smooth`); continue; }
    if (candidate.needsPowerEfficient && !probe.powerEfficient) { reasons.push(`${candidate.mimeType}:software-only`); continue; }
    return { codec, scalabilityMode: candidate.mode, reason: `${candidate.mimeType}:${candidate.mode}` };
  }
  return DEFAULT_PLAN(reasons.join(','));
}

type MediaCapabilitiesLike = { encodingInfo(config: unknown): Promise<{ supported?: boolean; smooth?: boolean; powerEfficient?: boolean }> };

const PROBE_SHAPE: Record<VideoSource, { width: number; height: number; bitrate: number; framerate: number }> = {
  screen: { width: 1920, height: 1080, bitrate: 2_500_000, framerate: 15 },
  camera: { width: 1280, height: 720, bitrate: 900_000, framerate: 30 },
};

/** MediaCapabilities-backed probe, or null when the browser has no WebRTC encoding query. */
export function browserEncodeProbe(
  mediaCapabilities: MediaCapabilitiesLike | null | undefined = (globalThis.navigator as { mediaCapabilities?: MediaCapabilitiesLike } | undefined)?.mediaCapabilities,
): EncodeProbeFn | null {
  if (!mediaCapabilities || typeof mediaCapabilities.encodingInfo !== 'function') return null;
  return async (mimeType, scalabilityMode, source) => {
    const info = await mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: { contentType: mimeType, scalabilityMode, ...PROBE_SHAPE[source] },
    });
    return { supported: info?.supported === true, smooth: info?.smooth === true, powerEfficient: info?.powerEfficient === true };
  };
}
