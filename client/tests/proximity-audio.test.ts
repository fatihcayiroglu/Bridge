// X-P8-D: proximity / positional / radio voice maths (client/staging/bridge-core/gaming).
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FALLOFF, RADIO_PROFILE, WORLD_LIMIT, assertFalloff, audiblePeers, checkPosition, distance,
  gainForDistance, quantizePosition, radioPeers, radioShape, stereoPan, type FalloffOptions,
} from '../staging/bridge-core/gaming/proximity-audio.ts';

const origin = { x: 0, y: 0, z: 0 };

describe('position validation (untrusted input)', () => {
  it('accepts a finite in-world position', () => {
    expect(checkPosition({ x: 1, y: -2, z: 3.5 })).toEqual({ ok: true, value: { x: 1, y: -2, z: 3.5 } });
    expect(checkPosition({ x: WORLD_LIMIT, y: 0, z: -WORLD_LIMIT }).ok).toBe(true);
  });

  it('rejects anything else instead of clamping it into plausibility', () => {
    expect(checkPosition(null)).toEqual({ ok: false, reason: 'not_object' });
    expect(checkPosition('x')).toEqual({ ok: false, reason: 'not_object' });
    for (const bad of [{ x: NaN, y: 0, z: 0 }, { x: Infinity, y: 0, z: 0 }, { x: '1', y: 0, z: 0 }, { x: 0, y: 0 }, {}]) {
      expect(checkPosition(bad)).toEqual({ ok: false, reason: 'not_finite' });
    }
    expect(checkPosition({ x: WORLD_LIMIT + 1, y: 0, z: 0 })).toEqual({ ok: false, reason: 'out_of_world' });
  });
});

describe('distance falloff', () => {
  it('is full volume inside the reference distance and silent at/after the maximum', () => {
    for (const model of ['linear', 'inverse', 'exponential'] as const) {
      const o: FalloffOptions = { refDistance: 2, maxDistance: 20, model, rolloff: 1 };
      expect(gainForDistance(0, o)).toBe(1);
      expect(gainForDistance(2, o)).toBe(1);
      expect(gainForDistance(20, o)).toBe(0);
      expect(gainForDistance(999, o)).toBe(0);
    }
  });

  it('decreases monotonically with distance for every model', () => {
    for (const model of ['linear', 'inverse', 'exponential'] as const) {
      const o: FalloffOptions = { refDistance: 1, maxDistance: 50, model, rolloff: 1 };
      let prev = 1;
      for (let d = 1; d < 50; d += 1.7) {
        const g = gainForDistance(d, o);
        expect(g).toBeLessThanOrEqual(prev + 1e-12);
        expect(g).toBeGreaterThanOrEqual(0);
        prev = g;
      }
    }
  });

  it('matches the Web Audio formulas at a known point', () => {
    expect(gainForDistance(6, { refDistance: 2, maxDistance: 100, model: 'inverse', rolloff: 1 })).toBeCloseTo(2 / (2 + 4), 10);
    expect(gainForDistance(6, { refDistance: 2, maxDistance: 100, model: 'exponential', rolloff: 1 })).toBeCloseTo(1 / 3, 10);
    expect(gainForDistance(11, { refDistance: 2, maxDistance: 20, model: 'linear', rolloff: 1 })).toBeCloseTo(1 - 9 / 18, 10);
    expect(gainForDistance(6, { refDistance: 2, maxDistance: 100, model: 'inverse', rolloff: 0 })).toBe(1);
  });

  it('treats a bad distance as silence and clamps the linear model at zero', () => {
    expect(gainForDistance(NaN)).toBe(0);
    expect(gainForDistance(-1)).toBe(0);
    expect(gainForDistance(10, { refDistance: 1, maxDistance: 100, model: 'linear', rolloff: 50 })).toBe(0);
  });

  it('refuses nonsense configuration loudly', () => {
    expect(() => assertFalloff(DEFAULT_FALLOFF)).not.toThrow();
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, refDistance: 0 })).toThrow(RangeError);
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, refDistance: NaN })).toThrow(RangeError);
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, maxDistance: 1 })).toThrow(RangeError);
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, maxDistance: Infinity })).toThrow(RangeError);
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, rolloff: -1 })).toThrow(RangeError);
    expect(() => gainForDistance(1, { ...DEFAULT_FALLOFF, model: 'cubic' as never })).toThrow(RangeError);
  });
});

describe('stereo pan', () => {
  it('pans toward the side the source is on, for a listener facing +z', () => {
    expect(stereoPan(origin, 0, { x: 5, y: 0, z: 0 })).toBeCloseTo(1, 10);
    expect(stereoPan(origin, 0, { x: -5, y: 0, z: 0 })).toBeCloseTo(-1, 10);
    expect(stereoPan(origin, 0, { x: 0, y: 0, z: 5 })).toBe(0);     // ahead
    expect(stereoPan(origin, 0, { x: 0, y: 0, z: -5 })).toBe(0);    // behind
  });

  it('follows the listener turning: facing +x puts +z on the left', () => {
    expect(stereoPan(origin, Math.PI / 2, { x: 0, y: 0, z: 5 })).toBeCloseTo(-1, 10);
    expect(stereoPan(origin, Math.PI / 2, { x: 0, y: 0, z: -5 })).toBeCloseTo(1, 10);
  });

  it('is 0 for a coincident source or a non-finite yaw, and stays within [-1, 1]', () => {
    expect(stereoPan(origin, 0, origin)).toBe(0);
    expect(stereoPan(origin, NaN, { x: 5, y: 0, z: 0 })).toBe(0);
    for (let a = 0; a < 6.3; a += 0.37) {
      const p = stereoPan({ x: 1, y: 2, z: 3 }, a, { x: -4, y: 0, z: 9 });
      expect(p).toBeGreaterThanOrEqual(-1);
      expect(p).toBeLessThanOrEqual(1);
    }
  });
});

