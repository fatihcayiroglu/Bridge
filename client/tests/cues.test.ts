// The sounds of Bridge (core/cues): what they are, when they sound, what is shown and said instead,
// and which events of the server and the page make them. D10-42-11 to D10-42-16.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CUE_KINDS, cueScore, playScore, scoreLength, scorePeak, volumeGain, type AudioContextLike, type CueKind,
} from '../js/core/cues/cue-tones.ts';
import {
  BURST_MS, BURST_SOUNDS, CUE_PREFS_KEY, CueGate, DEFAULT_CUE_PREFS, SAME_CUE_MS,
  loadCuePrefs, normalizeCuePrefs, saveCuePrefs, type CuePrefs,
} from '../js/core/cues/cue-policy.ts';
import { CuePlayer, RING_MAX_MS, SHOW_MS } from '../js/core/cues/cue-player.ts';
import { CueWiring, LOST_AFTER_MS } from '../js/core/cues/cue-wiring.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

const QUIET = { dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' };
const prefs = (over: Partial<CuePrefs> = {}): CuePrefs => ({ ...DEFAULT_CUE_PREFS, sound: { ...DEFAULT_CUE_PREFS.sound }, ...over });

/** An AudioContext that records what was scheduled. */
function fakeContext(state = 'running') {
  const started: Array<{ freq: number; at: number; type: string }> = [];
  const stopped: number[] = [];
  const peaks: number[] = [];
  const ctx: AudioContextLike & { started: typeof started; stopped: typeof stopped; peaks: number[]; state: string } = {
    currentTime: 10,
    destination: {},
    state,
    started, stopped, peaks,
    resume: vi.fn(async () => { ctx.state = 'running'; }),
    createOscillator() {
      let freq = 0;
      const osc = {
        type: 'sine',
        frequency: { setValueAtTime: (v: number) => { freq = v; } },
        connect: () => undefined, disconnect: () => undefined,
        start: (t: number) => { started.push({ freq, at: t, type: osc.type }); },
        stop: (t: number) => { stopped.push(t); },
        onended: null as (() => void) | null,
      };
      return osc;
    },
    createGain() {
      return {
        gain: {
          setValueAtTime: () => undefined,
          linearRampToValueAtTime: (v: number) => { peaks.push(v); },
          exponentialRampToValueAtTime: () => undefined,
        },
        connect: () => undefined, disconnect: () => undefined,
      };
    },
  };
  return ctx;
}

describe('the sounds themselves', () => {
  it('never clip, are short, and no two sound alike', () => {
    const signatures = new Set<string>();
    for (const kind of CUE_KINDS) {
      const score = cueScore(kind);
      expect(score.notes.length).toBeGreaterThan(0);
      expect(scorePeak(score), kind).toBeLessThan(1);
      expect(scoreLength(score), kind).toBeLessThanOrEqual(kind === 'call' ? 1.5 : 0.5);
      for (const n of score.notes) {
        expect(n.freq).toBeGreaterThan(200);
        expect(n.freq).toBeLessThan(2000);
        expect(n.gain).toBeGreaterThan(0);
      }
      signatures.add(score.notes.map(n => `${n.freq}@${n.at}`).join(' '));
    }
    expect(signatures.size).toBe(CUE_KINDS.length);
    expect(cueScore('call').repeatAfter).toBeGreaterThanOrEqual(scoreLength(cueScore('call')));
  });

  it('lost and back are the same two notes, falling and rising', () => {
    const lost = cueScore('connectLost').notes.map(n => n.freq);
    const back = cueScore('connectBack').notes.map(n => n.freq);
    expect(back).toEqual([...lost].reverse());
    expect(lost[0]).toBeGreaterThan(lost[1]);
  });

  it('turns the setting into a gain on a curve, never past 1', () => {
    expect(volumeGain(0)).toBe(0);
    expect(volumeGain(100)).toBe(1);
    expect(volumeGain(50)).toBeCloseTo(0.25);
    expect(volumeGain(250)).toBe(1);
    expect(volumeGain(-5)).toBe(0);
    expect(volumeGain(Number.NaN)).toBe(0);
  });

  it('schedules every note at its time and at the volume chosen, and can be cut short', () => {
    const ctx = fakeContext();
    const stop = playScore(ctx, cueScore('mention'), 100);
    expect(ctx.started.map(s => s.at)).toEqual(cueScore('mention').notes.map(n => 10 + n.at));
    expect(ctx.started[0].type).toBe('triangle');
    expect(Math.max(...ctx.peaks)).toBeCloseTo(0.3);
    stop();
    expect(ctx.stopped.filter(t => t === 0)).toHaveLength(cueScore('mention').notes.length);

    const quiet = fakeContext();
    playScore(quiet, cueScore('mention'), 50);
    expect(Math.max(...quiet.peaks)).toBeCloseTo(0.3 * 0.25);

    const silent = fakeContext();
    playScore(silent, cueScore('mention'), 0);
    expect(silent.started).toHaveLength(0);
  });
});

describe('what is kept on this device', () => {
  beforeEach(() => localStorage.clear());

  it('starts with sounds on, channel messages off, and the line shown and said', () => {
    expect(loadCuePrefs()).toEqual(DEFAULT_CUE_PREFS);
    expect(DEFAULT_CUE_PREFS.channelMessages).toBe(false);
    expect(DEFAULT_CUE_PREFS.show && DEFAULT_CUE_PREFS.announce).toBe(true);
  });

  it('takes nothing it does not understand', () => {
    const odd = normalizeCuePrefs({ volume: 900, sound: { mention: false, call: 'yes', other: true }, show: 1, vibrate: true });
    expect(odd.volume).toBe(100);
    expect(odd.sound.mention).toBe(false);
    expect(odd.sound.call).toBe(true);
    expect(Object.keys(odd.sound).sort()).toEqual([...CUE_KINDS].sort());
    expect(odd.show).toBe(true);
    expect(odd.vibrate).toBe(true);
    localStorage.setItem(CUE_PREFS_KEY, '{not json');
    expect(loadCuePrefs()).toEqual(DEFAULT_CUE_PREFS);
  });

  it('keeps what is saved and tells the page', () => {
    const heard = vi.fn();
    globalThis.addEventListener('bridge:cue-prefs', heard);
    saveCuePrefs(prefs({ volume: 35, channelMessages: true }));
    globalThis.removeEventListener('bridge:cue-prefs', heard);
    expect(loadCuePrefs().volume).toBe(35);
    expect(loadCuePrefs().channelMessages).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('when a cue sounds', () => {
  it('makes no cue for what the person is looking at', () => {
    const gate = new CueGate();
    expect(gate.decide({ kind: 'message', seen: true }, prefs(), QUIET, 0)).toEqual({ sound: false, show: false, announce: false, vibrate: false });
    expect(gate.decide({ kind: 'mention', seen: true }, prefs(), QUIET, 0).show).toBe(false);
    // A voice channel or the connection is not "looked at".
    expect(gate.decide({ kind: 'voiceJoin', seen: true }, prefs(), QUIET, 0).sound).toBe(true);
  });

  it('sounds for a channel message only when asked for', () => {
    expect(new CueGate().decide({ kind: 'message', inChannel: true }, prefs(), QUIET, 0).show).toBe(false);
    expect(new CueGate().decide({ kind: 'message', inChannel: true }, prefs({ channelMessages: true }), QUIET, 0).sound).toBe(true);
  });

  it('is silent in do not disturb and quiet hours, and is still shown and said', () => {
    const dnd = new CueGate().decide({ kind: 'call' }, prefs({ vibrate: true }), { ...QUIET, dnd: true }, 0);
    expect(dnd).toEqual({ sound: false, show: true, announce: true, vibrate: false });
    const night = new Date(2026, 11, 27, 23, 30);
    const quiet = new CueGate().decide({ kind: 'mention' }, prefs(), { ...QUIET, quietEnabled: true }, night.getTime(), night);
    expect(quiet.sound).toBe(false);
    expect(quiet.show).toBe(true);
    const day = new Date(2026, 11, 27, 12, 0);
    expect(new CueGate().decide({ kind: 'mention' }, prefs(), { ...QUIET, quietEnabled: true }, day.getTime(), day).sound).toBe(true);
  });

  it('keeps each sound to what the person allowed', () => {
    const p = prefs({ show: false, announce: true });
    p.sound.voiceJoin = false;
    expect(new CueGate().decide({ kind: 'voiceJoin' }, p, QUIET, 0)).toEqual({ sound: false, show: false, announce: true, vibrate: false });
    expect(new CueGate().decide({ kind: 'mention' }, prefs({ volume: 0 }), QUIET, 0).sound).toBe(false);
  });

  it('does not sound twice for the same thing at once, nor more than a few times in a burst', () => {
    const gate = new CueGate();
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 1000).sound).toBe(true);
    const again = gate.decide({ kind: 'message' }, prefs(), QUIET, 1000 + SAME_CUE_MS - 1);
    expect(again.sound).toBe(false);
    expect(again.show).toBe(true);
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 1000 + SAME_CUE_MS).sound).toBe(true);

    const burst = new CueGate();
    const kinds: CueKind[] = ['message', 'mention', 'voiceJoin', 'voiceLeave', 'connectBack', 'connectLost'];
    const sounded = kinds.map((kind, i) => burst.decide({ kind }, prefs(), QUIET, i * 10).sound);
    expect(sounded.filter(Boolean)).toHaveLength(BURST_SOUNDS);
    // A call always rings.
    expect(burst.decide({ kind: 'call' }, prefs(), QUIET, 100).sound).toBe(true);
    expect(burst.decide({ kind: 'mention' }, prefs(), QUIET, BURST_MS + 100).sound).toBe(true);
  });

  it('does not keep a cue muted when the device clock moves backwards', () => {
    const gate = new CueGate();
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 10_000).sound).toBe(true);
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 10_100).sound).toBe(false);

    // NTP/manual clock adjustment: timestamps recorded in the future no longer count.
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 5_000).sound).toBe(true);
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 5_100).sound).toBe(false);
    expect(gate.decide({ kind: 'message' }, prefs(), QUIET, 5_000 + SAME_CUE_MS).sound).toBe(true);
  });

  it('clears burst entries from the future after a backward clock adjustment', () => {
    const gate = new CueGate();
    const kinds: CueKind[] = ['message', 'mention', 'voiceJoin', 'voiceLeave'];
    for (let i = 0; i < kinds.length; i++) {
      expect(gate.decide({ kind: kinds[i]! }, prefs(), QUIET, 20_000 + i * 10).sound).toBe(true);
    }
    expect(gate.decide({ kind: 'connectBack' }, prefs(), QUIET, 20_100).sound).toBe(false);

    // Without dropping future entries, the four old sounds block the next ten seconds.
    expect(gate.decide({ kind: 'connectBack' }, prefs(), QUIET, 4_000).sound).toBe(true);
    expect(gate.decide({ kind: 'connectLost' }, prefs(), QUIET, 4_100).sound).toBe(true);
  });

  it('vibrates only for what touches the person, and only if they want it', () => {
    expect(new CueGate().decide({ kind: 'mention' }, prefs(), QUIET, 0).vibrate).toBe(false);
    expect(new CueGate().decide({ kind: 'mention' }, prefs({ vibrate: true }), QUIET, 0).vibrate).toBe(true);
    expect(new CueGate().decide({ kind: 'voiceJoin' }, prefs({ vibrate: true }), QUIET, 0).vibrate).toBe(false);
  });
});

