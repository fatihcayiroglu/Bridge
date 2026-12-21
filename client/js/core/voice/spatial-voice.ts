// client/js/core/voice/spatial-voice.ts
//
// P8-06 / X-P8-D — spatial voice inside a Bridge voice channel.
//
// Each participant who turns spatial voice on places themselves on a square map (0..VOICE_MAP_SIZE). The listener
// hears every voice panned left/right by direction and quieter with distance, computed on THIS device with the
// tested positional model in staging/bridge-core/gaming/proximity-audio.ts. Nothing about real location is involved;
// positions are relayed only inside the voice room (server/socket/handlers/voice-position.ts).
//
// Playback: while spatial voice is on, remote voices are played through Web Audio
// (MediaStreamSource → Gain → StereoPanner → destination) and the plain <audio> elements are muted; turning it off
// (or Web Audio being unavailable) returns to the <audio> path unchanged. A participant without a position on the
// map is played centred at their normal volume, never silenced.

import {
  DEFAULT_FALLOFF, RADIO_PROFILE, gainForDistance, stereoPan, type FalloffOptions, type Vec3,
} from '../../../staging/bridge-core/gaming/proximity-audio.ts';

export const VOICE_MAP_SIZE = 1000;
/** Map units per metre of the positional model: the map is 40 m across, which is the model's audible range. */
export const UNITS_PER_METRE = VOICE_MAP_SIZE / DEFAULT_FALLOFF.maxDistance;
export const SPATIAL_PREF_KEY = 'bridge:voice:spatial';
export const VOICE_RANGE_VALUES = [10, 20, 40] as const;
export type VoiceRange = (typeof VOICE_RANGE_VALUES)[number];
const VOICE_RANGE_PREF_KEY = 'bridge:voice:spatial-range';
/** At most four position updates per second leave this device while dragging. */
export const POSITION_SEND_INTERVAL_MS = 250;

export interface MapPoint { x: number; y: number }
export interface VoiceMix { gain: number; pan: number; radio?: true }
export const RADIO_TEAMS = ['red', 'blue', 'green', 'gold'] as const;
export const RADIO_REFRESH_MS = 3_000;
export const RADIO_LEASE_MS = 10_000;
export type RadioTeam = (typeof RADIO_TEAMS)[number];
export const TEAM_RADIO_MIX: VoiceMix = { gain: RADIO_PROFILE.gain, pan: 0, radio: true };

export function isRadioTeam(value: unknown): value is RadioTeam {
  return (RADIO_TEAMS as readonly unknown[]).includes(value);
}

export function spatialEnabled(storage: Pick<Storage, 'getItem'> | null | undefined = globalThis.localStorage): boolean {
  try { return storage?.getItem(SPATIAL_PREF_KEY) === 'on'; } catch { return false; }
}

export function setSpatialEnabled(on: boolean, storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined = globalThis.localStorage): void {
  try { if (on) storage?.setItem(SPATIAL_PREF_KEY, 'on'); else storage?.removeItem(SPATIAL_PREF_KEY); } catch { /* preference only */ }
}

export function voiceRange(): VoiceRange {
  try {
    const stored = globalThis.localStorage?.getItem(VOICE_RANGE_PREF_KEY);
    return VOICE_RANGE_VALUES.find(range => String(range) === stored) ?? 40;
  } catch { return 40; }
}

export function setVoiceRange(range: VoiceRange): void {
  try { globalThis.localStorage?.setItem(VOICE_RANGE_PREF_KEY, String(range)); } catch { /* preference only */ }
}

export function clampPoint(p: MapPoint): MapPoint {
  const c = (v: number) => Math.min(VOICE_MAP_SIZE, Math.max(0, Math.round(Number.isFinite(v) ? v : VOICE_MAP_SIZE / 2)));
  return { x: c(p.x), y: c(p.y) };
}

/** Map point → model space (metres). The map's y axis points down, the model's z axis points away from the listener. */
export function toWorld(p: MapPoint): Vec3 {
  return { x: p.x / UNITS_PER_METRE, y: 0, z: p.y / UNITS_PER_METRE };
}

/**
 * Mix for one remote voice. The listener faces "up" the map (towards y = 0); a voice to the right on the map is
 * heard on the right. `null` positions (either side not on the map) mean: centred, full volume.
 */
export function mixFor(self: MapPoint | null, other: MapPoint | null, falloff: FalloffOptions = DEFAULT_FALLOFF): VoiceMix {
  if (!self || !other) return { gain: 1, pan: 0 };
  const a = toWorld(self);
  const b = toWorld(other);
  const dist = Math.hypot(b.x - a.x, b.z - a.z);
  // stereoPan with yaw 0 puts +x (right on the map) on the right. Stereo has no front/back, so the facing only
  // has to agree on left/right with what the listener sees on screen.
  return { gain: gainForDistance(dist, falloff), pan: stereoPan(a, 0, b) };
}

/** A deterministic starting point per user, so two people never start stacked on the same spot. */
export function initialPoint(userId: string): MapPoint {
  let h = 2166136261;
  for (const ch of userId) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  const angle = ((h >>> 0) % 360) * (Math.PI / 180);
  const r = VOICE_MAP_SIZE * 0.25;
  return clampPoint({ x: VOICE_MAP_SIZE / 2 + r * Math.cos(angle), y: VOICE_MAP_SIZE / 2 + r * Math.sin(angle) });
}

