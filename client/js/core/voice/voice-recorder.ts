// client/js/core/voice/voice-recorder.ts
//
// P8-07 — microphone recorder for voice messages.
//
// Responsibilities: ask for the microphone, record with MediaRecorder, report a live
// level and elapsed time, and hand back a Blob whose type is exactly what the server
// accepts. Nothing here talks to the network, and nothing is kept after `stop()` or
// `cancel()`: the stream's tracks are stopped, the analyser closed, timers cleared.
//
// Server contract (server/routes/voicemsg.ts): the part Content-Type must be exactly
// `audio/webm` or `audio/ogg` (parameters such as `;codecs=opus` are refused with 415),
// at most 10 MB. We cap at 5 minutes, which is ~3.6 MB at 96 kbps.

import { reduceLevels } from './voice-waveform.ts';

export const MAX_RECORDING_MS = 5 * 60 * 1000;
/** Shorter than this is treated as an accidental tap and discarded. */
export const MIN_RECORDING_MS = 700;
const LEVEL_SAMPLE_MS = 50;
/** Hard ceiling on retained level samples (5 min at 50 ms = 6,000). */
const MAX_LEVEL_SAMPLES = Math.ceil(MAX_RECORDING_MS / LEVEL_SAMPLE_MS) + 8;

// Last: Safari (macOS/iOS) records only AAC in MP4. The server accepts audio/mp4 since P8-07.
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/mp4'] as const;

export type RecorderErrorCode =
  | 'unsupported' | 'permission_denied' | 'no_device' | 'busy' | 'too_short' | 'failed';

export class VoiceRecorderError extends Error {
  constructor(readonly code: RecorderErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'VoiceRecorderError';
  }
}

export type VoiceMime = 'audio/webm' | 'audio/ogg' | 'audio/mp4';

/** The bare container type the server accepts for a MediaRecorder MIME (parameters dropped). */
export function bareMime(mime: string): VoiceMime {
  if (mime.startsWith('audio/ogg')) return 'audio/ogg';
  if (mime.startsWith('audio/mp4')) return 'audio/mp4';
  return 'audio/webm';
}

export interface VoiceRecording {
  /** Content-Type is exactly `audio/webm` or `audio/ogg`. */
  blob: Blob;
  mime: VoiceMime;
  durationMs: number;
  /** Server duration field: whole seconds, at least 1. */
  durationSec: number;
  /** 1..64 bars, 0..255, measured from the microphone signal while recording. */
  bars: number[];
}

export type RecorderState = 'idle' | 'requesting' | 'recording' | 'stopping';

interface RecorderLike {
  state: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

interface StreamLike { getTracks(): Array<{ stop(): void }> }

export interface LevelMeter { read(): number; close(): void }

export interface RecorderEnv {
  isTypeSupported(mime: string): boolean;
  getUserMedia(constraints: MediaStreamConstraints): Promise<StreamLike>;
  createRecorder(stream: StreamLike, mime: string): RecorderLike;
  /** Optional: without it the waveform is flat and flagged by `bars` being empty. */
  createMeter(stream: StreamLike): LevelMeter | null;
  now(): number;
}

export function browserEnv(): RecorderEnv | null {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
  if (typeof MediaRecorder === 'undefined') return null;
  return {
    isTypeSupported: (m) => MediaRecorder.isTypeSupported(m),
    getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
    createRecorder: (stream, mime) =>
      new MediaRecorder(stream as MediaStream, { mimeType: mime, audioBitsPerSecond: 96_000 }) as unknown as RecorderLike,
    createMeter: (stream) => {
      const Ctx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
      if (!Ctx) return null;
      try {
        const ctx = new Ctx();
        const source = ctx.createMediaStreamSource(stream as MediaStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        return {
          read: () => {
            analyser.getByteTimeDomainData(data);
            let peak = 0;
            for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i] - 128));
            return peak / 128;
          },
          close: () => { try { source.disconnect(); } catch { /* closed */ } void ctx.close().catch(() => {}); },
        };
      } catch { return null; }
    },
    now: () => Date.now(),
  };
}

export function pickMime(isTypeSupported: (m: string) => boolean): string | null {
  for (const m of MIME_CANDIDATES) if (isTypeSupported(m)) return m;
  return null;
}

/** Maps a getUserMedia rejection to a stable code. */
export function classifyMediaError(err: unknown): RecorderErrorCode {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'permission_denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'no_device';
  if (name === 'NotReadableError' || name === 'AbortError') return 'busy';
  return 'failed';
}

export interface VoiceRecorderOptions {
  env?: RecorderEnv | null;
  maxMs?: number;
  onLevel?: (level: number) => void;
  onTick?: (elapsedMs: number) => void;
  /** Called once when the recording is stopped by the time cap rather than by the user. */
  onAutoStop?: (recording: VoiceRecording) => void;
  onAutoStopError?: (error: VoiceRecorderError) => void;
  /** The recorder failed on its own while recording (device unplugged, encoder error). Already released. */
  onAbort?: (error: VoiceRecorderError) => void;
}

export class VoiceRecorder {
  private readonly env: RecorderEnv | null;
  private readonly maxMs: number;
  private readonly opts: VoiceRecorderOptions;
  private st: RecorderState = 'idle';
  private stream: StreamLike | null = null;
  private recorder: RecorderLike | null = null;
  private meter: LevelMeter | null = null;
  private chunks: Blob[] = [];
  private levels: number[] = [];
  private startedAt = 0;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private capTimer: ReturnType<typeof setTimeout> | null = null;
  private mime: string | null = null;
  /** Bumped by cancel(): a late data/stop event from an abandoned recording is ignored. */
  private epoch = 0;

