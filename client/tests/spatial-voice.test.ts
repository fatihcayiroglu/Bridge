// P8-06 / X-P8-D — spatial voice: mixing math, preference, throttle and the Web Audio router.
import { describe, it, expect, vi } from 'vitest';
import {
  SpatialAudioRouter, SPATIAL_PREF_KEY, UNITS_PER_METRE, VOICE_MAP_SIZE, clampPoint, initialPoint, mixFor,
  setSpatialEnabled, spatialEnabled, throttleLatest, toWorld,
} from '../js/core/voice/spatial-voice.ts';

describe('mixFor', () => {
  it('is centred at full volume when either side is not on the map', () => {
    expect(mixFor(null, { x: 1, y: 1 })).toEqual({ gain: 1, pan: 0 });
    expect(mixFor({ x: 1, y: 1 }, null)).toEqual({ gain: 1, pan: 0 });
  });

  it('a voice to the right on the map is heard on the right, to the left on the left, ahead in the centre', () => {
    const me = { x: 500, y: 500 };
    expect(mixFor(me, { x: 600, y: 500 }).pan).toBeCloseTo(1);
    expect(mixFor(me, { x: 400, y: 500 }).pan).toBeCloseTo(-1);
    expect(mixFor(me, { x: 500, y: 300 }).pan).toBeCloseTo(0);
    expect(mixFor(me, { x: 500, y: 700 }).pan).toBeCloseTo(0);
  });

  it('gets quieter with distance and is silent across the whole map', () => {
    const me = { x: 0, y: 0 };
    const near = mixFor(me, { x: 0, y: 25 }).gain;
    const mid = mixFor(me, { x: 0, y: 300 }).gain;
    expect(near).toBe(1); // inside the reference distance (2 m = 50 units)
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(near);
    expect(mixFor(me, { x: VOICE_MAP_SIZE, y: VOICE_MAP_SIZE }).gain).toBe(0); // beyond 40 m
    expect(mixFor(me, me)).toEqual({ gain: 1, pan: 0 });
  });

  it('maps map units to the model at 25 units per metre', () => {
    expect(UNITS_PER_METRE).toBe(25);
    expect(toWorld({ x: 250, y: 500 })).toEqual({ x: 10, y: 0, z: 20 });
  });
});

describe('map helpers', () => {
  it('clamps and rounds points, and replaces non-finite values with the centre', () => {
    expect(clampPoint({ x: -5, y: 1200.4 })).toEqual({ x: 0, y: 1000 });
    expect(clampPoint({ x: 10.6, y: Number.NaN })).toEqual({ x: 11, y: 500 });
  });

  it('gives each user a stable start on a ring, different users usually different spots', () => {
    const a = initialPoint('user-a');
    expect(initialPoint('user-a')).toEqual(a);
    expect(initialPoint('user-b')).not.toEqual(a);
    const r = Math.hypot(a.x - 500, a.y - 500);
    expect(r).toBeGreaterThan(245);
    expect(r).toBeLessThan(255);
  });

  it('stores the preference only as on/absent and survives a broken storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
    expect(spatialEnabled(storage)).toBe(false);
    setSpatialEnabled(true, storage);
    expect(store.get(SPATIAL_PREF_KEY)).toBe('on');
    expect(spatialEnabled(storage)).toBe(true);
    setSpatialEnabled(false, storage);
    expect(store.has(SPATIAL_PREF_KEY)).toBe(false);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
    expect(spatialEnabled(broken)).toBe(false);
    expect(() => setSpatialEnabled(true, broken)).not.toThrow();
    expect(spatialEnabled(null)).toBe(false);
    setSpatialEnabled(true, null);
    localStorage.removeItem(SPATIAL_PREF_KEY);
    expect(spatialEnabled()).toBe(false);
  });
});

describe('throttleLatest', () => {
  it('sends the first value at once, at most one per interval, and always the last value of a burst', () => {
    let now = 0;
    const timers: Array<() => void> = [];
    const sent: number[] = [];
    const send = throttleLatest<number>((v) => sent.push(v), 250, () => now, (fn) => { timers.push(fn); });
    send(1);
    send(2); send(3); send(4);
    expect(sent).toEqual([1]);
    expect(timers).toHaveLength(1);
    now = 250; timers.shift()!();
    expect(sent).toEqual([1, 4]);
    now = 600; send(5);
    expect(sent).toEqual([1, 4, 5]);
  });

  it('defaults to real timers', async () => {
    vi.useFakeTimers();
    try {
      const sent: number[] = [];
      const send = throttleLatest<number>((v) => sent.push(v), 100);
      send(1); send(2);
      expect(sent).toEqual([1]);
      vi.advanceTimersByTime(100);
      expect(sent).toEqual([1, 2]);
    } finally { vi.useRealTimers(); }
  });
});

class FakeNode {
  connected: FakeNode[] = [];
  disconnected = 0;
  connect(n: FakeNode) { this.connected.push(n); }
  disconnect() { this.disconnected += 1; }
}
class FakeContext {
  static instances: FakeContext[] = [];
  destination = new FakeNode();
  state = 'running';
  sinks: string[] = [];
  closed = false;
  sources: Array<FakeNode & { stream: MediaStream }> = [];
  filters: Array<FakeNode & { type: string; frequency: { value: number } }> = [];
  constructor() { FakeContext.instances.push(this); }
  createMediaStreamSource(stream: MediaStream) { const n = Object.assign(new FakeNode(), { stream }); this.sources.push(n); return n; }
  createGain() { return Object.assign(new FakeNode(), { gain: { value: 1 } }); }
  createStereoPanner() { return Object.assign(new FakeNode(), { pan: { value: 0 } }); }
  createBiquadFilter() {
    const filter = Object.assign(new FakeNode(), { type: '', frequency: { value: 0 } });
    this.filters.push(filter);
    return filter;
  }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { this.closed = true; return Promise.resolve(); }
  setSinkId(id: string) { this.sinks.push(id); return Promise.resolve(); }
}

