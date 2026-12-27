// client/js/core/voice/transcription/live-captions.ts
//
// D10-34-12 — live captions of a voice channel, made on this device with the model of on-device transcription.
//
// What each person sends us is cut where they pause, and every piece is turned into text by the one engine, one after
// the other. Nothing leaves the device, nothing is stored: a caption is gone when it is pushed out or captions end.
// A device that cannot keep up says so instead of falling behind without end.

import { createSpeakingGate, rmsFromTimeDomain, VAD_TUNING } from '../../voice-activity-detector.ts';
import { resampleLinear, TARGET_RATE } from './audio-decode.ts';
import type { LocalTranscriptionService } from './local-transcription.ts';

const seconds = (n: number) => Math.round(n * TARGET_RATE);
/** Kept from before somebody was loud enough, so that the first sound of a word is there. */
const LEAD = seconds(0.3);
/** Shorter ones are coughs and clicks. */
const SHORTEST = seconds(0.5);
/** Somebody who does not pause is written down in pieces. */
export const LONGEST = seconds(10);
/** Pieces that wait for the engine; beyond it the oldest is left out. */
export const WAITING = 4;
export const SHOWN = 4;
const POLL_MS = 200;
const RETRY_MS = 300;

/** Cuts what one person says into pieces. */
export class SpeechPieces {
  private gate = createSpeakingGate(VAD_TUNING);
  private kept: Float32Array[] = [];
  private length = 0;
  /** This is the rest of a longer one: no silence before it, and a last word may be short. */
  private rest = false;

  constructor(private readonly done: (pcm16k: Float32Array) => void) {}

  push(pcm16k: Float32Array, now: number): void {
    if (pcm16k.length === 0) return;
    const change = this.gate.push(rmsFromTimeDomain(pcm16k), now);
    this.kept.push(pcm16k);
    this.length += pcm16k.length;
    if (this.gate.speaking ? this.length >= LONGEST : change === false) this.end();
    else if (!this.gate.speaking) while (this.length - this.kept[0].length >= LEAD) this.length -= this.kept.shift()!.length;
  }

  /** Whoever leaves in the middle of a sentence is heard up to there. */
  stop(): void { if (this.gate.speaking) this.end(); }

  private end(): void {
    const all = new Float32Array(this.length);
    let at = 0;
    for (const part of this.kept) { all.set(part, at); at += part.length; }
    this.kept = [];
    this.length = 0;
    const shortest = this.rest ? SHORTEST : SHORTEST + LEAD;
    this.rest = this.gate.speaking;
    if (all.length >= shortest) this.done(all);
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

/** What the model says about silence and noise: `[BLANK_AUDIO]`, `(music)`, `♪`, lone dots. */
export function spokenText(text: string): string {
  const said = text.replace(/\[[^\]]*\]|\([^)]*\)|[♪♫*]/g, ' ').replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : '';
}

export interface Caption { id: number; userId: string; name: string; text: string }
interface Piece { userId: string; name: string; pcm: Float32Array }

export interface CaptionOptions {
  service: Pick<LocalTranscriptionService, 'caption'>;
  language(): string;
  /** `behind`: something was left out because this device is too slow. */
  changed(captions: Caption[], behind: boolean): void;
  listen?: Listen;
  now?(): number;
}

export class LiveCaptions {
  private readonly heard = new Map<string, { stream: MediaStream; pieces: SpeechPieces; ear: Listening | null }>();
  private queue: Piece[] = [];
  private captions: Caption[] = [];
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
        const pieces = new SpeechPieces((pcm) => this.add({ userId, name, pcm }));
        const ear = (this.o.listen ?? listenTo)(stream, (pcm) => pieces.push(pcm, (this.o.now ?? Date.now)()));
        this.heard.set(key, { stream, pieces, ear });
      }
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

  private tell(): void { if (!this.over) this.o.changed([...this.captions], this.behind); }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    while (!this.over && this.queue.length > 0) {
      const { userId, name, pcm } = this.queue[0];
      try {
        // The engine takes the buffer away; the piece may be needed again.
        const text = spokenText(await this.o.service.caption(pcm.slice(), this.o.language()));
        if (this.queue[0]?.pcm === pcm) this.queue.shift();
        if (this.queue.length === 0) this.behind = false;
        if (text) this.captions = [...this.captions, { id: ++this.count, userId, name, text }].slice(-SHOWN);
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
  }
}
