// D10-18-13 recording, D10-18-14 multitrack recording where justified, D10-18-15 clips and D10-18-16 trimming.
//
// Studio records what it sends — its own picture and sound mix — and, when asked, the person's own microphone as a
// separate file beside it, so a voice can be cleaned or levelled later without the rest of the mix. That is where a
// second track is justified; nothing else is split. A recording stays in this browser until the person saves it as
// a file on this device: it is never uploaded, and nobody else's voice is recorded unless it is in what is shared.
//
// Trimming plays the chosen part of a recording and records that part again, in real time. A browser cannot cut a
// WebM file without decoding it, and Bridge adds no decoder for that; a trimmed copy therefore takes as long to make
// as the part it keeps.

export const MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4;codecs=avc1,mp4a',
  'video/mp4',
] as const;
export const AUDIO_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'] as const;

type RecorderClass = typeof MediaRecorder;

function recorderClass(): RecorderClass | null {
  return typeof globalThis.MediaRecorder === 'function' ? globalThis.MediaRecorder : null;
}

/** Whether this browser can record at all. */
export function recordingAvailable(): boolean { return recorderClass() !== null; }

/** The first kind of file this browser can make, from a list in order of preference; '' leaves it to the browser. */
export function pickMimeType(candidates: readonly string[], Recorder: RecorderClass | null = recorderClass()): string {
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return '';
  return candidates.find((type) => Recorder.isTypeSupported(type)) ?? '';
}

export interface Take {
  id: string;
  /** 'program' is the picture and the mix; 'voice' is the person's microphone alone; 'clip' is the last moments of the program. */
  part: 'program' | 'voice' | 'clip';
  blob: Blob;
  mimeType: string;
  startedAt: number;
  durationMs: number;
}

export interface Session {
  stop(): Promise<Take[]>;
  readonly startedAt: number;
}

let takeCounter = 0;

function recordOne(stream: MediaStream, part: Take['part'], candidates: readonly string[], Recorder: RecorderClass, now: () => number): { stop(): Promise<Take> } {
  const mimeType = pickMimeType(candidates, Recorder);
  const recorder = new Recorder(stream, mimeType ? { mimeType } : undefined);
  const chunks: Blob[] = [];
  const startedAt = now();
  recorder.ondataavailable = (event: BlobEvent) => { if (event.data && event.data.size > 0) chunks.push(event.data); };
  // A chunk a second: a long recording is not one buffer that a crash would lose whole.
  recorder.start(1000);
  return {
    stop: () => new Promise<Take>((resolve) => {
      const finish = () => {
        takeCounter += 1;
        const type = recorder.mimeType || mimeType || (part === 'voice' ? 'audio/webm' : 'video/webm');
        resolve({ id: `take-${startedAt}-${takeCounter}`, part, blob: new Blob(chunks, { type }), mimeType: type, startedAt, durationMs: Math.max(0, now() - startedAt) });
      };
      if (recorder.state === 'inactive') { finish(); return; }
      recorder.onstop = finish;
      recorder.stop();
    }),
  };
}

/**
 * Starts recording the program, and the voice beside it when `voice` is given. Returns null where the browser
 * cannot record. Every track given here is the caller's: stopping a recording stops no track.
 */
export function startRecording(program: MediaStream, voice: MediaStream | null, opts: { Recorder?: RecorderClass | null; now?: () => number } = {}): Session | null {
  const Recorder = opts.Recorder === undefined ? recorderClass() : opts.Recorder;
  if (!Recorder) return null;
  const now = opts.now ?? Date.now;
  const parts = [recordOne(program, 'program', MIME_CANDIDATES, Recorder, now)];
  if (voice && voice.getAudioTracks().length) parts.push(recordOne(voice, 'voice', AUDIO_MIME_CANDIDATES, Recorder, now));
  const startedAt = now();
  return { startedAt, stop: () => Promise.all(parts.map((p) => p.stop())) };
}

// ── Clips (D10-18-15) ───────────────────────────────────────────────────────
// A clip is what was just shown: the last moments of the program, kept only after the person asks for it.
//
// A WebM file cannot be cut from the middle of a running recording: only its first chunk holds what a player needs
// to start. So a clip buffer runs two recordings of the program, started one clip length apart, and each is begun
// again when it is two clip lengths old. When the person asks for a clip, the older one is ended and handed over:
// it holds at least the last clip length (once the buffer has run that long) and at most twice that. A new
// recording takes its place at once. The buffer is off until the person turns it on, because it encodes the
// program twice; nothing it holds leaves the browser unless the person saves or sends the clip.

export const CLIP_LENGTHS_S = [15, 30, 60] as const;

export interface ReplayBuffer {
  /** Ends the oldest recording and returns it as a clip; null when there is nothing yet or recording failed. */
  clip(): Promise<Take | null>;
  /** Stops the buffer and lets every recording go, keeping nothing. */
  stop(): void;
  readonly lengthMs: number;
}

