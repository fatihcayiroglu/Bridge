// client/js/core/voice/voice-waveform.ts
//
// P8-07 — waveform helpers for voice messages. Mirrors the server codec
// (server/lib/voiceWaveform.ts): at most 64 bars, each an integer 0..255.
// Upload sends a comma list; the server stores/returns canonical base64 of one
// byte per bar. Pure functions, no DOM.

export const WAVEFORM_MAX_BARS = 64;

/** Reduces amplitude samples (0..1, magnitude) to at most `barCount` peak bars (0..255). */
export function reduceLevels(levels: ArrayLike<number>, barCount: number = WAVEFORM_MAX_BARS): number[] {
  const n = levels.length;
  if (n === 0) return [];
  const count = Math.max(1, Math.min(Math.floor(barCount) || 1, WAVEFORM_MAX_BARS, n));
  const bars: number[] = [];
  for (let b = 0; b < count; b += 1) {
    const from = Math.floor((b * n) / count);
    const to = Math.max(from + 1, Math.floor(((b + 1) * n) / count));
    let peak = 0;
    for (let i = from; i < to && i < n; i += 1) {
      const v = Math.abs(levels[i]);
      if (Number.isFinite(v) && v > peak) peak = v;
    }
    bars.push(Math.round(Math.min(1, peak) * 255));
  }
  return bars;
}

/** Upload form: comma-separated integers, the shape the server parses first. */
export function toWire(bars: readonly number[]): string {
  return bars.map((b) => String(Math.max(0, Math.min(255, Math.round(b))))).join(',');
}

/** Decodes the server's canonical base64 (1..64 bytes). Anything else is "no waveform". */
export function fromBase64(encoded: unknown): number[] | null {
  if (typeof encoded !== 'string' || encoded === '') return null;
  let raw: string;
  try { raw = atob(encoded); } catch { return null; }
  if (raw.length < 1 || raw.length > WAVEFORM_MAX_BARS) return null;
  const bars: number[] = [];
  for (let i = 0; i < raw.length; i += 1) bars.push(raw.charCodeAt(i));
  return bars;
}

/** Bar height as a percentage, never below `floor` so quiet bars stay visible. */
export function barHeightPercent(bar: number, floor = 10): number {
  const v = Number.isFinite(bar) ? Math.max(0, Math.min(255, bar)) : 0;
  return Math.round(floor + (v / 255) * (100 - floor));
}

/**
 * A flat placeholder shown while metadata loads or when none was recorded. It is
 * deliberately uniform: it must not look like a measured waveform.
 */
export function placeholderBars(count = 32): number[] {
  return Array.from({ length: Math.max(1, Math.min(count, WAVEFORM_MAX_BARS)) }, () => 24);
}

/** Index of the first bar not yet played, for a playback fraction 0..1. */
export function playedBarCount(barTotal: number, fraction: number): number {
  if (!Number.isFinite(fraction) || barTotal <= 0) return 0;
  return Math.round(Math.max(0, Math.min(1, fraction)) * barTotal);
}

/** m:ss for a duration in seconds; non-finite or negative values read as 0:00. */
export function formatClock(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