describe('the player', () => {
  let ctx: ReturnType<typeof fakeContext>;
  let kept: CuePrefs;
  let player: CuePlayer;
  let currentDevice = { ...QUIET };
  let priorityContacts = new Set<string>();
  const vibrate = vi.fn();
  let now = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    ctx = fakeContext('suspended');
    kept = prefs();
    currentDevice = { ...QUIET };
    priorityContacts = new Set<string>();
    now = 100_000;
    vibrate.mockReset();
    player = new CuePlayer({
      context: () => ctx,
      prefs: () => kept,
      device: () => currentDevice,
      priority: () => priorityContacts,
      now: () => now,
      vibrate,
    });
  });
  afterEach(() => { player.stopRing(); vi.useRealTimers(); });

  it('makes no sound before the page was touched, and still shows and says the cue', () => {
    const outcome = player.cue({ kind: 'mention' }, 'Ada mentioned you');
    expect(outcome.sound).toBe(true);
    expect(ctx.started).toHaveLength(0);
    const shown = document.getElementById('bridge-cue-line')!;
    const said = document.getElementById('bridge-cue-said')!;
    expect(shown.textContent).toBe('Ada mentioned you');
    expect(shown.getAttribute('aria-hidden')).toBe('true');
    expect(said.textContent).toBe('Ada mentioned you');
    expect(said.getAttribute('role')).toBe('status');
    expect(said.getAttribute('aria-live')).toBe('polite');
    vi.advanceTimersByTime(SHOW_MS);
    expect(shown.hidden).toBe(true);
  });

  it('sounds once the page was touched', () => {
    player.unlock();
    expect(ctx.resume).toHaveBeenCalled();
    player.cue({ kind: 'message' }, 'Message from Ada');
    expect(ctx.started.map(s => s.freq)).toEqual(cueScore('message').notes.map(n => n.freq));
  });

  it('restores notification sounds on the next gesture after the browser closes AudioContext', () => {
    const retired = fakeContext('running');
    const fresh = fakeContext('running');
    const context = vi.fn()
      .mockReturnValueOnce(retired)
      .mockReturnValueOnce(fresh);
    const recovering = new CuePlayer({
      context,
      prefs: () => kept,
      device: () => currentDevice,
      now: () => now,
    });

    recovering.unlock();
    expect(context).toHaveBeenCalledTimes(1);
    retired.state = 'closed';
    // Events arriving before the next gesture remain silent; do not attempt
    // to play on the closed context or bypass the browser's autoplay rules.
    recovering.cue({ kind: 'message' }, 'Before the gesture');
    expect(retired.started).toHaveLength(0);

    recovering.unlock();
    expect(context).toHaveBeenCalledTimes(2);
    recovering.cue({ kind: 'connectBack' }, 'Connected again');
    expect(fresh.started).toHaveLength(cueScore('connectBack').notes.length);
    expect(retired.started).toHaveLength(0);
  });

  it('shows without saying, or says without showing, as asked', () => {
    kept = prefs({ show: false });
    player.cue({ kind: 'connectLost' }, 'Connection lost');
    expect(document.getElementById('bridge-cue-line')?.textContent ?? '').toBe('');
    expect(document.getElementById('bridge-cue-said')?.textContent).toBe('Connection lost');
    document.body.innerHTML = '';
    kept = prefs({ announce: false });
    player.cue({ kind: 'connectBack' }, 'Connected again');
    expect(document.getElementById('bridge-cue-line')?.textContent).toBe('Connected again');
    expect(document.getElementById('bridge-cue-said')?.textContent ?? '').toBe('');
  });

  it('rings until the call is answered, again and again, and never longer than the server waits', () => {
    player.unlock();
    player.startRing('call-1', 'Ada is calling', { shown: true });
    const pass = cueScore('call').notes.length;
    expect(ctx.started).toHaveLength(pass);
    expect(document.getElementById('bridge-cue-line')?.textContent ?? '').toBe('');
    expect(document.getElementById('bridge-cue-said')?.getAttribute('aria-live')).toBe('assertive');
    vi.advanceTimersByTime(4000);
    expect(ctx.started).toHaveLength(3 * pass);
    // Another call's end does not stop this one.
    player.stopRing('call-2');
    expect(player.ringing).toBe('call-1');
    player.stopRing('call-1');
    expect(player.ringing).toBeNull();
    vi.advanceTimersByTime(4000);
    expect(ctx.started).toHaveLength(3 * pass);

    player.startRing('call-3', 'Ada is calling');
    player.startRing('call-3', 'Ada is calling');
    expect(ctx.started).toHaveLength(4 * pass);
    vi.advanceTimersByTime(RING_MAX_MS);
    expect(player.ringing).toBeNull();
  });

  it('moves an unanswered call to the fresh AudioContext after a device reset', () => {
    const retired = fakeContext('running');
    const fresh = fakeContext('running');
    const context = vi.fn()
      .mockReturnValueOnce(retired)
      .mockReturnValueOnce(fresh);
    const recovering = new CuePlayer({
      context,
      prefs: () => kept,
      device: () => currentDevice,
      now: () => now,
    });
    recovering.unlock();
    recovering.startRing('reset-call', 'Ada is calling');
    const pass = cueScore('call').notes.length;
    expect(retired.started).toHaveLength(pass);

    retired.state = 'closed';
    // The next ring interval must not try to schedule notes on a closed
    // context, and must not create one without another user gesture.
    vi.advanceTimersByTime(2000);
    expect(retired.started).toHaveLength(pass);
    expect(context).toHaveBeenCalledTimes(1);

    recovering.unlock();
    expect(context).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2000);
    expect(retired.started).toHaveLength(pass);
    expect(fresh.started).toHaveLength(pass);
    recovering.stopRing('reset-call');
    vi.advanceTimersByTime(2000);
    expect(fresh.started).toHaveLength(pass);
  });

  it('stops ringing at once when the sound of calls is turned off', () => {
    player.unlock();
    player.startRing('call-1', 'Ada is calling');
    kept = prefs();
    kept.sound.call = false;
    const before = ctx.started.length;
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(before);
  });

  it('rechecks DND, quiet hours and priority contacts while a call is ringing', () => {
    player.unlock();
    player.startRing('call-1', 'Ada is calling', { from: 'ada' });
    const pass = cueScore('call').notes.length;
    expect(ctx.started).toHaveLength(pass);

    // Turning on DND after the first ring must silence the following passes.
    currentDevice.dnd = true;
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(pass);
    expect(player.ringing).toBe('call-1');

    // Priority contacts are allowed through DND without starting another call.
    priorityContacts.add('ada');
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(2 * pass);

    // The same live check must also respect a quiet-hours window.
    priorityContacts.delete('ada');
    currentDevice.dnd = false;
    currentDevice.quietEnabled = true;
    now = new Date(2027, 0, 2, 23, 30).getTime();
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(2 * pass);

    // At the end of quiet hours, the unanswered call can resume.
    now = new Date(2027, 0, 3, 8, 30).getTime();
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(3 * pass);
  });

  it('ring repeats do not exhaust the notification sound budget', () => {
    player.unlock();
    player.startRing('call-1', 'Ada is calling');

    // Calls must still ring repeatedly, but their passes cannot count as
    // separate notifications and silence an unrelated incoming message.
    const ringNotes = cueScore('call').notes.length;
    vi.advanceTimersByTime(8000);
    expect(ctx.started).toHaveLength(5 * ringNotes);
    const beforeMessage = ctx.started.length;
    const outcome = player.cue({ kind: 'message' }, 'Message from Bo');
    expect(outcome.sound).toBe(true);
    expect(ctx.started).toHaveLength(beforeMessage + cueScore('message').notes.length);
  });

  it('does not repeat a ringing call after the person mutes its volume', () => {
    player.unlock();
    player.startRing('call-1', 'Ada is calling');
    const pass = cueScore('call').notes.length;
    kept.volume = 0;
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(pass);

    kept.volume = 40;
    vi.advanceTimersByTime(2000);
    expect(ctx.started).toHaveLength(2 * pass);
  });

  it('vibrates a phone that is allowed to', () => {
    kept = prefs({ vibrate: true });
    player.cue({ kind: 'message' }, 'Message from Ada');
    expect(vibrate).toHaveBeenCalledWith([80]);
  });

  it('plays a sample in the settings whatever the rules say', () => {
    kept = prefs({ volume: 0 });
    player.sample('voiceLeave', 80);
    expect(ctx.started.map(s => s.freq)).toEqual(cueScore('voiceLeave').notes.map(n => n.freq));
  });
});

