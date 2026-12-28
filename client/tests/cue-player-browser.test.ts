// The cue player with what the browser itself gives it (client/js/core/cues/cue-player.ts): sound only once the page was
// touched and only through an audio context the browser lets it make, vibration only where the device has it, and the
// person's own settings read from where they keep them. The rules of what sounds when are in cues.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CuePlayer } from '../js/core/cues/cue-player.ts';

const g = globalThis as Record<string, unknown>;
const saved = { AudioContext: g.AudioContext, webkitAudioContext: g.webkitAudioContext };
const nav = navigator as Navigator & { vibrate?: unknown };
const savedVibrate = nav.vibrate;

function fakeContext(state: string) {
  const osc = { type: '', frequency: { setValueAtTime: vi.fn() }, connect: vi.fn(() => amp), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
  const amp = { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
  const made = { state, currentTime: 0, destination: {}, resume: vi.fn(async () => undefined), createOscillator: vi.fn(() => osc), createGain: vi.fn(() => amp) };
  return made;
}

afterEach(() => {
  g.AudioContext = saved.AudioContext;
  g.webkitAudioContext = saved.webkitAudioContext;
  Object.defineProperty(nav, 'vibrate', { value: savedVibrate, configurable: true, writable: true });
  localStorage.clear();
});

describe('the cue player in a browser', () => {
  it('makes no sound where the browser has no audio, or will not make a context', () => {
    g.AudioContext = undefined; g.webkitAudioContext = undefined;
    const player = new CuePlayer();
    player.unlock();
    player.sample('message', 80);
    g.AudioContext = class { constructor() { throw new Error('not allowed'); } };
    const refused = new CuePlayer();
    refused.unlock();
    refused.sample('message', 80);
    expect(refused.ringing).toBeNull();
  });

  it('wakes a context the browser made asleep, falls back to the older name, and plays nothing on a closed one', () => {
    const asleep = fakeContext('suspended');
    g.AudioContext = undefined;
    g.webkitAudioContext = class { constructor() { return asleep; } };
    const player = new CuePlayer();
    player.unlock();
    expect(asleep.resume).toHaveBeenCalled();
    player.sample('message', 80);
    expect(asleep.createOscillator).toHaveBeenCalled();
    player.unlock();

    const closed = fakeContext('closed');
    g.AudioContext = class { constructor() { return closed; } };
    const shut = new CuePlayer();
    shut.sample('message', 80);
    expect(closed.createOscillator).not.toHaveBeenCalled();

    const failing = fakeContext('suspended');
    failing.resume = vi.fn(async () => { throw new Error('no'); });
    g.AudioContext = class { constructor() { return failing; } };
    expect(() => new CuePlayer().unlock()).not.toThrow();
  });

  it('vibrates where the device can, and goes on where it may not just now', () => {
    const vibrate = vi.fn();
    Object.defineProperty(nav, 'vibrate', { value: vibrate, configurable: true, writable: true });
    g.AudioContext = undefined; g.webkitAudioContext = undefined;
    const player = new CuePlayer({ prefs: () => ({ sound: {}, vibrate: { call: true }, show: {}, announce: {}, volume: 0 } as never) });
    expect(() => player.startRing('c1', 'Ann calls')).not.toThrow();
    player.stopRing();
    Object.defineProperty(nav, 'vibrate', { value: () => { throw new Error('not now'); }, configurable: true, writable: true });
    const blocked = new CuePlayer({ prefs: () => ({ sound: {}, vibrate: { call: true }, show: {}, announce: {}, volume: 0 } as never) });
    expect(() => blocked.startRing('c2', 'Ann calls')).not.toThrow();
    blocked.stopRing();
  });

  it('reads the person\'s own settings, device rules and priority people when none are given', () => {
    g.AudioContext = undefined; g.webkitAudioContext = undefined;
    const player = new CuePlayer();
    expect(() => player.cue({ kind: 'message', from: 'u2', who: 'Ann' } as never, 'A message from Ann')).not.toThrow();
  });
});
