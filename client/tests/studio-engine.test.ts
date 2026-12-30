// D10-18-02/07 compositor, D10-18-11/12 mixer, D10-18-13/14/16 recorder (js/core/studio/*).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawScene, fitInto, inkFor, startCompositor, wrapText } from '../js/core/studio/compositor';
import { PLACES, type Scene } from '../js/core/studio/scenes';
import { DEFAULT_FILTERS, createMixer, gateOpen, levelDb, normalizeFilters } from '../js/core/studio/mixer';
import { CLIP_LENGTHS_S, fileName, pickMimeType, recordingAvailable, saveTake, startRecording, startReplayBuffer, trimRange, trimTake, trimmingAvailable, type Take } from '../js/core/studio/recorder';

// ── A canvas that records what is drawn ────────────────────────────────────
function fakeCtx() {
  const calls: Array<[string, ...unknown[]]> = [];
  const ctx = {
    fillStyle: '', font: '', globalAlpha: 1, textBaseline: '',
    fillRect: (...a: unknown[]) => calls.push(['fillRect', ...a]),
    drawImage: (...a: unknown[]) => calls.push(['drawImage', ...a]),
    fillText: (...a: unknown[]) => calls.push(['fillText', ...a]),
    measureText: (s: string) => ({ width: s.length * 10 }),
    save: () => calls.push(['save']), restore: () => calls.push(['restore']),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}
const video = (w: number, h: number) => ({ videoWidth: w, videoHeight: h }) as unknown as CanvasImageSource;

describe('the compositor', () => {
  it('fits a source inside its box or fills it', () => {
    expect(fitInto({ width: 1920, height: 1080 }, { x: 0, y: 0, w: 1280, h: 720 }, 'contain')).toMatchObject({ dx: 0, dy: 0, dw: 1280, dh: 720 });
    const tall = fitInto({ width: 1080, height: 1920 }, { x: 0, y: 0, w: 1280, h: 720 }, 'contain');
    expect(tall.dh).toBe(720);
    expect(tall.dx).toBeCloseTo((1280 - 405) / 2);
    const cover = fitInto({ width: 1080, height: 1920 }, { x: 10, y: 20, w: 1280, h: 720 }, 'cover');
    expect(cover).toMatchObject({ dx: 10, dy: 20, dw: 1280, dh: 720, sx: 0 });
    expect(cover.sh).toBeCloseTo(1080 * 720 / 1280);
  });

  it('writes light on dark and dark on light', () => {
    expect(inkFor('#101820')).toBe('#ffffff');
    expect(inkFor('#ffffff')).toBe('#101820');
    expect(inkFor('#ffd400')).toBe('#101820');
  });

  it('wraps text to its box and cuts a word that does not fit', () => {
    const { ctx } = fakeCtx();
    expect(wrapText(ctx, 'one two three four', 90, 3)).toEqual(['one two', 'three', 'four']);
    expect(wrapText(ctx, 'one two three four', 90, 1)).toEqual(['one two']);
    expect(wrapText(ctx, 'abcdefghijklmnop', 60, 2)).toEqual(['abcde…']);
    expect(wrapText(ctx, '', 60, 2)).toEqual([]);
  });

  it('draws visible layers bottom to top, and leaves out what is not captured', () => {
    const scene: Scene = { id: 's', name: 'S', layers: [
      { id: 'bg', kind: 'color', rect: { ...PLACES.full }, visible: true, color: '#223344' },
      { id: 'sc', kind: 'screen', rect: { ...PLACES.full }, visible: true, fit: 'contain' },
      { id: 'ca', kind: 'camera', rect: { ...PLACES.bottomRight }, visible: true, fit: 'cover' },
      { id: 'im', kind: 'image', rect: { ...PLACES.topLeft }, visible: true, fit: 'contain' },
      { id: 'tx', kind: 'text', rect: { ...PLACES.lowerThird }, visible: true, text: 'Ada Lovelace', size: 0.08, color: '#101820' },
      { id: 'no', kind: 'text', rect: { ...PLACES.title }, visible: true, text: '' },
      { id: 'hid', kind: 'color', rect: { ...PLACES.full }, visible: false, color: '#ff0000' },
    ] };
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, scene, { screen: video(1920, 1080), camera: null, images: new Map([['im', video(0, 0)]]) }, { width: 1280, height: 720 });
    const kinds = calls.map((c) => c[0]);
    expect(kinds.filter((k) => k === 'drawImage')).toHaveLength(1); // the screen only: no camera, an empty picture
    expect(calls.filter((c) => c[0] === 'fillText').map((c) => c[1])).toEqual(['Ada Lovelace']);
    expect(calls.filter((c) => c[0] === 'fillRect')).toHaveLength(3); // black, the background, the text's box; not the hidden one
    const none = fakeCtx();
    drawScene(none.ctx, undefined, {}, { width: 10, height: 10 });
    expect(none.calls).toEqual([['fillRect', 0, 0, 10, 10]]);
  });

  it('draws on a timer until stopped, and does nothing without a canvas to draw on', () => {
    const { ctx, calls } = fakeCtx();
    const canvas = { width: 100, height: 50, getContext: () => ctx } as unknown as HTMLCanvasElement;
    let tick: (() => void) | null = null;
    const timers = { set: vi.fn((fn: () => void) => { tick = fn; return 7 as unknown as ReturnType<typeof setInterval>; }), clear: vi.fn() };
    const c = startCompositor(canvas, () => ({ scene: undefined, sources: {} }), 30, timers as never);
    expect(c.running).toBe(true);
    expect(timers.set).toHaveBeenCalledWith(expect.any(Function), 33);
    tick!();
    expect(calls.length).toBe(2);
    c.stop();
    expect(timers.clear).toHaveBeenCalledWith(7);
    expect(c.running).toBe(false);
    const dead = startCompositor({ getContext: () => null } as unknown as HTMLCanvasElement, () => ({ scene: undefined, sources: {} }), 120, timers as never);
    expect(dead.running).toBe(false);
    dead.stop();
  });
});

