// P8-03 / X-P8-C — capability-based codec choice with fallback (default off).
import { describe, it, expect, vi } from 'vitest';
import {
  CODEC_NEGOTIATION_FLAG, browserEncodeProbe, codecNegotiationEnabled, deviceVideoCodecs, planVideoCodec,
  type EncodeProbe, type EncodeProbeFn,
} from '../js/core/media/codec-plan.ts';

const VP8 = { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 };
const VP9 = { kind: 'video', mimeType: 'video/VP9', clockRate: 90000, parameters: { 'profile-id': 2 } };
const AV1 = { kind: 'video', mimeType: 'video/AV1', clockRate: 90000 };
const probeOf = (table: Record<string, EncodeProbe | null | 'throw'>): EncodeProbeFn => vi.fn(async (mime: string) => {
  const r = table[mime];
  if (r === 'throw') throw new Error('probe exploded');
  return r ?? null;
});
const ok = { supported: true, smooth: true, powerEfficient: true };

describe('codecNegotiationEnabled', () => {
  it('is on only for the exact flag value and survives a throwing storage', () => {
    expect(codecNegotiationEnabled({ getItem: (k) => (k === CODEC_NEGOTIATION_FLAG ? 'on' : null) })).toBe(true);
    expect(codecNegotiationEnabled({ getItem: () => 'true' })).toBe(false);
    expect(codecNegotiationEnabled({ getItem: () => { throw new Error('denied'); } })).toBe(false);
    expect(codecNegotiationEnabled(null)).toBe(false);
    localStorage.removeItem(CODEC_NEGOTIATION_FLAG);
    expect(codecNegotiationEnabled()).toBe(false);
  });
});

describe('deviceVideoCodecs', () => {
  it('returns only well-formed codecs', () => {
    expect(deviceVideoCodecs({ codecs: [VP8, null, { mimeType: 3 }, 'opus', VP9] })).toEqual([VP8, VP9]);
    expect(deviceVideoCodecs({ codecs: 'x' })).toEqual([]);
    expect(deviceVideoCodecs(null)).toEqual([]);
  });
});

describe('planVideoCodec', () => {
  it('keeps the default when disabled or when the browser has no capability API', async () => {
    expect(await planVideoCodec({ source: 'screen', enabled: false, deviceCodecs: [VP9], probe: probeOf({ 'video/VP9': ok }) }))
      .toEqual({ codec: null, scalabilityMode: null, reason: 'disabled' });
    expect((await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP9], probe: null })).reason).toBe('no-capability-api');
  });

  it('chooses VP9 L1T3 for screen share when the router and browser share it, even in software', async () => {
    const plan = await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP8, { ...VP9, mimeType: 'video/vp9' }],
      probe: probeOf({ 'video/VP9': { supported: true, smooth: true, powerEfficient: false } }) });
    expect(plan).toEqual({ codec: { ...VP9, mimeType: 'video/vp9' }, scalabilityMode: 'L1T3', reason: 'video/VP9:L1T3' });
  });

  it('prefers AV1 only with a power-efficient (hardware) encoder', async () => {
    const hw = await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP8, VP9, AV1], probe: probeOf({ 'video/AV1': ok, 'video/VP9': ok }) });
    expect(hw.codec).toBe(AV1);
    const sw = await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP8, VP9, AV1],
      probe: probeOf({ 'video/AV1': { ...ok, powerEfficient: false }, 'video/VP9': ok }) });
    expect(sw).toMatchObject({ codec: VP9, reason: 'video/VP9:L1T3' });
  });

  it('keeps VP8 simulcast for the camera unless a hardware SVC encoder exists', async () => {
    const sw = await planVideoCodec({ source: 'camera', enabled: true, deviceCodecs: [VP8, VP9],
      probe: probeOf({ 'video/VP9': { ...ok, powerEfficient: false } }) });
    expect(sw).toEqual({ codec: null, scalabilityMode: null, reason: 'video/AV1:not-shared,video/VP9:software-only' });
    const hw = await planVideoCodec({ source: 'camera', enabled: true, deviceCodecs: [VP8, VP9], probe: probeOf({ 'video/VP9': ok }) });
    expect(hw).toMatchObject({ codec: VP9, scalabilityMode: 'L3T3_KEY' });
  });

  it('falls back with a reason for every refused candidate', async () => {
    const cases: Array<[Record<string, EncodeProbe | null | 'throw'>, string]> = [
      [{ 'video/AV1': 'throw', 'video/VP9': null }, 'video/AV1:probe-failed,video/VP9:unsupported'],
      [{ 'video/AV1': { ...ok, supported: false }, 'video/VP9': { ...ok, smooth: false } }, 'video/AV1:unsupported,video/VP9:not-smooth'],
    ];
    for (const [table, reason] of cases) {
      const plan = await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP8, VP9, AV1], probe: probeOf(table) });
      expect(plan).toEqual({ codec: null, scalabilityMode: null, reason });
    }
    expect((await planVideoCodec({ source: 'screen', enabled: true, deviceCodecs: [VP8], probe: probeOf({}) })).reason)
      .toBe('video/AV1:not-shared,video/VP9:not-shared');
  });
});

describe('browserEncodeProbe', () => {
  it('is null without a WebRTC encoding query', () => {
    expect(browserEncodeProbe(null)).toBeNull();
    expect(browserEncodeProbe({} as never)).toBeNull();
    const had = Object.getOwnPropertyDescriptor(navigator, 'mediaCapabilities');
    try {
      Object.defineProperty(navigator, 'mediaCapabilities', { configurable: true, value: { encodingInfo: vi.fn() } });
      expect(browserEncodeProbe()).toBeTypeOf('function');
      Object.defineProperty(navigator, 'mediaCapabilities', { configurable: true, value: undefined });
      expect(browserEncodeProbe()).toBeNull();
    } finally {
      if (had) Object.defineProperty(navigator, 'mediaCapabilities', had);
      else delete (navigator as { mediaCapabilities?: unknown }).mediaCapabilities;
    }
  });

  it('asks MediaCapabilities for a WebRTC encode of the source shape and normalises the answer', async () => {
    const encodingInfo = vi.fn(async () => ({ supported: true, smooth: true }));
    const probe = browserEncodeProbe({ encodingInfo })!;
    expect(await probe('video/VP9', 'L1T3', 'screen')).toEqual({ supported: true, smooth: true, powerEfficient: false });
    expect(encodingInfo).toHaveBeenCalledWith({ type: 'webrtc', video: { contentType: 'video/VP9', scalabilityMode: 'L1T3', width: 1920, height: 1080, bitrate: 2_500_000, framerate: 15 } });
    encodingInfo.mockResolvedValueOnce(undefined as never);
    expect(await probe('video/AV1', 'L3T3_KEY', 'camera')).toEqual({ supported: false, smooth: false, powerEfficient: false });
    expect(encodingInfo).toHaveBeenLastCalledWith({ type: 'webrtc', video: expect.objectContaining({ width: 1280, height: 720, framerate: 30 }) });
  });
});
