// D10-18-11 audio mixer and D10-18-12 audio filters — the sound a share from Studio sends and records.
//
// Each source (the shared screen's sound, a second input such as music or an instrument) has its own strip: a
// volume, mute, a level meter, and filters — a low cut for rumble and hum, a three-band equaliser, a compressor
// that evens out loud and quiet, and a noise gate that closes below a level. Everything happens in this browser's
// Web Audio; nothing is sent anywhere until a share sends the mix. The microphone is not a strip here: it already
// goes to the call by its own way, with its own processing, and mixing it in again would make others hear it twice.

export interface StripFilters {
  lowCut: boolean;
  /** dB for the low, middle and high band, each -12 to 12. */
  eq: { low: number; mid: number; high: number };
  compressor: boolean;
  /** The gate closes below this level (dBFS, -80 to 0); null leaves it open. */
  gate: number | null;
}

export interface StripState { id: string; gain: number; muted: boolean; filters: StripFilters }

export const DEFAULT_FILTERS: Readonly<StripFilters> = Object.freeze({ lowCut: false, eq: { low: 0, mid: 0, high: 0 }, compressor: false, gate: null });

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : 0));

export function normalizeFilters(raw: Partial<StripFilters> | undefined): StripFilters {
  const eq = raw?.eq ?? DEFAULT_FILTERS.eq;
  return {
    lowCut: raw?.lowCut === true,
    eq: { low: clamp(eq.low, -12, 12), mid: clamp(eq.mid, -12, 12), high: clamp(eq.high, -12, 12) },
    compressor: raw?.compressor === true,
    gate: typeof raw?.gate === 'number' && Number.isFinite(raw.gate) ? clamp(raw.gate, -80, 0) : null,
  };
}

/** The level of a block of samples, in dBFS (-100 for silence). */
export function levelDb(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}

/** Whether a gate is open: above its level it opens at once; below, it closes after `holdMs`, so words are not cut. */
export function gateOpen(level: number, threshold: number | null, wasOpen: boolean, quietForMs: number, holdMs = 200): boolean {
  if (threshold === null) return true;
  if (level >= threshold) return true;
  return wasOpen && quietForMs < holdMs;
}

interface Strip {
  state: StripState;
  source: MediaStreamAudioSourceNode;
  lowCut: BiquadFilterNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  compressor: DynamicsCompressorNode;
  gate: GainNode;
  volume: GainNode;
  meter: AnalyserNode;
  buffer: Float32Array;
  gateIsOpen: boolean;
  quietSince: number;
}

export interface Mixer {
  addSource(id: string, stream: MediaStream): boolean;
  removeSource(id: string): void;
  setGain(id: string, gain: number): void;
  setMuted(id: string, muted: boolean): void;
  setFilters(id: string, filters: Partial<StripFilters>): void;
  strips(): StripState[];
  /** Levels in dBFS by source, measured now (after the filters, before the volume). */
  levels(): Record<string, number>;
  /** A new track of the mix: a share or a recording that ends stops its track, and the next one gets a fresh one. */
  output(): MediaStreamTrack | null;
  close(): void;
}

type Ctx = Pick<AudioContext, 'createMediaStreamSource' | 'createBiquadFilter' | 'createDynamicsCompressor' | 'createGain' | 'createAnalyser' | 'createMediaStreamDestination' | 'currentTime' | 'close'>;