// ── An audio graph that keeps its settings ─────────────────────────────────
function fakeAudio() {
  const param = (value = 0) => ({ value, setTargetAtTime: vi.fn(function (this: { value: number }, v: number) { this.value = v; }) });
  const node = (extra: Record<string, unknown> = {}) => ({ connect: vi.fn(), disconnect: vi.fn(), ...extra });
  let sample = 0;
  const made: Record<string, unknown[]> = { gain: [], dest: [] };
  const ctx = {
    currentTime: 0,
    createMediaStreamSource: vi.fn(() => node()),
    createBiquadFilter: vi.fn(() => node({ type: '', frequency: param(), Q: param(), gain: param() })),
    createDynamicsCompressor: vi.fn(() => node({ threshold: param(), ratio: param(), knee: param(), attack: param(), release: param() })),
    createGain: vi.fn(() => { const g = node({ gain: param(1) }); made.gain!.push(g); return g; }),
    createAnalyser: vi.fn(() => node({ fftSize: 4, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(sample) })),
    createMediaStreamDestination: vi.fn(() => { const track = { readyState: 'live' }; const d = node({ stream: { getAudioTracks: () => [track] }, track }); made.dest!.push(d); return d; }),
    close: vi.fn(async () => undefined),
  };
  return { ctx: ctx as never, made, setSample: (v: number) => { sample = v; } };
}
const stream = (audio = 1) => ({ getAudioTracks: () => Array.from({ length: audio }, () => ({})) }) as unknown as MediaStream;

