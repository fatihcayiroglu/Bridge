// D10-34-12 — live captions: cutting speech into pieces, one engine for everything, and what the panel shows.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import LiveCaptionsPanel from '../js/core/voice/transcription/LiveCaptions.svelte';
import { LiveCaptions, LONGEST, SHOWN, SpeechPieces, WAITING, listenTo, spokenText, type Caption, type Listen } from '../js/core/voice/transcription/live-captions.ts';
import { LocalTranscriptionService, MemoryTranscriptStore, TranscriptionError, type EngineStatus, type TranscriptionEngine } from '../js/core/voice/transcription/local-transcription.ts';
import type { TranscriptionRuntime } from '../js/core/voice/transcription/runtime.ts';

const STEP = 3200; // 0.2 s
const loud = (n = STEP) => new Float32Array(n).fill(0.2);
const quiet = (n = STEP) => new Float32Array(n);
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

/** Feeds blocks of 0.2 s: `L` loud, `.` quiet. */
function say(pieces: SpeechPieces, pattern: string, from = 0): number {
  let now = from;
  for (const c of pattern) { now += 200; pieces.push(c === 'L' ? loud() : quiet(), now); }
  return now;
}

describe('SpeechPieces', () => {
  it('cuts at a pause and keeps a little from before the first word', () => {
    const got: Float32Array[] = [];
    const pieces = new SpeechPieces((p) => got.push(p));
    pieces.push(new Float32Array(0), 0);
    const now = say(pieces, '.....LLLLL....');
    expect(got).toHaveLength(1);
    expect([...got[0].slice(0, STEP)].every((v) => v === 0)).toBe(true);
    expect(got[0].filter((v) => v > 0)).toHaveLength(5 * STEP);
    expect(got[0].length).toBe((2 + 5 + 3) * STEP);
    say(pieces, 'LLLL....', now);
    expect(got).toHaveLength(2);
  });

  it('leaves silence and a click out', () => {
    const got: Float32Array[] = [];
    const pieces = new SpeechPieces((p) => got.push(p));
    pieces.push(quiet(), 0);
    pieces.push(loud(800), 50);
    pieces.push(quiet(800), 100);
    pieces.push(quiet(800), 450);
    pieces.stop();
    expect(got).toEqual([]);
  });

  it('writes down somebody who does not pause in parts, with a short last word, and the rest when they leave', () => {
    const got: Float32Array[] = [];
    const pieces = new SpeechPieces((p) => got.push(p));
    const now = say(pieces, `${'L'.repeat(LONGEST / STEP)}L..`);
    say(pieces, '.', now);
    expect(got.map((p) => p.length)).toEqual([LONGEST, 4 * STEP]);
    say(pieces, 'LLLLL', now + 2000);
    pieces.stop();
    expect(got).toHaveLength(3);
  });
});

it('drops what a model says about silence', () => {
  expect(['[BLANK_AUDIO]', '(müzik)', ' ♪ ♪ ', '...', ''].map(spokenText)).toEqual(['', '', '', '', '']);
  expect(spokenText(' Merhaba  [gürültü] dünya. ')).toBe('Merhaba dünya.');
  expect(spokenText('こんにちは')).toBe('こんにちは');
});

/** Somebody whose sound the test makes. */
function ears() {
  const heard = new Map<MediaStream, (pcm: Float32Array) => void>();
  const stopped: MediaStream[] = [];
  let now = 0;
  const listen: Listen = (stream, on) => { heard.set(stream, on); return { stop: () => { stopped.push(stream); } }; };
  const speak = (stream: MediaStream, pattern = 'LLLLL....') => { for (const c of pattern) { now += 200; heard.get(stream)!(c === 'L' ? loud() : quiet()); } };
  return { listen, speak, stopped, heard, now: () => now };
}
const stream = (id: string) => ({ id }) as unknown as MediaStream;

function captioner(caption: (pcm: Float32Array, language: string) => Promise<string>) {
  const ear = ears();
  let shown: Caption[] = [];
  let behind = false;
  const live = new LiveCaptions({ service: { caption }, language: () => 'tr', listen: ear.listen, now: ear.now, changed: (c, b) => { shown = c; behind = b; } });
  return { live, ear, shown: () => shown.map((c) => `${c.name}: ${c.text}`), behind: () => behind };
}

