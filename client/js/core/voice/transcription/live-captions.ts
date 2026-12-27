// client/js/core/voice/transcription/live-captions.ts
//
// D10-34-12 — live captions of a voice channel, made on this device with the model of on-device transcription.
//
// What each person sends us is cut where they pause, and every piece is turned into text by the one engine, one after
// the other. Nothing leaves the device, nothing is stored: a caption is gone when it is pushed out or captions end.
// A device that cannot keep up says so instead of falling behind without end.

import { rmsFromTimeDomain } from '../../voice-activity-detector.ts';
import { resampleLinear, TARGET_RATE } from './audio-decode.ts';
import type { LocalTranscriptionService } from './local-transcription.ts';

const seconds = (n: number) => Math.round(n * TARGET_RATE);
/** How finely loudness is looked at. */
const FRAME = seconds(0.05);
/** Kept from before somebody was loud enough, so that the first sound of a word is there. */
const LEAD = seconds(0.3);
/** With less voice than this it is a cough or a click; the end of a longer sentence may be shorter. */
const SHORTEST = seconds(0.35);
const SHORTEST_REST = seconds(0.15);
/** Somebody who does not pause is written down in pieces, cut where they were quietest at the end of one. */
export const LONGEST = seconds(10);
const CUT_WITHIN = seconds(3);
/** How long a pause ends a piece. The model hears whole sentences much better than words, so it is long at first. */
const pauseAfter = (length: number) => (length < seconds(2.5) ? seconds(0.9) : length < seconds(6) ? seconds(0.6) : seconds(0.35));
/** Pieces that wait for the engine; beyond it the oldest is left out. */
export const WAITING = 4;
export const SHOWN = 4;
const POLL_MS = 200;
const RETRY_MS = 300;

/**
 * Cuts what one person says into pieces. What is loud enough follows from how quiet it is around them: the fixed
 * threshold of the "is speaking" ring left people with a soft microphone out altogether.
 */
export class SpeechPieces {
  private kept: Array<{ pcm: Float32Array; rms: number }> = [];
  private length = 0;
  private voiced = 0;
  private quiet = 0;
  private speaking = false;
  private floor = 0.004;
  /** This is the rest of a longer one. */
  private rest = false;

  constructor(private readonly done: (pcm16k: Float32Array) => void) {}

  push(pcm16k: Float32Array): void {
    for (let at = 0; at < pcm16k.length; at += FRAME) this.frame(pcm16k.slice(at, at + FRAME));
  }

  private frame(pcm: Float32Array): void {
    const rms = rmsFromTimeDomain(pcm);
    const open = Math.min(0.08, Math.max(0.002, this.floor * 3));
    // Down at once, up slowly, and slower still in the middle of a sentence.
    this.floor += (rms - this.floor) * (rms < this.floor ? 0.3 : this.speaking ? 0.003 : 0.02);
    this.kept.push({ pcm, rms });
    this.length += pcm.length;
    if (!this.speaking) {
      if (rms < open) {
        while (this.length - this.kept[0].pcm.length >= LEAD) this.length -= this.kept.shift()!.pcm.length;
        return;
      }
      this.speaking = true;
    }
    if (rms > open * 0.6) { this.voiced += pcm.length; this.quiet = 0; } else this.quiet += pcm.length;
    if (this.quiet >= pauseAfter(this.length)) { this.end(this.kept.length); this.speaking = this.rest = false; }
    else if (this.length >= LONGEST) this.split();
  }

  /** Whoever leaves in the middle of a sentence is heard up to there. */
  stop(): void { if (this.speaking) this.end(this.kept.length); this.speaking = this.rest = false; }

  private split(): void {
    let from = 0;
    let cut = this.kept.length;
    let least = Infinity;
    this.kept.forEach(({ pcm, rms }, i) => {
      from += pcm.length;
      if (from > LONGEST - CUT_WITHIN && rms <= least) { least = rms; cut = i + 1; }
    });
    this.end(cut);
    this.rest = true;
  }

  private end(parts: number): void {
    const gone = this.kept.splice(0, parts);
    const all = new Float32Array(gone.reduce((n, { pcm }) => n + pcm.length, 0));
    let at = 0;
    for (const { pcm } of gone) { all.set(pcm, at); at += pcm.length; }
    const left = this.kept.reduce((n, { pcm }) => n + pcm.length, 0);
    const voiced = this.voiced - left;
    this.length = this.voiced = left;
    this.quiet = 0;
    if (voiced >= (this.rest ? SHORTEST_REST : SHORTEST)) this.done(all);
  }
}

export interface Listening { stop(): void }
/** Hands on the new sound of a stream, at 16 kHz and in one channel. Null when this browser cannot. */
export type Listen = (stream: MediaStream, heard: (pcm16k: Float32Array) => void) => Listening | null;