describe('audiblePeers', () => {
  const o: FalloffOptions = { refDistance: 1, maxDistance: 10, model: 'linear', rolloff: 1 };
  const peers = [
    { id: 'far', position: { x: 50, y: 0, z: 0 } },
    { id: 'b', position: { x: 3, y: 0, z: 0 } },
    { id: 'a', position: { x: 0, y: 0, z: 3 } },        // same distance as b
    { id: 'near', position: { x: 1, y: 0, z: 0 } },
    { id: 'bad', position: { x: NaN, y: 0, z: 0 } },
  ];

  it('returns only peers in range, nearest first, ties broken by id, invalid positions skipped', () => {
    const out = audiblePeers(origin, 0, peers, o);
    expect(out.map((p) => p.id)).toEqual(['near', 'a', 'b']);
    expect(out[0].gain).toBe(1);
    expect(out[1].gain).toBeCloseTo(1 - 2 / 9, 10);
    expect(out.every((p) => p.gain > 0 && p.gain <= 1)).toBe(true);
    expect(out[2].pan).toBeCloseTo(1, 10);
  });

  it('caps the number of peers and never returns a negative or oversize count', () => {
    expect(audiblePeers(origin, 0, peers, o, 2).map((p) => p.id)).toEqual(['near', 'a']);
    expect(audiblePeers(origin, 0, peers, o, 0)).toEqual([]);
    expect(audiblePeers(origin, 0, peers, o, -5)).toEqual([]);
    const crowd = Array.from({ length: 500 }, (_, i) => ({ id: `p${i}`, position: { x: 1 + i * 0.001, y: 0, z: 0 } }));
    expect(audiblePeers(origin, 0, crowd, o, 10_000)).toHaveLength(256);
  });

  it('is empty for no peers and refuses a bad configuration', () => {
    expect(audiblePeers(origin, 0, [], o)).toEqual([]);
    expect(() => audiblePeers(origin, 0, peers, { ...o, refDistance: -1 })).toThrow(RangeError);
  });

  it('distance is Euclidean in 3D', () => {
    expect(distance({ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 2 })).toBe(3);
  });
});

describe('position quantization (privacy)', () => {
  it('snaps to the grid, never leaving -0', () => {
    expect(quantizePosition({ x: 1.26, y: -0.2, z: 7.9 }, 0.5)).toEqual({ x: 1.5, y: 0, z: 8 });
    expect(Object.is(quantizePosition({ x: -0.01, y: 0, z: 0 }, 1).x, 0)).toBe(true);
    expect(quantizePosition({ x: 12, y: 12, z: 12 }, 10)).toEqual({ x: 10, y: 10, z: 10 });
  });

  it('two nearby but different positions in one cell become identical (no fine tracking)', () => {
    expect(quantizePosition({ x: 10.1, y: 0, z: 10.2 }, 5)).toEqual(quantizePosition({ x: 11.9, y: 0, z: 12.0 }, 5));
  });

  it('rejects a non-positive or non-finite grid', () => {
    for (const g of [0, -1, NaN, Infinity]) expect(() => quantizePosition(origin, g)).toThrow(RangeError);
  });
});

describe('radio', () => {
  it('reaches the same group regardless of distance, excludes self, sorted and capped', () => {
    const group = new Map([['c', 'red'], ['a', 'red'], ['me', 'red'], ['z', 'blue']]);
    expect(radioPeers('me', group, 'red')).toEqual(['a', 'c']);
    expect(radioPeers('me', group, 'red', 1)).toEqual(['a']);
    expect(radioPeers('me', group, 'red', -1)).toEqual([]);
    expect(radioPeers('me', group, 'green')).toEqual([]);
  });

  it('soft clips: bounded, odd-symmetric, monotonic, identity with no drive, tolerant of junk', () => {
    expect(radioShape(0.7, 0)).toBe(0.7);
    let prev = -2;
    for (let s = -1; s <= 1.0001; s += 0.05) {
      const y = radioShape(s, RADIO_PROFILE.drive);
      expect(Math.abs(y)).toBeLessThanOrEqual(1 + 1e-12);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(radioShape(-s, RADIO_PROFILE.drive)).toBeCloseTo(-y, 10);
      prev = y;
    }
    expect(radioShape(NaN, 0.5)).toBe(0);
    expect(radioShape(5, 0.5)).toBeCloseTo(1, 10);
    expect(radioShape(0.5, 99)).toBeCloseTo(radioShape(0.5, 1), 10);
    expect(radioShape(0.5, -3)).toBe(0.5);
    expect(RADIO_PROFILE.lowCutHz).toBeLessThan(RADIO_PROFILE.highCutHz);
  });
});