describe('LiveCaptions', () => {
  const [ada, ben] = [stream('a'), stream('b')];
  const people = [{ key: 'sa', userId: 'ada', name: 'Ada', stream: ada }, { key: 'sb', userId: 'ben', name: 'Ben', stream: ben }];

  it('says who said what, in order, one at a time, and shows only the last ones', async () => {
    let running = 0;
    let n = 0;
    const seen: string[] = [];
    const { live, ear, shown } = captioner(async (_pcm, language) => {
      expect(running).toBe(0);
      running += 1; await Promise.resolve(); running -= 1;
      seen.push(language);
      return `söz ${n += 1}`;
    });
    expect(live.follow(people)).toBe(true);
    ear.speak(ada); ear.speak(ben);
    await settle();
    expect(shown()).toEqual(['Ada: söz 1', 'Ben: söz 2']);
    expect(seen).toEqual(['tr', 'tr']);
    for (let i = 0; i < SHOWN; i += 1) { ear.speak(ada); await settle(); }
    expect(shown()).toHaveLength(SHOWN);
    expect(shown().at(-1)).toBe('Ada: söz 6');
  });

  it('listens again to a changed stream, lets go of who left, and hears their last words', async () => {
    const { live, ear, shown } = captioner(async () => 'son');
    live.follow(people);
    live.follow(people);
    expect(ear.heard.size).toBe(2);
    ear.speak(ada, 'LLLLL');
    live.follow([people[1]]);
    await settle();
    expect(shown()).toEqual(['Ada: son']);
    const again = stream('b2');
    live.follow([{ ...people[1], stream: again }]);
    expect(ear.stopped).toEqual([ada, ben]);
    expect(ear.heard.has(again)).toBe(true);
    live.stop();
    live.stop();
    expect(ear.stopped).toHaveLength(3);
    expect(live.follow(people)).toBe(false);
  });

  it('says that it is behind instead of falling behind without end', async () => {
    let let_go: (text: string) => void = () => {};
    const { live, ear, shown, behind } = captioner(() => new Promise((resolve) => { let_go = resolve; }));
    live.follow(people);
    for (let i = 0; i < WAITING; i += 1) ear.speak(ada);
    expect(behind()).toBe(false);
    ear.speak(ada);
    expect(behind()).toBe(true);
    for (let i = 0; i <= WAITING; i += 1) { let_go('x'); await settle(); }
    expect(shown()).toHaveLength(SHOWN);
    expect(behind()).toBe(false);
  });

  it('waits for a voice message, and leaves out what the engine cannot do', async () => {
    vi.useFakeTimers();
    try {
      const answers = [new TranscriptionError('busy'), 'geldi', new TranscriptionError('engine_failed'), '[BLANK_AUDIO]'];
      const { live, ear, shown, behind } = captioner(async () => { const a = answers.shift()!; if (typeof a === 'string') return a; throw a; });
      live.follow(people);
      ear.speak(ada);
      await settle();
      expect(shown()).toEqual([]);
      await vi.advanceTimersByTimeAsync(400);
      expect(shown()).toEqual(['Ada: geldi']);
      ear.speak(ada);
      await settle();
      expect(behind()).toBe(true);
      ear.speak(ada);
      await settle();
      expect([shown(), behind()]).toEqual([['Ada: geldi'], false]);
      expect(answers).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('shows nothing after it ended', async () => {
    let let_go: (text: string) => void = () => {};
    const { live, ear, shown } = captioner(() => new Promise((resolve) => { let_go = resolve; }));
    live.follow(people);
    ear.speak(ada, 'LLLLL');
    ear.speak(ben);
    live.stop();
    let_go('geç');
    await settle();
    expect(shown()).toEqual([]);
  });
});

describe('listenTo', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const voice = { getAudioTracks: () => [{}] } as unknown as MediaStream;

  it('hands on only what is new, at 16 kHz, and closes', () => {
    vi.useFakeTimers();
    const closed = vi.fn(async () => {});
    const ctx = {
      currentTime: 1, sampleRate: 48_000, close: closed, resume: async () => { throw new Error('no'); },
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData: (w: Float32Array) => { w.fill(0.5); } }),
    };
    vi.stubGlobal('AudioContext', class { constructor() { return ctx; } });
    const got: number[] = [];
    const ear = listenTo(voice, (pcm) => got.push(pcm.length))!;
    vi.advanceTimersByTime(200);
    expect(got).toEqual([]);
    ctx.currentTime = 1.2;
    vi.advanceTimersByTime(200);
    ctx.currentTime = 9; // a tab that slept: what the analyser still has
    vi.advanceTimersByTime(200);
    expect(got).toEqual([3200, Math.round(32_768 / 3)]);
    ear.stop();
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(2);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('says when it cannot', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(listenTo(voice, vi.fn())).toBeNull();
    const closed = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', class { close = closed; createMediaStreamSource() { throw new Error('no'); } });
    expect(listenTo(voice, vi.fn())).toBeNull();
    expect(closed).toHaveBeenCalled();
    expect(listenTo({ getAudioTracks: () => [] } as unknown as MediaStream, vi.fn())).toBeNull();
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('no'); } });
    expect(listenTo(voice, vi.fn())).toBeNull();
  });
});

