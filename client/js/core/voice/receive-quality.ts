// client/js/core/voice/receive-quality.ts
//
// P8-03 / X-P8-C — per-receiver video quality (simulcast layer preference).
//
// A camera feed is published as up to three simulcast layers (quarter, half and full resolution; see
// cameraSimulcastEncodings in webrtc-sfu.ts). The SENDER cannot know what each receiver can afford, so the
// CHOICE belongs to the receiver: this module owns that preference and maps it to the spatial/temporal layer
// pair the SFU is asked to forward to this device. Voice is never touched — only video consumers.
//
// This is a persistence owner, not a second media path: BridgeRTC applies the value to its consumers
// (`setReceiveQuality`), and this module only stores the user's choice. A corrupt or missing record falls back
// to `high` (the SFU's own default), never to silence.

export type ReceiveQuality = 'low' | 'medium' | 'high';

export interface PreferredLayers { spatialLayer: number; temporalLayer: number }

export const RECEIVE_QUALITY_STORAGE_KEY = 'bridgeReceiveQuality';
export const RECEIVE_QUALITY_CHANGED_EVENT = 'bridge:receive-quality-changed';
export const RECEIVE_QUALITY_DEFAULT: ReceiveQuality = 'high';

/**
 * Spatial layers are 0..2 (three simulcast encodings at most). Temporal 0 is the base layer; camera feeds
 * here do not enable temporal scalability, so 0 is the only meaningful temporal choice.
 */
const LAYER_TARGETS: Record<ReceiveQuality, PreferredLayers> = {
  low: { spatialLayer: 0, temporalLayer: 0 },
  medium: { spatialLayer: 1, temporalLayer: 0 },
  high: { spatialLayer: 2, temporalLayer: 0 },
};

export function isReceiveQuality(value: unknown): value is ReceiveQuality {
  return value === 'low' || value === 'medium' || value === 'high';
}

/** A fresh copy: callers may pass this to the SFU without mutating the table. */
export function layersForQuality(quality: ReceiveQuality): PreferredLayers {
  return { ...LAYER_TARGETS[quality] };
}

/** Fail-safe read: anything unreadable or unrecognised means `high`. */
export function loadReceiveQuality(): ReceiveQuality {
  if (typeof localStorage === 'undefined') return RECEIVE_QUALITY_DEFAULT;
  try {
    const stored = localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY);
    return isReceiveQuality(stored) ? stored : RECEIVE_QUALITY_DEFAULT;
  } catch {
    return RECEIVE_QUALITY_DEFAULT;
  }
}

/** Stores the choice and notifies other surfaces. An invalid value is refused, never written. */
export function saveReceiveQuality(quality: ReceiveQuality): boolean {
  if (!isReceiveQuality(quality)) return false;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(RECEIVE_QUALITY_STORAGE_KEY, quality);
    } catch { /* quota/private mode — the choice stays in memory for this session */ }
  }
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent(RECEIVE_QUALITY_CHANGED_EVENT, { detail: { quality } }));
  }
  return true;
}