describe('the mixer', () => {
  it('measures levels and keeps a gate open while there is sound and a moment after', () => {
    expect(levelDb(new Float32Array(8))).toBe(-100);
    expect(levelDb(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(0);
    expect(levelDb(new Float32Array([0.1, -0.1]))).toBeCloseTo(-20);
    expect(gateOpen(-70, null, false, 999)).toBe(true);
    expect(gateOpen(-40, -50, false, 999)).toBe(true);
    expect(gateOpen(-60, -50, true, 100)).toBe(true);
    expect(gateOpen(-60, -50, true, 300)).toBe(false);
    expect(gateOpen(-60, -50, false, 0)).toBe(false);
  });

  it('keeps filters inside their ranges', () => {
    expect(normalizeFilters(undefined)).toEqual(DEFAULT_FILTERS);
    expect(normalizeFilters({ lowCut: true, eq: { low: 40, mid: -40, high: Number.NaN }, compressor: true, gate: -200 })).toEqual({ lowCut: true, eq: { low: 12, mid: -12, high: 0 }, compressor: true, gate: -80 });
  });

  it('gives each source a strip, sets it, and hands a new track of the mix to each user', () => {
    const { ctx, made } = fakeAudio();
    const mixer = createMixer(ctx);
    expect(mixer.output()).toBeNull();
    expect(mixer.addSource('screen', stream(0))).toBe(false);
    expect(mixer.addSource('screen', stream())).toBe(true);
    expect(mixer.addSource('screen', stream())).toBe(false);
    mixer.setGain('screen', 5);
    mixer.setMuted('screen', true);
    mixer.setFilters('screen', { lowCut: true, compressor: true, eq: { low: 3, mid: 0, high: -2 } });
    expect(mixer.strips()).toEqual([{ id: 'screen', gain: 2, muted: true, filters: { lowCut: true, eq: { low: 3, mid: 0, high: -2 }, compressor: true, gate: null } }]);
    mixer.setGain('missing', 1); mixer.setMuted('missing', true); mixer.setFilters('missing', { lowCut: true });
    const first = mixer.output();
    const second = mixer.output();
    expect(first).not.toBe(second);
    (first as unknown as { readyState: string }).readyState = 'ended';
    mixer.output();
    expect((made.dest![0] as { disconnect: ReturnType<typeof vi.fn> })).toBeTruthy();
    expect(mixer.levels()).toEqual({ screen: -100 });
    mixer.removeSource('screen');
    mixer.removeSource('screen');
    expect(mixer.strips()).toEqual([]);
    mixer.close();
    expect((ctx as unknown as { close: ReturnType<typeof vi.fn> }).close).toHaveBeenCalled();
  });

  it('closes the gate below its level after a moment and opens it again with sound', () => {
    vi.useFakeTimers();
    try {
      const audio = fakeAudio();
      let now = 0;
      const mixer = createMixer(audio.ctx, () => now);
      mixer.addSource('input', stream());
      mixer.setFilters('input', { gate: -50 });
      const gate = audio.made.gain![1] as { gain: { value: number } };
      audio.setSample(0.0001); // -80 dB
      now = 300; vi.advanceTimersByTime(20);
      expect(gate.gain.value).toBe(0);
      audio.setSample(0.5);
      now = 320; vi.advanceTimersByTime(20);
      expect(gate.gain.value).toBe(1);
      audio.setSample(0.0001);
      now = 700; vi.advanceTimersByTime(20);
      expect(gate.gain.value).toBe(0);
      mixer.setFilters('input', { gate: null });
      expect(gate.gain.value).toBe(1);
      mixer.close();
    } finally { vi.useRealTimers(); }
  });
});

// ── A recorder that hands back what it was given ───────────────────────────
class FakeRecorder {
  static isTypeSupported = (type: string) => type === 'video/webm;codecs=vp8,opus' || type === 'audio/webm;codecs=opus';
  static made: FakeRecorder[] = [];
  state = 'inactive';
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: MediaStream, opts?: { mimeType?: string }) { this.mimeType = opts?.mimeType ?? ''; FakeRecorder.made.push(this); }
  start() { this.state = 'recording'; this.ondataavailable?.({ data: new Blob(['a']) }); this.ondataavailable?.({ data: new Blob([]) }); }
  stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['b']) }); this.onstop?.(); }
}

afterEach(() => { FakeRecorder.made = []; vi.restoreAllMocks(); });