/** The analyser holds the last 32768 frames; what is new since the last look follows from the clock of the audio context. */
export const listenTo: Listen = (stream, heard) => {
  const Ctor = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!Ctor || stream.getAudioTracks().length === 0) return null;
  let ctx: AudioContext | null = null;
  try {
    const context = ctx = new Ctor();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 32_768;
    source.connect(analyser); // not on to the speakers: the voice is played elsewhere
    const frames = () => Math.floor(context.currentTime * context.sampleRate);
    const window = new Float32Array(analyser.fftSize);
    let last = frames();
    const timer = setInterval(() => {
      const now = frames();
      const fresh = Math.min(now - last, window.length);
      last = now;
      if (fresh <= 0) return;
      analyser.getFloatTimeDomainData(window);
      heard(resampleLinear(window.slice(window.length - fresh), context.sampleRate));
    }, POLL_MS);
    void context.resume().catch(() => {});
    return { stop() { clearInterval(timer); source.disconnect(); void context.close().catch(() => {}); } };
  } catch {
    void ctx?.close().catch(() => {});
    return null;
  }
};

/**
 * Without what the model says about silence and noise (`[BLANK_AUDIO]`, `(music)`, `♪`, lone dots), and with one of
 * what it says over and over once it is lost (`ST-T-T-T-T…`). Nobody says the same thing six times without a pause.
 */
export function spokenText(text: string): string {
  const said = text.replace(/(.{1,24}?)\1{5,}/gsu, '$1').replace(/\[[^\]]*\]|\([^)]*\)|[♪♫*]/g, ' ').replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : '';
}

export interface Caption { id: number; userId: string; name: string; text: string }
interface Voice { key: string; userId: string; name: string }
interface Piece { from: Voice; pcm: Float32Array }

export interface CaptionOptions {
  service: Pick<LocalTranscriptionService, 'caption' | 'endCaptions'>;
  language(): string;
  /** `behind`: something was left out because this device is too slow. */
  changed(captions: Caption[], behind: boolean): void;
  listen?: Listen;
}

export class LiveCaptions {
  private readonly heard = new Map<string, { from: Voice; stream: MediaStream; pieces: SpeechPieces; ear: Listening | null }>();
  private queue: Piece[] = [];
  private captions: Array<Caption & { key: string }> = [];
  private behind = false;
  private working = false;
  private over = false;
  private count = 0;

  constructor(private readonly o: CaptionOptions) {}

  /** Who can be heard now. False when this browser gives us none of the sound. */
  follow(people: Array<{ key: string; userId: string; name: string; stream: MediaStream }>): boolean {
    if (this.over) return false;
    for (const [key, one] of this.heard) {
      if (!people.some((p) => p.key === key && p.stream === one.stream)) this.leave(key);
    }
    let any = people.length === 0;
    for (const { key, userId, name, stream } of people) {
      if (!this.heard.has(key)) {
        const from = { key, userId, name };
        const pieces = new SpeechPieces((pcm) => this.add({ from, pcm }));
        const ear = (this.o.listen ?? listenTo)(stream, (pcm) => pieces.push(pcm));
        this.heard.set(key, { from, stream, pieces, ear });
      }
      // Who it is may be known only after the sound has begun.
      Object.assign(this.heard.get(key)!.from, { userId, name });
      any ||= this.heard.get(key)!.ear !== null;
    }
    return any;
  }

  private leave(key: string): void {
    const one = this.heard.get(key);
    one?.ear?.stop();
    this.heard.delete(key);
    one?.pieces.stop();
  }

  private add(piece: Piece): void {
    if (this.over) return;
    this.queue.push(piece);
    if (this.queue.length > WAITING) { this.queue.shift(); this.behind = true; this.tell(); }
    void this.work();
  }

  private tell(): void { if (!this.over) this.o.changed(this.captions.map(({ key: _key, ...caption }) => caption), this.behind); }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    while (!this.over && this.queue.length > 0) {
      const { from, pcm } = this.queue[0];
      try {
        // The engine takes the buffer away; the piece may be needed again.
        const text = spokenText(await this.o.service.caption(pcm.slice(), this.o.language()));
        if (this.queue[0]?.pcm === pcm) this.queue.shift();
        if (this.queue.length === 0) this.behind = false;
        // One person heard over two streams (a phone and a computer in the same room) said it once.
        const twice = this.captions.some((c) => c.userId === from.userId && c.key !== from.key && c.text === text);
        if (text && !twice) this.captions = [...this.captions, { id: ++this.count, ...from, text }].slice(-SHOWN);
        this.tell();
      } catch (error) {
        // A voice message is being written down: after it.
        if ((error as { code?: string }).code === 'busy') await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        else if (this.queue[0]?.pcm === pcm) { this.queue.shift(); this.behind = true; this.tell(); }
      }
    }
    this.working = false;
  }

  stop(): void {
    if (this.over) return;
    this.over = true;
    for (const key of [...this.heard.keys()]) this.leave(key);
    this.queue = [];
    this.captions = [];
    this.o.service.endCaptions();
  }
}