/** Leading-edge throttle that always delivers the LAST value of a burst. */
export function throttleLatest<T>(send: (value: T) => void, intervalMs: number, now: () => number = Date.now,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout): (value: T) => void {
  let last = -Infinity;
  let pending: { value: T } | null = null;
  let timer = false;
  return (value: T) => {
    const t = now();
    if (t - last >= intervalMs && !timer) { last = t; send(value); return; }
    pending = { value };
    if (timer) return;
    timer = true;
    schedule(() => {
      timer = false;
      last = now();
      if (pending) { const v = pending.value; pending = null; send(v); }
    }, Math.max(0, intervalMs - (t - last)));
  };
}

type AudioCtor = new () => AudioContext;
interface Chain {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  pan: StereoPannerNode;
  stream: MediaStream;
  radio?: { highpass: BiquadFilterNode; lowpass: BiquadFilterNode };
}

function routeRadio(ctx: AudioContext, chain: Chain, on: boolean): void {
  if (on === Boolean(chain.radio)) return;
  if (on) {
    const highpass = ctx.createBiquadFilter();
    const lowpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = RADIO_PROFILE.lowCutHz;
    lowpass.type = 'lowpass';
    lowpass.frequency.value = RADIO_PROFILE.highCutHz;
    chain.radio = { highpass, lowpass };
    chain.source.disconnect();
    chain.source.connect(highpass);
    highpass.connect(lowpass);
    lowpass.connect(chain.gain);
  } else if (chain.radio) {
    chain.source.disconnect();
    chain.radio.highpass.disconnect();
    chain.radio.lowpass.disconnect();
    chain.radio = undefined;
    chain.source.connect(chain.gain);
  }
}

/** Owns one Web Audio chain per remote stream; never touches the streams' tracks. */
export class SpatialAudioRouter {
  private ctx: AudioContext | null = null;
  private output: GainNode | null = null;
  private sink = '';
  private sinkChange: Promise<unknown> = Promise.resolve();
  private chains = new Map<string, Chain>();

  constructor(private readonly ctor: AudioCtor | null = (globalThis as { AudioContext?: AudioCtor }).AudioContext ?? null) {}

  get available(): boolean { return this.ctor !== null; }

  /** Attach (or re-attach after a stream change) and apply the mix. `volume` is the user's per-person volume. */
  set(key: string, stream: MediaStream, mix: VoiceMix, volume: number): boolean {
    if (!this.ctor) return false;
    try {
      const ctx = this.ctx ??= new this.ctor();
      if (!this.output) {
        this.output = ctx.createGain();
        this.output.gain.value = 0;
        this.output.connect(ctx.destination);
      }
      let chain = this.chains.get(key);
      if (chain && chain.stream !== stream) { this.remove(key); chain = undefined; }
      if (!chain) {
        const source = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        const pan = ctx.createStereoPanner();
        chain = { source, gain, pan, stream };
        this.chains.set(key, chain);
        source.connect(gain); gain.connect(pan); pan.connect(this.output);
      }
      routeRadio(ctx, chain, mix.radio === true);
      chain.gain.gain.value = Math.max(0, Math.min(1, mix.gain)) * Math.max(0, Math.min(1, volume));
      chain.pan.pan.value = Math.max(-1, Math.min(1, mix.pan));
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  remove(key: string): void {
    const chain = this.chains.get(key);
    if (!chain) return;
    chain.source.disconnect(); chain.gain.disconnect(); chain.pan.disconnect();
    chain.radio?.highpass.disconnect();
    chain.radio?.lowpass.disconnect();
    this.chains.delete(key);
  }

  keys(): string[] { return [...this.chains.keys()]; }

  /** Silence both on deafen and while awaiting audio output permission or routing. */
  enableOutput(enabled: boolean): void {
    if (this.output) this.output.gain.value = enabled ? 1 : 0;
  }

  /** Route to the selected speaker before switching off the normal audio elements. */
  async preparePlayback(deviceId: string | null): Promise<boolean> {
    const ctx = this.ctx as (AudioContext & { setSinkId?(id: string): Promise<void> }) | null;
    if (!ctx) return false;
    const target = deviceId ?? '';
    try {
      const switched = this.sinkChange.then(async () => {
        if (ctx !== this.ctx) return false;
        if (target === this.sink) return true;
        if (typeof ctx.setSinkId !== 'function') return false;
        await ctx.setSinkId(target);
        if (ctx !== this.ctx) return false;
        this.sink = target;
        return true;
      });
      this.sinkChange = switched.catch(() => {});
      if (!await switched || ctx !== this.ctx) return false;
      if (ctx.state !== 'running') await ctx.resume();
      return ctx === this.ctx && ctx.state === 'running';
    } catch { return false; }
  }

  close(): void {
    for (const key of [...this.chains.keys()]) this.remove(key);
    this.output?.disconnect();
    this.output = null;
    const ctx = this.ctx;
    this.ctx = null;
    this.sink = '';
    this.sinkChange = Promise.resolve();
    if (ctx) void ctx.close().catch(() => {});
  }
}