describe('the events that make cues', () => {
  type Handler = (p: unknown) => void;
  let handlers: Map<string, Handler>;
  let player: { cue: ReturnType<typeof vi.fn>; startRing: ReturnType<typeof vi.fn>; stopRing: ReturnType<typeof vi.fn>; unlock: ReturnType<typeof vi.fn> };
  let wiring: CueWiring;
  const kinds = () => player.cue.mock.calls.map(([s]) => s.kind);

  beforeEach(() => {
    vi.useFakeTimers();
    handlers = new Map();
    const socket = { on: (e: string, h: Handler) => handlers.set(e, h), off: (e: string) => handlers.delete(e) };
    BridgeRegistry.register('socket', socket as never);
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c-open' }));
    BridgeRegistry.register('getOpenDmId', () => 'dm-open');
    player = { cue: vi.fn(() => ({})), startRing: vi.fn(), stopRing: vi.fn(), unlock: vi.fn() };
    wiring = new CueWiring(player as never, document);
    wiring.start();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  });
  afterEach(() => {
    wiring.stop();
    for (const name of ['socket', 'getMe', 'getCurrentChannel', 'getOpenDmId']) BridgeRegistry.unregister(name);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('cues a direct message from somebody else, never one of the person’s own', () => {
    handlers.get('dm:message')!({ dmId: 'dm-2', userId: 'ada', displayName: 'Ada', content: 'a secret' });
    handlers.get('dm:message')!({ dmId: 'dm-2', userId: 'me', displayName: 'Me' });
    expect(player.cue).toHaveBeenCalledTimes(1);
    const [situation, text] = player.cue.mock.calls[0];
    expect(situation).toEqual({ kind: 'message', from: 'ada', who: 'Ada', seen: false });
    expect(text).toContain('Ada');
    expect(text).not.toContain('secret');
  });

  it('knows which conversation is on screen', () => {
    handlers.get('dm:message')!({ dmId: 'dm-open', userId: 'ada', displayName: 'Ada' });
    expect(player.cue.mock.calls[0][0].seen).toBe(true);
    handlers.get('message:new')!({ channelId: 'c-open', userId: 'ada', displayName: 'Ada' });
    expect(player.cue.mock.calls[1][0]).toEqual({ kind: 'message', inChannel: true, from: 'ada', who: 'Ada', seen: true });
    handlers.get('notification:mention')!({ channelId: 'c-other', fromUser: 'Ada' });
    expect(player.cue.mock.calls[2][0]).toEqual({ kind: 'mention', from: undefined, who: 'Ada', seen: false });
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    handlers.get('notification:reply')!({ channelId: 'c-open', fromUser: 'Ada' });
    expect(player.cue.mock.calls[3][0]).toEqual({ kind: 'mention', from: undefined, who: 'Ada', seen: false });
  });

  it('says that the connection went away only when it stays away, and that it came back', () => {
    document.dispatchEvent(new Event('bridge:socket-disconnected'));
    document.dispatchEvent(new Event('bridge:socket-reconnected'));
    vi.advanceTimersByTime(LOST_AFTER_MS * 2);
    expect(player.cue).not.toHaveBeenCalled();

    document.dispatchEvent(new Event('bridge:socket-disconnected'));
    vi.advanceTimersByTime(LOST_AFTER_MS);
    document.dispatchEvent(new Event('bridge:socket-disconnected'));
    vi.advanceTimersByTime(LOST_AFTER_MS);
    expect(kinds()).toEqual(['connectLost']);
    document.dispatchEvent(new Event('bridge:socket-reconnected'));
    document.dispatchEvent(new Event('bridge:socket-reconnected'));
    expect(kinds()).toEqual(['connectLost', 'connectBack']);
  });

  it('rings for a call the panel took, and stops for an answer here or elsewhere', () => {
    document.dispatchEvent(new CustomEvent('bridge:cue-ring', { detail: { id: 'call-1', name: 'Ada', shown: true } }));
    expect(player.startRing).toHaveBeenCalledWith('call-1', expect.stringContaining('Ada'), { shown: true, from: undefined, who: 'Ada' });
    handlers.get('dm:call:ended')!({ callId: 'call-1', reason: 'answered_elsewhere' });
    handlers.get('dm:call:missed')!({ callId: 'call-1' });
    handlers.get('gdm:call:over')!({ groupId: 'g-1' });
    document.dispatchEvent(new CustomEvent('bridge:cue-ring-stop', { detail: { id: 'call-1' } }));
    expect(player.stopRing.mock.calls.map(([id]) => id)).toEqual(['call-1', 'call-1', 'g-1', 'call-1']);
  });

  it('cues group messages, names somebody it cannot name, and takes no payload as a cue', () => {
    BridgeRegistry.register('groupDmPanel:getCurrentGroup', () => ({ _id: 'g-open' }));
    try {
      handlers.get('gdm:message')!({ groupId: 'g-open', senderId: 'ada', username: 'ada' });
      handlers.get('gdm:message')!({ groupId: 'g-2', authorId: 'bo' });
      handlers.get('gdm:message')!(null);
      handlers.get('dm:message')!({ userId: '   ', dmId: 'x' });
      handlers.get('message:new')!({ userId: 'bo' });
      handlers.get('message:new')!({ userId: 'me', channelId: 'c-open' });
      handlers.get('notification:mention')!({});
    } finally { BridgeRegistry.unregister('groupDmPanel:getCurrentGroup'); }
    handlers.get('gdm:message')!({ groupId: 'g-open', userId: 'cy', displayName: 'Cy' });
    expect(player.cue.mock.calls.map(([s]) => s.seen)).toEqual([true, false, false, false, false]);
    expect(player.cue.mock.calls[1][1]).not.toContain('undefined');
    document.dispatchEvent(new CustomEvent('bridge:cue-ring', { detail: { name: 'No id' } }));
    document.dispatchEvent(new CustomEvent('bridge:cue-ring', { detail: { id: 'c-9' } }));
    expect(player.startRing.mock.calls).toEqual([['c-9', expect.any(String), { shown: false, from: undefined, who: expect.any(String) }]]);
    document.dispatchEvent(new CustomEvent('bridge:cue-ring-stop', {}));
    expect(player.stopRing).toHaveBeenLastCalledWith('');
  });

  it('a person who leaves the voice channel unseen is somebody, and leaving is said for oneself too', () => {
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { joined: true } }));
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { socketId: 's9', joined: false } }));
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { displayName: 'Dee', joined: false } }));
    document.dispatchEvent(new Event('bridge:voice-left'));
    expect(kinds()).toEqual(['voiceJoin', 'voiceLeave', 'voiceLeave', 'voiceLeave']);
    expect(player.cue.mock.calls[2][1]).toContain('Dee');
  });

  it('follows the socket when it is replaced, and lets go of it when stopped', () => {
    const second = new Map<string, Handler>();
    BridgeRegistry.register('socket', { on: (e: string, h: Handler) => second.set(e, h), off: (e: string) => second.delete(e) } as never);
    document.dispatchEvent(new Event('bridge:socket-ready'));
    expect(handlers.size).toBe(0);
    expect(second.has('dm:message')).toBe(true);
    document.dispatchEvent(new Event('bridge:socket-ready'));
    wiring.stop();
    expect(second.size).toBe(0);
    BridgeRegistry.unregister('getMe');
    BridgeRegistry.register('getMe', () => null);
    wiring.start();
    second.get('dm:message')!({ dmId: 'd', userId: 'ada' });
    expect(kinds()).toEqual(['message']);
  });

  it('cues people coming into and leaving the voice channel, with their names', () => {
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { socketId: 's1', userId: 'ada', displayName: 'Ada', joined: true } }));
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { socketId: 's1', userId: 'ada', joined: false } }));
    document.dispatchEvent(new CustomEvent('bridge:voice-peer', { detail: { socketId: 's2', userId: 'me', joined: true } }));
    document.dispatchEvent(new Event('bridge:voice-joined'));
    expect(kinds()).toEqual(['voiceJoin', 'voiceLeave', 'voiceJoin']);
    expect(player.cue.mock.calls[1][1]).toContain('Ada');
  });

  it('lets the page make sound after the first touch, and lets go of everything when stopped', () => {
    document.dispatchEvent(new Event('pointerdown'));
    expect(player.unlock).toHaveBeenCalled();
    wiring.stop();
    expect(handlers.size).toBe(0);
    expect(player.stopRing).toHaveBeenCalled();
  });
});