describe('SpatialAudioRouter', () => {
  const stream = (id: string) => ({ id } as unknown as MediaStream);

  it('builds source → gain → panner → destination per voice and applies mix × personal volume, clamped', () => {
    FakeContext.instances = [];
    const r = new SpatialAudioRouter(FakeContext as never);
    expect(r.available).toBe(true);
    const s1 = stream('s1');
    r.set('a', s1, { gain: 0.5, pan: 0.4 }, 0.5);
    const ctx = FakeContext.instances[0]!;
    const source = ctx.sources[0]!;
    const gain = source.connected[0] as FakeNode & { gain: { value: number } };
    const pan = gain.connected[0] as FakeNode & { pan: { value: number } };
    const output = pan.connected[0] as FakeNode & { gain: { value: number } };
    expect(output.connected[0]).toBe(ctx.destination);
    expect(output.gain.value).toBe(0);
    expect(gain.gain.value).toBe(0.25);
    expect(pan.pan.value).toBeCloseTo(0.4);
    r.set('a', s1, { gain: 3, pan: -7 }, 2);
    expect(ctx.sources).toHaveLength(1); // same stream: reused, no second chain
    expect(gain.gain.value).toBe(1);
    expect(pan.pan.value).toBe(-1);
    r.set('a', s1, { gain: -1, pan: 0 }, -1);
    expect(gain.gain.value).toBe(0);
    expect(r.keys()).toEqual(['a']);
  });

  it('rebuilds a chain when the stream changes, removes and closes cleanly, and never touches unknown keys', () => {
    FakeContext.instances = [];
    const r = new SpatialAudioRouter(FakeContext as never);
    r.set('a', stream('s1'), { gain: 1, pan: 0 }, 1);
    const first = FakeContext.instances[0]!.sources[0]!;
    r.set('a', stream('s2'), { gain: 1, pan: 0 }, 1);
    expect(first.disconnected).toBe(1);
    expect(FakeContext.instances[0]!.sources).toHaveLength(2);
    r.remove('missing');
    r.set('b', stream('s3'), { gain: 1, pan: 0 }, 1);
    r.close();
    expect(r.keys()).toEqual([]);
    expect(FakeContext.instances[0]!.closed).toBe(true);
    r.close(); // second close is harmless
  });

  it('silences output, follows the selected speaker and resets to the default speaker', async () => {
    FakeContext.instances = [];
    const r = new SpatialAudioRouter(FakeContext as never);
    r.enableOutput(false);
    expect(await r.preparePlayback('spk')).toBe(false);
    expect(FakeContext.instances).toHaveLength(0);
    r.set('a', stream('s1'), { gain: 1, pan: 0 }, 1);
    const ctx = FakeContext.instances[0]!;
    const output = ctx.sources[0]!.connected[0]!.connected[0]!.connected[0] as FakeNode & { gain: { value: number } };
    await ctx.suspend();
    expect(await r.preparePlayback('spk')).toBe(true);
    expect(ctx.state).toBe('running');
    r.enableOutput(true);
    expect(output.gain.value).toBe(1);
    r.enableOutput(false);
    expect(output.gain.value).toBe(0);
    expect(await r.preparePlayback(null)).toBe(true);
    expect(ctx.sinks).toEqual(['spk', '']);
    (ctx as { setSinkId?: unknown }).setSinkId = undefined;
    expect(await r.preparePlayback('other')).toBe(false);
  });

  it('reports an unsupported audio graph without mutating the remote media stream', () => {
    FakeContext.instances = [];
    class MissingPanner extends FakeContext {
      override createStereoPanner(): never { throw new Error('unsupported'); }
    }
    const r = new SpatialAudioRouter(MissingPanner as never);
    expect(r.set('a', stream('s1'), { gain: 1, pan: 0 }, 1)).toBe(false);
    expect(r.keys()).toEqual([]);
    expect(FakeContext.instances[0]!.closed).toBe(true);
  });

  it('adds and removes band filters on the same voice chain without reconnecting the media stream', () => {
    FakeContext.instances = [];
    const r = new SpatialAudioRouter(FakeContext as never);
    const shared = stream('s1');
    expect(r.set('peer', shared, { gain: 0.9, pan: 0, radio: true }, 0.5)).toBe(true);
    const ctx = FakeContext.instances[0]!;
    expect(ctx.filters.map(({ type, frequency }) => [type, frequency.value])).toEqual([['highpass', 300], ['lowpass', 3400]]);
    const source = ctx.sources[0]!;
    expect(source.connected.at(-1)).toBe(ctx.filters[0]);
    expect(ctx.filters[0]?.connected[0]).toBe(ctx.filters[1]);
    r.set('peer', shared, { gain: 1, pan: 1 }, 0.5);
    expect(ctx.filters.map(filter => filter.disconnected)).toEqual([1, 1]);
    expect(source.connected.at(-1)).toBe(source.connected[0]);
    expect(ctx.sources).toHaveLength(1);
  });

  it('is unavailable without Web Audio and then never builds anything', () => {
    const r = new SpatialAudioRouter(null);
    expect(r.available).toBe(false);
    r.set('a', stream('s1'), { gain: 1, pan: 0 }, 1);
    expect(r.keys()).toEqual([]);
    expect(new SpatialAudioRouter().available).toBe(typeof (globalThis as { AudioContext?: unknown }).AudioContext === 'function');
  });
});