export function createMixer(ctx: Ctx, now: () => number = () => performance.now()): Mixer {
  const strips = new Map<string, Strip>();
  const bus = ctx.createGain();
  // A share and a recording can run at once; each has its own track of the same mix.
  const destinations = new Set<MediaStreamAudioDestinationNode>();
  let gateTimer: ReturnType<typeof setInterval> | null = null;

  function wire(strip: Strip): void {
    const f = strip.state.filters;
    strip.lowCut.frequency.value = f.lowCut ? 90 : 10;
    strip.low.gain.value = f.eq.low;
    strip.mid.gain.value = f.eq.mid;
    strip.high.gain.value = f.eq.high;
    // A compressor that is off is set to do nothing, so the chain never has to be rebuilt.
    strip.compressor.threshold.value = f.compressor ? -24 : 0;
    strip.compressor.ratio.value = f.compressor ? 4 : 1;
    strip.volume.gain.value = strip.state.muted ? 0 : strip.state.gain;
  }

  function runGates(): void {
    const at = now();
    for (const strip of strips.values()) {
      const threshold = strip.state.filters.gate;
      strip.meter.getFloatTimeDomainData(strip.buffer as Float32Array<ArrayBuffer>);
      const level = levelDb(strip.buffer);
      if (level >= (threshold ?? -Infinity)) strip.quietSince = at;
      const open = gateOpen(level, threshold, strip.gateIsOpen, at - strip.quietSince);
      if (open !== strip.gateIsOpen) {
        strip.gateIsOpen = open;
        // A short ramp, so the gate does not click.
        strip.gate.gain.setTargetAtTime(open ? 1 : 0, ctx.currentTime, open ? 0.005 : 0.05);
      }
    }
  }

  function syncGateTimer(): void {
    const any = [...strips.values()].some((s) => s.state.filters.gate !== null);
    if (any && !gateTimer) gateTimer = setInterval(runGates, 20);
    if (!any && gateTimer) { clearInterval(gateTimer); gateTimer = null; }
  }

  const mixer: Mixer = {
    addSource(id, stream) {
      if (strips.has(id) || stream.getAudioTracks().length === 0) return false;
      const source = ctx.createMediaStreamSource(stream);
      const lowCut = ctx.createBiquadFilter(); lowCut.type = 'highpass'; lowCut.Q.value = 0.7;
      const low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 200;
      const mid = ctx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1200; mid.Q.value = 0.9;
      const high = ctx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 5000;
      const compressor = ctx.createDynamicsCompressor();
      compressor.knee.value = 6; compressor.attack.value = 0.005; compressor.release.value = 0.2;
      const gate = ctx.createGain();
      const meter = ctx.createAnalyser(); meter.fftSize = 1024;
      const volume = ctx.createGain();
      source.connect(lowCut); lowCut.connect(low); low.connect(mid); mid.connect(high); high.connect(compressor);
      compressor.connect(gate); gate.connect(meter); gate.connect(volume); volume.connect(bus);
      const strip: Strip = { state: { id, gain: 1, muted: false, filters: normalizeFilters(undefined) }, source, lowCut, low, mid, high, compressor, gate, volume, meter, buffer: new Float32Array(meter.fftSize), gateIsOpen: true, quietSince: now() };
      strips.set(id, strip);
      wire(strip);
      return true;
    },
    removeSource(id) {
      const strip = strips.get(id);
      if (!strip) return;
      strip.source.disconnect();
      strip.volume.disconnect();
      strips.delete(id);
      syncGateTimer();
    },
    setGain(id, gain) { const s = strips.get(id); if (s) { s.state = { ...s.state, gain: clamp(gain, 0, 2) }; wire(s); } },
    setMuted(id, muted) { const s = strips.get(id); if (s) { s.state = { ...s.state, muted }; wire(s); } },
    setFilters(id, filters) {
      const s = strips.get(id);
      if (!s) return;
      s.state = { ...s.state, filters: normalizeFilters({ ...s.state.filters, ...filters, eq: { ...s.state.filters.eq, ...(filters.eq ?? {}) } }) };
      if (s.state.filters.gate === null && !s.gateIsOpen) { s.gateIsOpen = true; s.gate.gain.setTargetAtTime(1, ctx.currentTime, 0.005); }
      wire(s);
      syncGateTimer();
    },
    strips: () => [...strips.values()].map((s) => ({ ...s.state, filters: { ...s.state.filters, eq: { ...s.state.filters.eq } } })),
    levels() {
      const out: Record<string, number> = {};
      for (const [id, strip] of strips) { strip.meter.getFloatTimeDomainData(strip.buffer as Float32Array<ArrayBuffer>); out[id] = levelDb(strip.buffer); }
      return out;
    },
    output() {
      if (strips.size === 0) return null;
      // Tracks that have ended (their share or recording is over) let go of their part of the mix.
      for (const old of destinations) {
        if (old.stream.getAudioTracks().every((track) => track.readyState === 'ended')) { bus.disconnect(old); destinations.delete(old); }
      }
      const destination = ctx.createMediaStreamDestination();
      bus.connect(destination);
      destinations.add(destination);
      return destination.stream.getAudioTracks()[0] ?? null;
    },
    close() {
      if (gateTimer) clearInterval(gateTimer);
      gateTimer = null;
      for (const id of [...strips.keys()]) mixer.removeSource(id);
      void ctx.close().catch(() => undefined);
    },
  };
  return mixer;
}
