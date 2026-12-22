/**
 * Voice-message waveform codec (P8-07).
 *
 * A waveform is a fixed-size list of amplitude bars (integers 0..255) that a
 * client renders while a voice message plays. The client computes it from the
 * recording; the server never decodes audio for this, so it only has to treat
 * the value as untrusted input: bounded length, bounded range, no hidden data.
 *
 * Wire format on upload: a comma-separated list of integers ("0,12,255") or a
 * JSON array of integers. Stored/served format: base64 of one byte per bar.
 */

/** Bars a client is expected to send. Fewer is allowed (short clips); more is not. */
export const WAVEFORM_MAX_BARS = 64;
export const WAVEFORM_MIN_BARS = 1;

export type WaveformParse =
  | { ok: true; bars: number[] }
  | { ok: false; reason: 'empty' | 'too_long' | 'too_short' | 'not_integer' | 'out_of_range' | 'bad_type' };

function parseBars(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '') return [];
  if (text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return text.split(',').map((part) => part.trim());
}

/** Validates untrusted client input. Never throws. */
export function parseWaveform(raw: unknown): WaveformParse {
  const items = parseBars(raw);
  if (items === null) return { ok: false, reason: 'bad_type' };
  if (items.length === 0) return { ok: false, reason: 'empty' };
  if (items.length < WAVEFORM_MIN_BARS) return { ok: false, reason: 'too_short' };
  if (items.length > WAVEFORM_MAX_BARS) return { ok: false, reason: 'too_long' };
  const bars: number[] = [];
  for (const item of items) {
    let value: number;
    if (typeof item === 'number') value = item;
    else if (typeof item === 'string' && /^\d{1,3}$/.test(item)) value = Number(item);
    else return { ok: false, reason: 'not_integer' };
    if (!Number.isInteger(value)) return { ok: false, reason: 'not_integer' };
    if (value < 0 || value > 255) return { ok: false, reason: 'out_of_range' };
    bars.push(value);
  }
  return { ok: true, bars };
}

/**
 * Reduces PCM samples (floats in -1..1) to `barCount` peak bars scaled to 0..255.
 * Each bar is the peak absolute amplitude of its bucket. Silence yields zeros;
 * the result is not normalised to the loudest bar, so quiet clips stay quiet.
 */
export function peaksFromSamples(samples: ArrayLike<number>, barCount: number = WAVEFORM_MAX_BARS): number[] {
  const count = Math.min(Math.max(Math.trunc(barCount) || 0, WAVEFORM_MIN_BARS), WAVEFORM_MAX_BARS);
  const bars = new Array<number>(count).fill(0);
  const length = samples.length;
  if (length === 0) return bars;
  for (let bar = 0; bar < count; bar++) {
    const start = Math.floor((bar * length) / count);
    const end = Math.max(start + 1, Math.floor(((bar + 1) * length) / count));
    let peak = 0;
    for (let i = start; i < end && i < length; i++) {
      const sample = Number(samples[i]);
      if (!Number.isFinite(sample)) continue;
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
    }
    bars[bar] = Math.min(255, Math.round(Math.min(peak, 1) * 255));
  }
  return bars;
}

/** Compact storage form: one byte per bar, base64. */
export function encodeWaveform(bars: readonly number[]): string {
  const parsed = parseWaveform([...bars]);
  if (!parsed.ok) throw new Error(`invalid waveform: ${parsed.reason}`);
  return Buffer.from(Uint8Array.from(parsed.bars)).toString('base64');
}

/** Inverse of {@link encodeWaveform}. Returns null for anything that is not a valid stored waveform. */
export function decodeWaveform(encoded: unknown): number[] | null {
  if (typeof encoded !== 'string' || encoded === '') return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < WAVEFORM_MIN_BARS || bytes.length > WAVEFORM_MAX_BARS) return null;
  // Reject non-canonical padding/alphabet so the stored form is unique per waveform.
  if (bytes.toString('base64') !== encoded) return null;
  return Array.from(bytes);
}