/** An engine the test answers for. */
function engine(first: EngineStatus = 'ready') {
  let status = first;
  const asked: Array<{ language: string; signal: AbortSignal; done(text: string): void; fail(error: Error): void }> = [];
  const it: TranscriptionEngine & { downloadSize(): number } = {
    modelId: 'm', status: () => status, refresh: async () => status, downloadSize: () => 59_000_000,
    download: async () => { status = 'ready'; }, remove: async () => { status = 'absent'; },
    transcribe: (_pcm, language, signal) => new Promise((done, fail) => { asked.push({ language, signal, done, fail }); }),
  };
  return { engine: it, asked };
}
function service(status: EngineStatus = 'ready', optedIn = true) {
  const { engine: e, asked } = engine(status);
  const kept = new Map(optedIn ? [['bridge.transcription.optin.ada', '1']] : []);
  const store = new MemoryTranscriptStore();
  let account: string | null = 'ada';
  const s = new LocalTranscriptionService({ engine: e, store, account: () => account, settings: { get: (k) => kept.get(k) ?? null, set: (k, v) => { kept.set(k, v); }, remove: (k) => { kept.delete(k); } } });
  return { s, asked, store, engine: e, become: (who: string | null) => { account = who; } };
}

describe('captions and voice messages share the engine', () => {
  const pcm = () => new Float32Array(10);
  const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: TranscriptionError) => e.code);

  it('stores nothing, and a voice message comes before the next caption', async () => {
    const { s, asked, store } = service();
    const first = s.caption(pcm(), 'tr');
    expect(await code(s.caption(pcm(), 'tr'))).toBe('busy');
    const message = s.transcribe({ messageId: 'v1', pcm16k: pcm(), language: 'tr', isDirectMessage: false });
    asked[0].done(' merhaba ');
    expect(await first).toBe('merhaba');
    expect(store.size()).toBe(0);
    expect(await code(s.caption(pcm(), 'tr'))).toBe('busy');
    await settle();
    asked[1].done('mesaj');
    expect((await message).text).toBe('mesaj');
    const next = s.caption(pcm(), 'en');
    asked[2].fail(new Error('x'));
    expect(await code(next)).toBe('engine_failed');
  });

  it('asks for the same consent and ends with it', async () => {
    expect(await code(service('ready', false).s.caption(pcm(), 'tr'))).toBe('not_opted_in');
    expect(await code(service('absent').s.caption(pcm(), 'tr'))).toBe('engine_not_ready');
    const { s, asked, become } = service();
    expect(await code(s.caption(new Float32Array(16_000 * 301), 'tr'))).toBe('too_long');
    const running = s.caption(pcm(), 'tr');
    s.cancel();
    expect(asked[0].signal.aborted).toBe(true);
    asked[0].fail(new Error('aborted'));
    expect(await code(running)).toBe('cancelled');
    const other = s.caption(pcm(), 'tr');
    become('ben');
    asked[1].done('x');
    expect(await code(other)).toBe('cancelled');
    become(null);
    expect(await code(s.caption(pcm(), 'tr'))).toBe('no_account');
  });
});

describe('the panel', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(cleanup);
  const voice = stream('v');
  function panel(status: EngineStatus, optedIn: boolean, listen?: Listen) {
    const made = service(status, optedIn);
    const ear = ears();
    const runtime = { engine: made.engine, service: made.s, store: made.store, decode: null } as unknown as TranscriptionRuntime;
    const ui = render(LiveCaptionsPanel, { props: { runtime, listen: listen ?? ear.listen, streams: new Map([['s1', voice]]), userIdFor: (k: string) => (k === 's1' ? 'u1' : undefined), nameFor: (id: string) => (id === 'u1' ? 'Ada' : id) } });
    return { ...made, ...ui, ear };
  }

  it('listens to nobody until asked to, then writes down who speaks, and stops', async () => {
    const { getByTestId, ear, asked, findByText, queryByRole } = panel('ready', true);
    expect(ear.heard.size).toBe(0);
    await fireEvent.click(getByTestId('live-captions-toggle'));
    await waitFor(() => expect(ear.heard.size).toBe(1));
    await fireEvent.change(getByTestId('live-captions-language'), { target: { value: 'de' } });
    const real = Date.now;
    let now = real();
    Date.now = () => (now += 200);
    try { ear.speak(voice); } finally { Date.now = real; }
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0].language).toBe('de');
    asked[0].done('Guten Tag');
    await findByText('Ada');
    expect(getByTestId('live-captions').textContent).toContain('Guten Tag');
    await fireEvent.click(getByTestId('live-captions-toggle'));
    expect(ear.stopped).toEqual([voice]);
    expect(queryByRole('log')).toBeNull();
  });

  it('offers the model first, and begins when it is there', async () => {
    const { getByTestId, ear } = panel('absent', false);
    await fireEvent.click(getByTestId('live-captions-toggle'));
    expect(ear.heard.size).toBe(0);
    await fireEvent.click(getByTestId('transcription-enable'));
    await waitFor(() => expect(ear.heard.size).toBe(1));
  });

  it('says when this browser gives no sound', async () => {
    const { getByTestId, findByRole } = panel('ready', true, () => null);
    await fireEvent.click(getByTestId('live-captions-toggle'));
    await findByRole('alert');
  });
});
