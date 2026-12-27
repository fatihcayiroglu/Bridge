// client/js/core/cues/cue-tones.ts
//
// The sounds of Bridge (directive 42: message, mention, call and connection
// sounds). Every one is made here from a few sine and triangle tones at the
// moment it is played: there is no recording, so nothing is copied from
// another product and nothing has a licence to check (D10-42-16). The notes
// are Bridge's own: a rising fifth says "something arrived", a falling one
// "something went away".
//
// A score is pure data, so tests can check that no cue clips, that each one is
// short, and that two cues never sound alike.

export type CueKind =
  | 'message'      // a direct message, or a channel message when asked for
  | 'mention'      // somebody meant this person
  | 'call'         // a call rings (repeated until it is answered or over)
  | 'connectLost'  // the connection to the server went away
  | 'connectBack'  // and came back
  | 'voiceJoin'    // this person, or somebody else, came into the voice channel
  | 'voiceLeave';  // and left it

export const CUE_KINDS: readonly CueKind[] = [
  'message', 'mention', 'call', 'connectLost', 'connectBack', 'voiceJoin', 'voiceLeave',
];

export interface Note {
  /** Hz. */
  freq: number;
  /** Seconds from the start of the cue. */
  at: number;
  /** Seconds. */
  dur: number;
  /** 0..1 before the person's volume. */
  gain: number;
  wave: 'sine' | 'triangle';
}

export interface Score {
  notes: readonly Note[];
  /** A ring repeats after this many seconds; other cues play once. */
  repeatAfter?: number;
}

// Equal-tempered pitches of the notes used.
const N = {
  G4: 392.0, A4: 440.0, C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99, A5: 880.0, C6: 1046.5,
} as const;

const note = (freq: number, at: number, dur: number, gain: number, wave: Note['wave'] = 'sine'): Note =>
  ({ freq, at, dur, gain, wave });

const SCORES: Record<CueKind, Score> = {
  // Two soft notes, a fifth up: there is something to read.
  message: { notes: [note(N.C5, 0, 0.09, 0.32), note(N.G5, 0.08, 0.16, 0.28)] },
  // Three brighter notes ending high: this is for you.
  mention: { notes: [note(N.E5, 0, 0.08, 0.3, 'triangle'), note(N.A5, 0.07, 0.08, 0.3, 'triangle'), note(N.C6, 0.14, 0.2, 0.26)] },
  // A rising phrase that comes back every two seconds while the call rings.
  call: {
    notes: [
      note(N.G4, 0, 0.16, 0.3), note(N.C5, 0.18, 0.16, 0.3), note(N.E5, 0.36, 0.28, 0.3),
      note(N.G4, 0.8, 0.16, 0.26), note(N.C5, 0.98, 0.16, 0.26), note(N.E5, 1.16, 0.28, 0.26),
    ],
    repeatAfter: 2.0,
  },
  // Falling, low and slow: the connection is gone.
  connectLost: { notes: [note(N.E5, 0, 0.14, 0.26, 'triangle'), note(N.A4, 0.13, 0.26, 0.24, 'triangle')] },
  // The same two notes rising again: it is back.
  connectBack: { notes: [note(N.A4, 0, 0.1, 0.24, 'triangle'), note(N.E5, 0.09, 0.2, 0.26, 'triangle')] },
  // A short rising step, quieter than a message.
  voiceJoin: { notes: [note(N.D5, 0, 0.07, 0.22), note(N.A5, 0.06, 0.12, 0.2)] },
  // The same step falling.
  voiceLeave: { notes: [note(N.A5, 0, 0.07, 0.2), note(N.D5, 0.06, 0.12, 0.2)] },
};

export function cueScore(kind: CueKind): Score {
  return SCORES[kind];
}

/** Seconds until the last note of one pass has faded. */
export function scoreLength(score: Score): number {
  return score.notes.reduce((end, n) => Math.max(end, n.at + n.dur), 0);
}

/**
 * The loudest that the notes can add up to at any moment, before the person's
 * volume. Kept below 1 so nothing clips even at full volume (D15-04-10).
 */
export function scorePeak(score: Score): number {
  let peak = 0;
  for (const n of score.notes) {
    const start = n.at;
    const sum = score.notes
      .filter(o => o.at <= start && o.at + o.dur > start)
      .reduce((s, o) => s + o.gain, 0);
    peak = Math.max(peak, sum);
  }
  return peak;
}

/** 0..100 (the setting) to the gain of the output, on a curve the ear hears as even steps. */
export function volumeGain(percent: number): number {
  const p = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0)) / 100;
  return p * p;
}

// ── Playing ───────────────────────────────────────────────────────────────

interface AudioParamLike {
  setValueAtTime(v: number, t: number): unknown;
  linearRampToValueAtTime(v: number, t: number): unknown;
  exponentialRampToValueAtTime(v: number, t: number): unknown;
}
interface NodeLike { connect(dest: unknown): unknown; disconnect?(): void }
interface OscLike extends NodeLike {
  type: string;
  frequency: { setValueAtTime(v: number, t: number): unknown };
  start(t: number): void; stop(t: number): void;
  onended: (() => void) | null;
}
interface GainLike extends NodeLike { gain: AudioParamLike }
export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: unknown;
  readonly state?: string;
  resume?(): Promise<void>;
  createOscillator(): OscLike;
  createGain(): GainLike;
}

/** A pass of a score, scheduled on `ctx`; answers a function that silences it at once. */
export function playScore(ctx: AudioContextLike, score: Score, volumePercent: number, startAt = ctx.currentTime): () => void {
  const level = volumeGain(volumePercent);
  const nodes: Array<{ osc: OscLike; amp: GainLike }> = [];
  if (level <= 0) return () => {};
  for (const n of score.notes) {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = n.wave;
    osc.frequency.setValueAtTime(n.freq, startAt + n.at);
    const t0 = startAt + n.at;
    const peak = Math.max(0.0001, n.gain * level);
    // A short attack and an exponential fade: no clicks at either end.
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.linearRampToValueAtTime(peak, t0 + Math.min(0.012, n.dur / 4));
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur);
    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + n.dur + 0.02);
    osc.onended = () => { osc.disconnect?.(); amp.disconnect?.(); };
    nodes.push({ osc, amp });
  }
  return () => {
    for (const { osc, amp } of nodes) {
      try { osc.stop(0); } catch { /* already stopped */ }
      osc.disconnect?.(); amp.disconnect?.();
    }
  };
}