  constructor(options: VoiceRecorderOptions = {}) {
    this.opts = options;
    this.env = options.env === undefined ? browserEnv() : options.env;
    this.maxMs = Math.min(options.maxMs ?? MAX_RECORDING_MS, MAX_RECORDING_MS);
  }

  get state(): RecorderState { return this.st; }
  static isSupported(env: RecorderEnv | null = browserEnv()): boolean {
    return env !== null && pickMime(env.isTypeSupported) !== null;
  }

  async start(): Promise<void> {
    if (this.st !== 'idle') throw new VoiceRecorderError('busy', 'recorder already active');
    const env = this.env;
    const mime = env ? pickMime(env.isTypeSupported) : null;
    if (!env || !mime) throw new VoiceRecorderError('unsupported');
    this.st = 'requesting';
    const epoch = ++this.epoch;
    let stream: StreamLike;
    try {
      stream = await env.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      if (epoch === this.epoch) this.st = 'idle';
      throw new VoiceRecorderError(classifyMediaError(err));
    }
    // cancel() while the permission prompt was open: release the stream we just got.
    if (epoch !== this.epoch || this.st !== 'requesting') {
      for (const t of stream.getTracks()) t.stop();
      throw new VoiceRecorderError('failed', 'cancelled');
    }
    try {
      this.stream = stream;
      this.mime = mime;
      this.chunks = [];
      this.levels = [];
      const rec = env.createRecorder(stream, mime);
      this.recorder = rec;
      rec.ondataavailable = (e) => { if (epoch === this.epoch && e.data && e.data.size > 0) this.chunks.push(e.data); };
      rec.onerror = () => {
        if (epoch !== this.epoch) return;
        this.abort();
        this.opts.onAbort?.(new VoiceRecorderError('failed', 'recorder error'));
      };
      this.meter = env.createMeter(stream);
      this.startedAt = env.now();
      rec.start(250);
      this.st = 'recording';
      this.sampleTimer = setInterval(() => this.sample(), LEVEL_SAMPLE_MS);
      this.capTimer = setTimeout(() => { void this.finishByCap(epoch); }, this.maxMs);
    } catch (err) {
      this.release();
      this.st = 'idle';
      throw new VoiceRecorderError('failed', (err as Error)?.message);
    }
  }

  elapsedMs(): number {
    return this.st === 'recording' || this.st === 'stopping' ? Math.max(0, (this.env?.now() ?? 0) - this.startedAt) : 0;
  }

  /** Stops and returns the recording, or throws `too_short`/`failed`. Always releases the microphone. */
  async stop(): Promise<VoiceRecording> {
    if (this.st !== 'recording' || !this.recorder || !this.env || !this.mime) throw new VoiceRecorderError('failed', 'not recording');
    const env = this.env;
    const rec = this.recorder;
    const epoch = this.epoch;
    const mime = this.mime;
    this.st = 'stopping';
    const durationMs = Math.max(0, env.now() - this.startedAt);
    this.clearTimers();
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      rec.onstop = finish;
      try { rec.stop(); } catch { finish(); }
    });
    const levels = this.levels;
    const chunks = this.chunks;
    this.release();
    this.st = 'idle';
    if (epoch !== this.epoch) throw new VoiceRecorderError('failed', 'cancelled');
    if (durationMs < MIN_RECORDING_MS) throw new VoiceRecorderError('too_short');
    const base = bareMime(mime);
    // Re-type to the bare MIME: `audio/webm;codecs=opus` would be refused by the server.
    const blob = new Blob(chunks, { type: base });
    if (blob.size === 0) throw new VoiceRecorderError('failed', 'no audio captured');
    return {
      blob, mime: base, durationMs,
      durationSec: Math.max(1, Math.round(durationMs / 1000)),
      bars: reduceLevels(levels),
    };
  }

  /** Discards everything. Safe in any state, including while the permission prompt is open. */
  cancel(): void {
    this.epoch += 1;
    try { if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop(); } catch { /* already stopped */ }
    this.clearTimers();
    this.release();
    this.chunks = [];
    this.levels = [];
    this.st = 'idle';
  }

  private abort(): void { this.cancel(); }

  private async finishByCap(epoch: number): Promise<void> {
    if (epoch !== this.epoch || this.st !== 'recording') return;
    // Stop first, always: an optional call would skip the stop (and the microphone release) when no callback is set.
    try { const recording = await this.stop(); this.opts.onAutoStop?.(recording); }
    catch (err) {
      this.opts.onAutoStopError?.(err instanceof VoiceRecorderError ? err : new VoiceRecorderError('failed'));
    }
  }

  private sample(): void {
    if (this.st !== 'recording') return;
    const level = this.meter ? Math.max(0, Math.min(1, this.meter.read())) : 0;
    if (this.levels.length < MAX_LEVEL_SAMPLES) this.levels.push(level);
    this.opts.onLevel?.(level);
    this.opts.onTick?.(this.elapsedMs());
  }

  private clearTimers(): void {
    if (this.sampleTimer) { clearInterval(this.sampleTimer); this.sampleTimer = null; }
    if (this.capTimer) { clearTimeout(this.capTimer); this.capTimer = null; }
  }

  /** Stops every track and closes the meter: the microphone indicator must go off. */
  private release(): void {
    try { this.meter?.close(); } catch { /* closed */ }
    this.meter = null;
    if (this.stream) { for (const t of this.stream.getTracks()) { try { t.stop(); } catch { /* ended */ } } }
    this.stream = null;
    this.recorder = null;
  }
}
