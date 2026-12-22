import {
  WAVEFORM_MAX_BARS,
  decodeWaveform,
  encodeWaveform,
  parseWaveform,
  peaksFromSamples,
} from '../lib/voiceWaveform';

describe('parseWaveform', () => {
  it('accepts a comma-separated list, a JSON array and a number array', () => {
    expect(parseWaveform('0, 12,255')).toEqual({ ok: true, bars: [0, 12, 255] });
    expect(parseWaveform('[1,2,3]')).toEqual({ ok: true, bars: [1, 2, 3] });
    expect(parseWaveform([7, 8])).toEqual({ ok: true, bars: [7, 8] });
  });

  it('rejects empty input', () => {
    expect(parseWaveform('')).toEqual({ ok: false, reason: 'empty' });
    expect(parseWaveform('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(parseWaveform([])).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects more than the maximum number of bars and accepts exactly the maximum', () => {
    const max = Array.from({ length: WAVEFORM_MAX_BARS }, (_, i) => i);
    expect(parseWaveform(max).ok).toBe(true);
    expect(parseWaveform([...max, 1])).toEqual({ ok: false, reason: 'too_long' });
  });

  it('rejects non-integers, signs, exponents and oversized tokens', () => {
    for (const bad of ['1.5', '-1', '+3', '1e2', '0x10', 'abc', '1000', '1,,2', '1, ,2']) {
      const result = parseWaveform(bad);
      expect(result.ok).toBe(false);
    }
    expect(parseWaveform([1.5])).toEqual({ ok: false, reason: 'not_integer' });
    expect(parseWaveform([NaN])).toEqual({ ok: false, reason: 'not_integer' });
    expect(parseWaveform([Infinity])).toEqual({ ok: false, reason: 'not_integer' });
    expect(parseWaveform(['5'])).toEqual({ ok: true, bars: [5] });
    expect(parseWaveform([{}])).toEqual({ ok: false, reason: 'not_integer' });
  });

  it('rejects values outside 0..255', () => {
    expect(parseWaveform([256])).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parseWaveform([-1])).toEqual({ ok: false, reason: 'out_of_range' });
  });

  it('rejects wrong types and malformed JSON without throwing', () => {
    expect(parseWaveform(undefined)).toEqual({ ok: false, reason: 'bad_type' });
    expect(parseWaveform(42)).toEqual({ ok: false, reason: 'bad_type' });
    expect(parseWaveform({ length: 3 })).toEqual({ ok: false, reason: 'bad_type' });
    expect(parseWaveform('[1,2')).toEqual({ ok: false, reason: 'bad_type' });
    expect(parseWaveform('{"a":1}')).toEqual({ ok: false, reason: 'not_integer' });
    expect(parseWaveform('[[1]]')).toEqual({ ok: false, reason: 'not_integer' });
  });
});

describe('peaksFromSamples', () => {
  it('returns zeros for silence and for no samples', () => {
    expect(peaksFromSamples(new Float32Array(640), 4)).toEqual([0, 0, 0, 0]);
    expect(peaksFromSamples([], 4)).toEqual([0, 0, 0, 0]);
  });

  it('takes the peak absolute amplitude of each bucket, unnormalised', () => {
    const samples = [0, 0.5, 0, 0, 0, -1, 0, 0.1];
    expect(peaksFromSamples(samples, 4)).toEqual([128, 0, 255, 26]);
  });

  it('clamps out-of-range samples and ignores non-finite ones', () => {
    expect(peaksFromSamples([2, NaN, -3, Infinity], 2)).toEqual([255, 255]);
    expect(peaksFromSamples([NaN, NaN], 2)).toEqual([0, 0]);
  });

  it('bounds the bar count and gives every bar at least one sample', () => {
    expect(peaksFromSamples([0.5], 64)).toHaveLength(64);
    expect(peaksFromSamples([0.5, 0.5], 1000)).toHaveLength(WAVEFORM_MAX_BARS);
    expect(peaksFromSamples([0.5], 0)).toHaveLength(1);
    expect(peaksFromSamples([0.5], Number.NaN)).toHaveLength(1);
    expect(peaksFromSamples([1, 1, 1], 64).filter((v) => v > 0).length).toBeGreaterThan(0);
  });

  it('produces output that parseWaveform accepts', () => {
    const samples = Array.from({ length: 4800 }, (_, i) => Math.sin(i / 20) * 0.8);
    const parsed = parseWaveform(peaksFromSamples(samples));
    expect(parsed.ok).toBe(true);
  });
});

describe('encodeWaveform / decodeWaveform', () => {
  it('round-trips every valid length', () => {
    for (const length of [1, 2, 3, 32, 63, 64]) {
      const bars = Array.from({ length }, (_, i) => (i * 37) % 256);
      expect(decodeWaveform(encodeWaveform(bars))).toEqual(bars);
    }
  });

  it('refuses to encode an invalid waveform', () => {
    expect(() => encodeWaveform([])).toThrow('empty');
    expect(() => encodeWaveform([300])).toThrow('out_of_range');
  });

  it('rejects stored values that are not canonical base64 of 1..64 bytes', () => {
    expect(decodeWaveform(undefined)).toBeNull();
    expect(decodeWaveform('')).toBeNull();
    expect(decodeWaveform('not base64!')).toBeNull();
    expect(decodeWaveform(Buffer.alloc(65).toString('base64'))).toBeNull();
    expect(decodeWaveform('AQ')).toBeNull(); // missing padding is not canonical
    expect(decodeWaveform('AR==')).toBeNull(); // non-canonical trailing bits
    expect(decodeWaveform(42)).toBeNull();
  });
});