interface TimerApi {
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * Starts a clip buffer on the program. Returns null where the browser cannot record. The stream's tracks are the
 * caller's: stopping the buffer stops no track.
 */
export function startReplayBuffer(program: MediaStream, lengthS: number, opts: { Recorder?: RecorderClass | null; now?: () => number; timers?: TimerApi } = {}): ReplayBuffer | null {
  const Recorder = opts.Recorder === undefined ? recorderClass() : opts.Recorder;
  if (!Recorder) return null;
  const now = opts.now ?? Date.now;
  const timers: TimerApi = opts.timers ?? { setInterval: (run, ms) => setInterval(run, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) };
  const lengthMs = Math.round((CLIP_LENGTHS_S as readonly number[]).includes(lengthS) ? lengthS * 1000 : 30_000);
  // Oldest first; at most two run at once.
  const running: Array<{ startedAt: number; stop(): Promise<Take> }> = [];
  let stopped = false;
  const begin = () => {
    const one = recordOne(program, 'clip', MIME_CANDIDATES, Recorder, now);
    running.push({ startedAt: now(), stop: one.stop });
  };
  const drop = (entry: { stop(): Promise<Take> } | undefined) => { if (entry) void entry.stop(); };
  // Every clip length: the oldest goes once it is two lengths old, and a new one starts.
  const tick = () => {
    if (stopped) return;
    while (running.length && now() - running[0]!.startedAt >= 2 * lengthMs) drop(running.shift());
    if (running.length < 2) begin();
  };
  begin();
  const handle = timers.setInterval(tick, lengthMs);
  return {
    lengthMs,
    async clip() {
      if (stopped || !running.length) return null;
      const oldest = running.shift()!;
      begin();
      const take = await oldest.stop();
      return take.blob.size > 0 ? take : null;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(handle);
      while (running.length) drop(running.shift());
    },
  };
}

/** A file name that sorts by time and says what it is, in the person's words for "recording", "voice" and "clip". */
export function fileName(take: Pick<Take, 'part' | 'startedAt' | 'mimeType'>, words: { recording: string; voice: string; clip?: string }): string {
  const d = new Date(take.startedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  const ext = take.mimeType.includes('mp4') ? 'mp4' : take.mimeType.includes('ogg') ? 'ogg' : 'webm';
  const what = take.part === 'voice' ? `${words.recording} ${stamp} ${words.voice}`
    : take.part === 'clip' ? `${words.clip ?? words.recording} ${stamp}` : `${words.recording} ${stamp}`;
  return `Bridge ${what}.${ext}`.replace(/[\\/:*?"<>|]/g, '-');
}

/** Saves a take as a file on this device, by the browser's own download. */
export function saveTake(take: Take, name: string, doc: Document = document): void {
  const url = URL.createObjectURL(take.blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  doc.body.append(link);
  link.click();
  link.remove();
  // The browser has the file by the next turn; the address is let go so the recording is not kept twice.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The part of a take that a trim keeps, made safe: inside the take and at least a tenth of a second long. */
export function trimRange(durationMs: number, startMs: number, endMs: number): { start: number; end: number } | null {
  const total = Math.max(0, durationMs);
  const start = Math.min(Math.max(0, Number.isFinite(startMs) ? startMs : 0), total);
  const end = Math.min(Math.max(0, Number.isFinite(endMs) ? endMs : total), total);
  if (end - start < 100) return null;
  return { start, end };
}

type CapturableVideo = HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };

/** Whether this browser can make a trimmed copy (it needs to record what a video element plays). */
export function trimmingAvailable(doc: Document = document): boolean {
  if (!recorderClass()) return false;
  const v = doc.createElement('video') as CapturableVideo;
  return typeof v.captureStream === 'function' || typeof v.mozCaptureStream === 'function';
}

/**
 * Makes a copy of a take with only the part from `startMs` to `endMs`. The take is played without sound to this
 * device's speakers (the copy still gets it) and recorded again while it plays.
 */
export async function trimTake(take: Take, startMs: number, endMs: number, opts: { doc?: Document; Recorder?: RecorderClass | null; now?: () => number } = {}): Promise<Take | null> {
  const range = trimRange(take.durationMs, startMs, endMs);
  const Recorder = opts.Recorder === undefined ? recorderClass() : opts.Recorder;
  if (!range || !Recorder) return null;
  const doc = opts.doc ?? document;
  const now = opts.now ?? Date.now;
  const video = doc.createElement('video') as CapturableVideo;
  const url = URL.createObjectURL(take.blob);
  try {
    video.src = url;
    video.playsInline = true;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('unreadable'));
    });
    video.currentTime = range.start / 1000;
    await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
    const capture = video.captureStream ?? video.mozCaptureStream;
    if (!capture) return null;
    const stream = capture.call(video);
    // Silent here, not in the copy: the element's own output is muted by its volume, the captured stream is not.
    video.volume = 0;
    const one = recordOne(stream, take.part, take.part === 'voice' ? AUDIO_MIME_CANDIDATES : MIME_CANDIDATES, Recorder, now);
    await video.play();
    await new Promise<void>((resolve) => {
      const check = () => { if (video.currentTime * 1000 >= range.end || video.ended) { video.ontimeupdate = null; video.onended = null; resolve(); } };
      video.ontimeupdate = check;
      video.onended = check;
    });
    video.pause();
    const copy = await one.stop();
    for (const track of stream.getTracks()) track.stop();
    return { ...copy, startedAt: take.startedAt + range.start, durationMs: range.end - range.start };
  } catch {
    return null;
  } finally {
    video.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}