describe('the recorder', () => {
  it('picks the first kind of file the browser can make', () => {
    expect(pickMimeType(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus'], FakeRecorder as never)).toBe('video/webm;codecs=vp8,opus');
    expect(pickMimeType(['video/mp4'], FakeRecorder as never)).toBe('');
    expect(pickMimeType(['video/webm'], null)).toBe('');
    expect(typeof recordingAvailable()).toBe('boolean');
  });

  it('records the program, and the voice beside it as its own file', async () => {
    let now = 1000;
    const program = new MediaStream();
    const voice = { getAudioTracks: () => [{}] } as unknown as MediaStream;
    const session = startRecording(program, voice, { Recorder: FakeRecorder as never, now: () => now })!;
    expect(FakeRecorder.made).toHaveLength(2);
    now = 4500;
    const takes = await session.stop();
    expect(takes.map((t) => [t.part, t.mimeType, t.durationMs])).toEqual([['program', 'video/webm;codecs=vp8,opus', 3500], ['voice', 'audio/webm;codecs=opus', 3500]]);
    expect(takes[0]!.blob.size).toBe(2);
    expect(startRecording(program, null, { Recorder: null })).toBeNull();
    const alone = startRecording(program, { getAudioTracks: () => [] } as unknown as MediaStream, { Recorder: FakeRecorder as never });
    expect(FakeRecorder.made).toHaveLength(3);
    await alone!.stop();
  });

  it('names files so they sort by time, and saves one by the browser\'s own download', () => {
    const take = { part: 'voice', startedAt: new Date(2026, 11, 28, 9, 5, 7).getTime(), mimeType: 'audio/webm' } as const;
    expect(fileName(take, { recording: 'recording', voice: 'microphone' })).toBe('Bridge recording 2026-12-28 09.05.07 microphone.webm');
    expect(fileName({ ...take, part: 'program', mimeType: 'video/mp4' }, { recording: 'kayıt', voice: 'mikrofon' })).toBe('Bridge kayıt 2026-12-28 09.05.07.mp4');
    expect(fileName({ ...take, mimeType: 'audio/ogg' }, { recording: 'a/b', voice: 'c' })).toMatch(/^Bridge a-b .* c\.ogg$/);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    saveTake({ id: 't', part: 'program', blob: new Blob(['x']), mimeType: 'video/webm', startedAt: 0, durationMs: 1 }, 'file.webm');
    expect(create).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('keeps a trim inside the take and at least a tenth of a second long', () => {
    expect(trimRange(5000, 1000, 3000)).toEqual({ start: 1000, end: 3000 });
    expect(trimRange(5000, -5, 99999)).toEqual({ start: 0, end: 5000 });
    expect(trimRange(5000, 2000, 2050)).toBeNull();
    expect(trimRange(5000, Number.NaN, Number.NaN)).toEqual({ start: 0, end: 5000 });
    expect(typeof trimmingAvailable()).toBe('boolean');
  });

  it('makes a trimmed copy by playing the part once, and reports what it cannot do', async () => {
    const take: Take = { id: 't', part: 'program', blob: new Blob(['x']), mimeType: 'video/webm', startedAt: 1000, durationMs: 5000 };
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:take');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const doc = document.implementation.createHTMLDocument('t');
    const real = doc.createElement.bind(doc);
    let played: HTMLVideoElement | null = null;
    vi.spyOn(doc, 'createElement').mockImplementation(((tag: string) => {
      const el = real(tag) as HTMLVideoElement & Record<string, unknown>;
      if (tag === 'video') {
        played = el;
        let time = 0;
        Object.defineProperty(el, 'currentTime', { configurable: true, get: () => time, set: (v: number) => { time = v; queueMicrotask(() => el.onseeked?.(new Event('seeked'))); } });
        el.captureStream = () => ({ getTracks: () => [{ stop: vi.fn() }] });
        el.play = async () => { time = 3.2; setTimeout(() => el.ontimeupdate?.(new Event('timeupdate')), 0); };
        el.pause = () => undefined;
        queueMicrotask(() => el.onloadedmetadata?.(new Event('loadedmetadata')));
      }
      return el;
    }) as typeof doc.createElement);
    let now = 0;
    const copy = await trimTake(take, 1000, 3000, { doc, Recorder: FakeRecorder as never, now: () => (now += 100) });
    expect(played).not.toBeNull();
    expect(copy).toMatchObject({ part: 'program', startedAt: 2000, durationMs: 2000 });
    expect(await trimTake(take, 2000, 2010, { doc, Recorder: FakeRecorder as never })).toBeNull();
    expect(await trimTake(take, 0, 1000, { doc, Recorder: null })).toBeNull();
  });

  it('trims a voice take as sound, through mozCaptureStream, ends at the end of the take, and cannot trim with no capture', async () => {
    const take: Take = { id: 'v', part: 'voice', blob: new Blob(['x']), mimeType: 'audio/webm', startedAt: 0, durationMs: 4000 };
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:take');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const make = (capture: 'moz' | 'none') => {
      const doc = document.implementation.createHTMLDocument('t');
      const real = doc.createElement.bind(doc);
      vi.spyOn(doc, 'createElement').mockImplementation(((tag: string) => {
        const el = real(tag) as HTMLVideoElement & Record<string, unknown>;
        if (tag === 'video') {
          let time = 0;
          Object.defineProperty(el, 'currentTime', { configurable: true, get: () => time, set: (v: number) => { time = v; queueMicrotask(() => el.onseeked?.(new Event('seeked'))); } });
          Object.defineProperty(el, 'ended', { configurable: true, get: () => true });
          if (capture === 'moz') el.mozCaptureStream = () => ({ getTracks: () => [{ stop: vi.fn() }] });
          el.play = async () => { setTimeout(() => el.onended?.(new Event('ended')), 0); };
          el.pause = () => undefined;
          queueMicrotask(() => el.onloadedmetadata?.(new Event('loadedmetadata')));
        }
        return el;
      }) as typeof doc.createElement);
      return doc;
    };
    const copy = await trimTake(take, 1000, 4000, { doc: make('moz'), Recorder: FakeRecorder as never });
    expect(copy).toMatchObject({ part: 'voice' });
    expect(FakeRecorder.made.at(-1)!.mimeType).toBe('audio/webm;codecs=opus');
    expect(await trimTake(take, 1000, 4000, { doc: make('none'), Recorder: FakeRecorder as never })).toBeNull();
  });

  it('a recorder that never started still finishes its take, and one with no type names the kind of the part', async () => {
    class Plain extends FakeRecorder { static isTypeSupported = () => false; start() { /* never starts */ } }
    const program = { getAudioTracks: () => [], getVideoTracks: () => [{}], getTracks: () => [] } as unknown as MediaStream;
    const session = startRecording(program, null, { Recorder: Plain as never, now: () => 0 })!;
    const takes = await session.stop();
    expect(takes.map((x) => x.mimeType)).toEqual(['video/webm']);
  });

  it('gives up on a take it cannot read', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bad');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const doc = document.implementation.createHTMLDocument('t');
    const real = doc.createElement.bind(doc);
    vi.spyOn(doc, 'createElement').mockImplementation(((tag: string) => {
      const el = real(tag) as HTMLVideoElement;
      if (tag === 'video') queueMicrotask(() => el.onerror?.(new Event('error')));
      return el;
    }) as typeof doc.createElement);
    const take: Take = { id: 't', part: 'voice', blob: new Blob(['x']), mimeType: 'audio/webm', startedAt: 0, durationMs: 5000 };
    expect(await trimTake(take, 0, 1000, { doc, Recorder: FakeRecorder as never })).toBeNull();
  });
});

describe('the clip buffer (D10-18-15)', () => {
  /** A clock and an interval that the test moves by hand. */
  function manualTime() {
    let now = 0;
    let tick: (() => void) | null = null;
    let every = 0;
    let cleared = false;
    return {
      now: () => now,
      timers: { setInterval: (run: () => void, ms: number) => { tick = run; every = ms; return 1; }, clearInterval: () => { cleared = true; } },
      advance(ms: number) { const end = now + ms; while (now + every <= end) { now += every; tick?.(); } now = end; },
      get every() { return every; },
      get cleared() { return cleared; },
    };
  }
  const program = {} as MediaStream;
  const running = () => FakeRecorder.made.filter((r) => r.state === 'recording').length;

  it('keeps at most two recordings of the program, one clip length apart, each begun again at two lengths old', () => {
    const time = manualTime();
    const buffer = startReplayBuffer(program, 30, { Recorder: FakeRecorder as never, now: time.now, timers: time.timers })!;
    expect(buffer.lengthMs).toBe(30_000);
    expect(time.every).toBe(30_000);
    expect(running()).toBe(1);
    time.advance(30_000);
    expect(running()).toBe(2);
    time.advance(30_000);
    // The first is two lengths old: it goes, and a third takes its place.
    expect(FakeRecorder.made).toHaveLength(3);
    expect(FakeRecorder.made[0]!.state).toBe('inactive');
    expect(running()).toBe(2);
    time.advance(5 * 30_000);
    expect(running()).toBe(2);
    expect(FakeRecorder.made.every((r) => r.stream === program)).toBe(true);
    buffer.stop();
    expect(running()).toBe(0);
    expect(time.cleared).toBe(true);
  });

  it('a length that is not offered is half a minute, a tick after stopping starts nothing, and a stopped buffer gives no clip', async () => {
    const time = manualTime();
    let tick: (() => void) | null = null;
    const timers = { setInterval: (run: () => void, ms: number) => { tick = run; return time.timers.setInterval(run, ms); }, clearInterval: () => {} };
    const buffer = startReplayBuffer(program, 7, { Recorder: FakeRecorder as never, now: time.now, timers })!;
    expect(buffer.lengthMs).toBe(30_000);
    buffer.stop();
    buffer.stop();
    expect(running()).toBe(0);
    // A timer the browser had already queued runs once more: it starts nothing.
    tick!();
    expect(FakeRecorder.made).toHaveLength(1);
    expect(await buffer.clip()).toBeNull();
    expect(startReplayBuffer(program, 30, { Recorder: null as never })).toBeNull();
  });

  it('a clip is the older recording, at least one length long once the buffer has run that long; a new one takes its place', async () => {
    const time = manualTime();
    const buffer = startReplayBuffer(program, 15, { Recorder: FakeRecorder as never, now: time.now, timers: time.timers })!;
    time.advance(15_000 + 9_000);
    const clip = (await buffer.clip())!;
    expect(clip.part).toBe('clip');
    expect(clip.durationMs).toBe(24_000);
    expect(clip.startedAt).toBe(0);
    expect(clip.mimeType).toBe('video/webm;codecs=vp8,opus');
    expect(running()).toBe(2);
    // Right after a clip the next one holds what the younger recording has so far.
    time.advance(1_000);
    expect((await buffer.clip())!.durationMs).toBe(10_000);
    buffer.stop();
    expect(await buffer.clip()).toBeNull();
    buffer.stop();
  });

  it('takes only the lengths it offers, and needs a browser that can record', () => {
    expect(CLIP_LENGTHS_S).toEqual([15, 30, 60]);
    const time = manualTime();
    expect(startReplayBuffer(program, 7, { Recorder: FakeRecorder as never, now: time.now, timers: time.timers })!.lengthMs).toBe(30_000);
    expect(startReplayBuffer(program, 60, { Recorder: FakeRecorder as never, now: time.now, timers: time.timers })!.lengthMs).toBe(60_000);
    expect(startReplayBuffer(program, 30, { Recorder: null })).toBeNull();
  });

  it('an empty recording is no clip', async () => {
    class Silent extends FakeRecorder { start() { this.state = 'recording'; } stop() { this.state = 'inactive'; this.onstop?.(); } }
    const time = manualTime();
    const buffer = startReplayBuffer(program, 30, { Recorder: Silent as never, now: time.now, timers: time.timers })!;
    expect(await buffer.clip()).toBeNull();
    buffer.stop();
  });

  it('names a clip as a clip', () => {
    const take = { part: 'clip' as const, startedAt: new Date(2026, 11, 30, 9, 5, 7).getTime(), mimeType: 'video/webm' };
    expect(fileName(take, { recording: 'Recording', voice: 'voice', clip: 'clip' })).toBe('Bridge clip 2026-12-30 09.05.07.webm');
    expect(fileName(take, { recording: 'Recording', voice: 'voice' })).toBe('Bridge Recording 2026-12-30 09.05.07.webm');
  });
});
