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

/** Feeds blocks of 0.2 s: `L` loud, `s` soft, `n` noise, `.` quiet. */
const LEVEL: Record<string, number> = { L: 0.2, s: 0.006, n: 0.02, '.': 0 };
function say(pieces: SpeechPieces, pattern: string): void {
  for (const c of pattern) pieces.push(new Float32Array(STEP).fill(LEVEL[c]));
}
function cutter() {
  const got: Float32Array[] = [];
  return { got, pieces: new SpeechPieces((p) => got.push(p)), seconds: () => got.map((p) => p.length / 16_000) };
}

describe('SpeechPieces', () => {
  it('cuts at a pause and keeps a little from before the first word', () => {
    const { got, pieces } = cutter();
    pieces.push(new Float32Array(0));
    say(pieces, '.....LLLLL.....');
    expect(got).toHaveLength(1);
    expect(got[0].findIndex((v) => v > 0)).toBe(16_000 * 0.3);
    expect(got[0].filter((v) => v > 0)).toHaveLength(5 * STEP);
    say(pieces, 'LLLL.....');
    expect(got).toHaveLength(2);
  });

  it('does not tear a sentence apart at a breath, and waits less for a pause the longer it gets', () => {
    const { pieces, seconds } = cutter();
    say(pieces, 'LLL...LLL.....');
    expect(seconds()).toHaveLength(1);
    say(pieces, `${'L'.repeat(32)}..`);
    expect(seconds()).toHaveLength(2);
  });

  it('hears a soft voice, but neither silence, a click nor a steady noise', () => {
    const soft = cutter();
    say(soft.pieces, '.....ssssss.....');
    expect(soft.got).toHaveLength(1);
    const nothing = cutter();
    say(nothing.pieces, '......');
    nothing.pieces.push(loud(1600));
    say(nothing.pieces, '......');
    nothing.pieces.stop();
    expect(nothing.got).toEqual([]);
    // A fan: taken for a voice at first, and no longer once it is known.
    const fan = cutter();
    say(fan.pieces, 'n'.repeat(300));
    const before = fan.got.length;
    say(fan.pieces, 'n'.repeat(300));
    expect(fan.got).toHaveLength(before);
    say(fan.pieces, 'LLLLnnnnn');
    expect(fan.got).toHaveLength(before + 1);
  });

  it('writes down somebody who does not pause in parts, cut where they were quietest, and the rest when they leave', () => {
    const { got, pieces, seconds } = cutter();
    say(pieces, `${'L'.repeat(40)}.${'L'.repeat(9)}`);
    expect(seconds()).toEqual([8.2]);
    expect(got[0].length).toBeLessThan(LONGEST);
    pieces.stop();
    expect(seconds()).toEqual([8.2, 1.8]);
    pieces.stop();
    expect(got).toHaveLength(2);
    // Nothing is written down twice: the parts are as long as what was said.
    expect(got.reduce((n, p) => n + p.length, 0)).toBe(50 * STEP);
  });
});

it('drops what a model says about silence', () => {
  expect(['[BLANK_AUDIO]', '(müzik)', ' ♪ ♪ ', '...', ''].map(spokenText)).toEqual(['', '', '', '', '']);
  expect(spokenText(' Merhaba  [gürültü] dünya. ')).toBe('Merhaba dünya.');
  expect(spokenText('こんにちは')).toBe('こんにちは');
  expect(spokenText(`Dil${'-T'.repeat(90)} bitti`)).toBe('Dil-T bitti');
  expect(spokenText('ha ha ha, evet evet')).toBe('ha ha ha, evet evet');
});

/** Somebody whose sound the test makes. */
function ears() {
  const heard = new Map<MediaStream, (pcm: Float32Array) => void>();
  const stopped: MediaStream[] = [];
  const listen: Listen = (stream, on) => { heard.set(stream, on); return { stop: () => { stopped.push(stream); } }; };
  const speak = (stream: MediaStream, pattern = 'LLLLL.....') => { for (const c of pattern) heard.get(stream)!(c === 'L' ? loud() : quiet()); };
  return { listen, speak, stopped, heard };
}
const stream = (id: string) => ({ id }) as unknown as MediaStream;

function captioner(caption: (pcm: Float32Array, language: string) => Promise<string>) {
  const ear = ears();
  const ended = vi.fn();
  let shown: Caption[] = [];
  let behind = false;
  const live = new LiveCaptions({ service: { caption, endCaptions: ended }, language: () => 'tr', listen: ear.listen, changed: (c, b) => { shown = c; behind = b; } });
  return { live, ear, shown: () => shown.map((c) => `${c.name}: ${c.text}`), behind: () => behind, ended };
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
    const { live, ear, shown, ended } = captioner(() => new Promise((resolve) => { let_go = resolve; }));
    live.follow(people);
    ear.speak(ada, 'LLLLL');
    ear.speak(ben);
    live.stop();
    expect(ended).toHaveBeenCalledOnce();
    let_go('geç');
    await settle();
    expect(shown()).toEqual([]);
  });
});

it('keeps everybody\'s words apart when they speak at the same time', async () => {
  const people = ['ada', 'ben', 'cem'].map((id) => ({ key: `s-${id}`, userId: id, name: id, stream: stream(id) }));
  const level = [0.1, 0.2, 0.3];
  const { live, ear, shown } = captioner(async (pcm) => `ses ${Math.max(...pcm.slice(0, 16_000)).toFixed(1)}`);
  live.follow(people);
  for (const c of 'LLLLLLLL.....') people.forEach((p, i) => ear.heard.get(p.stream)!(new Float32Array(STEP).fill(c === 'L' ? level[i] : 0)));
  await settle();
  expect(shown().sort()).toEqual(['ada: ses 0.1', 'ben: ses 0.2', 'cem: ses 0.3']);
  live.stop();
});

it('writes down once what one person says over two streams, and again what they repeat', async () => {
  const people = ['ada-1', 'ada-2'].map((key) => ({ key, userId: 'ada', name: 'ada', stream: stream(key) }));
  const { live, ear, shown } = captioner(async () => 'evet');
  live.follow(people);
  ear.speak(people[0].stream);
  await settle();
  ear.speak(people[1].stream);
  await settle();
  expect(shown()).toEqual(['ada: evet']);
  ear.speak(people[0].stream);
  await settle();
  expect(shown()).toEqual(['ada: evet', 'ada: evet']);
  live.stop();
});

it('uses the name that became known after the sound had begun', async () => {
  const sound = stream('late');
  const { live, ear, shown } = captioner(async () => 'merhaba');
  live.follow([{ key: 's-1', userId: 's-1', name: 's-1', stream: sound }]);
  live.follow([{ key: 's-1', userId: 'ada', name: 'Ada', stream: sound }]);
  ear.speak(sound);
  await settle();
  expect(shown()).toEqual(['Ada: merhaba']);
  live.stop();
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

  it('lets go of the model when captions end, unless a voice message needs it', async () => {
    const { s, asked, engine: e } = service();
    e.rest = vi.fn();
    const running = s.caption(pcm(), 'tr');
    s.endCaptions();
    expect(asked[0].signal.aborted).toBe(true);
    expect(e.rest).toHaveBeenCalledOnce();
    asked[0].fail(new Error('aborted'));
    expect(await code(running)).toBe('cancelled');
    const message = s.transcribe({ messageId: 'v2', pcm16k: pcm(), language: 'tr', isDirectMessage: false });
    await settle();
    s.endCaptions();
    expect(e.rest).toHaveBeenCalledOnce();
    asked[1].done('mesaj');
    expect((await message).text).toBe('mesaj');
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
    ear.speak(voice);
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
