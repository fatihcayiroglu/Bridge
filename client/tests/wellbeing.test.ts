// client/tests/wellbeing.test.ts — digital wellbeing (D10-23): priority contacts, the summary after a quiet time,
// local usage minutes and break reminders, all on this device.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_WELLBEING, HELD_KEY, MAX_HELD, MAX_PRIORITY, USAGE_KEY, PRIORITY_KEY, addMinute, clearHeld, dayKey, lastDays,
  loadPriority, loadWellbeing, normalizePriority, normalizeWellbeing, readHeld, readUsage, recordHeld, savePriority,
  saveWellbeing, summarize, syncPriority,
} from '../js/core/wellbeing/wellbeing-store.ts';
import { WellbeingClock, AWAY_AFTER_MS, initWellbeing, type WellbeingDeps } from '../js/core/wellbeing/wellbeing-runtime.ts';
import { CueGate, silencedFor, DEFAULT_CUE_PREFS } from '../js/core/cues/cue-policy.ts';
import { CuePlayer } from '../js/core/cues/cue-player.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

const QUIET = { dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' };
const DND = { ...QUIET, dnd: true };
const NIGHT = { ...QUIET, quietEnabled: true };
const at = (h: number, m = 0) => new Date(2026, 11, 28, h, m).getTime();

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('settings of wellbeing', () => {
  it('keeps only what makes sense, with the summary on and the rest off at first', () => {
    expect(loadWellbeing()).toEqual(DEFAULT_WELLBEING);
    expect(DEFAULT_WELLBEING).toEqual({ summaries: true, usage: false, breaks: false, breakMinutes: 60 });
    expect(normalizeWellbeing({ summaries: 'yes', usage: true, breaks: 1, breakMinutes: 17 })).toEqual({ summaries: true, usage: true, breaks: false, breakMinutes: 60 });
    expect(saveWellbeing({ summaries: false, usage: true, breaks: true, breakMinutes: 45 })).toEqual({ summaries: false, usage: true, breaks: true, breakMinutes: 45 });
    expect(loadWellbeing().breakMinutes).toBe(45);
    localStorage.setItem('bridge_wellbeing_v1', '{x');
    expect(loadWellbeing()).toEqual(DEFAULT_WELLBEING);
  });

  it('forgets the usage figures when they are turned off', () => {
    saveWellbeing({ ...DEFAULT_WELLBEING, usage: true });
    addMinute(at(10));
    expect(readUsage()).toEqual({ [dayKey(at(10))]: 1 });
    saveWellbeing({ ...DEFAULT_WELLBEING, usage: false });
    expect(localStorage.getItem(USAGE_KEY)).toBeNull();
  });
});

describe('priority contacts', () => {
  it('keeps at most fifty ids, each once, and tells the service worker', async () => {
    expect(normalizePriority(['a', 'a', 'b c', 3, 'x'.repeat(65), 'ok_1'])).toEqual(['a', 'ok_1']);
    expect(normalizePriority('a')).toEqual([]);
    expect(normalizePriority(Array.from({ length: 60 }, (_, i) => `u${i}`))).toHaveLength(MAX_PRIORITY);
    const posts: unknown[] = [];
    const worker = { postMessage: (m: unknown) => posts.push(m) };
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }), controller: null } });
    expect(await savePriority(['ada', 'ben'])).toEqual(['ada', 'ben']);
    expect(loadPriority()).toEqual(['ada', 'ben']);
    expect(JSON.parse(localStorage.getItem(PRIORITY_KEY)!)).toEqual(['ada', 'ben']);
    await syncPriority();
    expect(posts).toEqual([{ type: 'SET_PRIORITY_CONTACTS', ids: ['ada', 'ben'] }, { type: 'SET_PRIORITY_CONTACTS', ids: ['ada', 'ben'] }]);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.reject(new Error('no worker')) } });
    expect(await savePriority(['ada'])).toEqual(['ada']);
    vi.stubGlobal('navigator', {});
    expect(await savePriority([])).toEqual([]);
  });

  it('come through do not disturb and quiet hours; nobody else does', () => {
    const vip = new Set(['ada']);
    expect(silencedFor(QUIET, 'ben', vip)).toBe(false);
    expect(silencedFor(DND, 'ben', vip)).toBe(true);
    expect(silencedFor(DND, 'ada', vip)).toBe(false);
    expect(silencedFor(DND, undefined, vip)).toBe(true);
    expect(silencedFor(NIGHT, 'ada', vip, new Date(at(23)))).toBe(false);
    expect(silencedFor(NIGHT, 'ben', vip, new Date(at(23)))).toBe(true);
    expect(silencedFor(DND, 'ada')).toBe(true);
    const gate = new CueGate();
    expect(gate.decide({ kind: 'message', from: 'ada' }, DEFAULT_CUE_PREFS, DND, 0, new Date(0), vip).sound).toBe(true);
    expect(gate.decide({ kind: 'message', from: 'ben' }, DEFAULT_CUE_PREFS, DND, 5000, new Date(5000), vip).sound).toBe(false);
  });
});

describe('what is held back while it is quiet', () => {
  it('keeps names and kinds, never message text, a hundred at most', () => {
    for (let i = 0; i < MAX_HELD + 5; i++) recordHeld({ kind: 'message', name: `P${i % 7}`, at: i });
    expect(readHeld()).toHaveLength(MAX_HELD);
    recordHeld({ kind: 'call', name: 'n'.repeat(200), at: 1 });
    expect(readHeld().at(-1)!.name).toHaveLength(80);
    clearHeld();
    expect(readHeld()).toEqual([]);
    localStorage.setItem(HELD_KEY, JSON.stringify([null, { kind: 'x', name: 'a', at: 1 }, { kind: 'mention', name: 'Ada', at: 2 }]));
    expect(readHeld()).toEqual([{ kind: 'mention', name: 'Ada', at: 2 }]);
    localStorage.setItem(HELD_KEY, '{x');
    expect(readHeld()).toEqual([]);
  });

  it('counts by kind and names five people at most', () => {
    const held = ['A', 'B', 'A', 'C', 'D', 'E', 'F', 'G'].map((name, i) => ({ kind: (['message', 'mention', 'call'] as const)[i % 3], name, at: i }));
    expect(summarize(held)).toEqual({ messages: 3, mentions: 3, calls: 2, names: ['A', 'B', 'C', 'D', 'E'], more: 2 });
    expect(summarize([{ kind: 'call', name: '', at: 1 }])).toEqual({ messages: 0, mentions: 0, calls: 1, names: [], more: 0 });
  });

  it('the cue player keeps a direct message, a mention and a call that came while quiet, not a channel message', () => {
    const hold = vi.fn();
    const player = new CuePlayer({ context: () => null, prefs: () => DEFAULT_CUE_PREFS, device: () => DND, now: () => 1000, priority: () => new Set(['vip']), hold });
    player.cue({ kind: 'message', from: 'ben', who: 'Ben' }, 'Message from Ben');
    player.cue({ kind: 'message', inChannel: true, from: 'ben', who: 'Ben' }, 'x');
    player.cue({ kind: 'mention', from: 'cem', who: 'Cem' }, 'x');
    player.cue({ kind: 'message', from: 'vip', who: 'Vip' }, 'x');
    player.cue({ kind: 'message', seen: true, from: 'ben', who: 'Ben' }, 'x');
    player.cue({ kind: 'connectLost' }, 'x');
    player.startRing('call-1', 'Ada is calling', { from: 'ada', who: 'Ada' });
    player.startRing('call-2', 'Vip is calling', { from: 'vip', who: 'Vip' });
    player.stopRing();
    expect(hold.mock.calls.map(([h]) => [h.kind, h.name])).toEqual([['message', 'Ben'], ['mention', 'Cem'], ['call', 'Ada']]);
    const quiet = new CuePlayer({ context: () => null, prefs: () => DEFAULT_CUE_PREFS, device: () => QUIET, now: () => 1000, hold });
    hold.mockClear();
    quiet.cue({ kind: 'message', from: 'ben' }, 'x');
    quiet.startRing('call-3', 'x');
    quiet.stopRing();
    expect(hold).not.toHaveBeenCalled();
    const unnamed = new CuePlayer({ context: () => null, prefs: () => DEFAULT_CUE_PREFS, device: () => DND, now: () => 1000 });
    unnamed.cue({ kind: 'mention' }, 'x');
    unnamed.startRing('call-4', 'x');
    unnamed.stopRing();
    expect(readHeld().map((h) => h.name)).toEqual(['', '']);
  });
});

describe('usage on this device', () => {
  it('counts minutes per local day and keeps two weeks', () => {
    for (let i = 0; i < 3; i++) addMinute(at(9, i));
    expect(readUsage()[dayKey(at(9))]).toBe(3);
    const old = new Date(2026, 11, 1, 10).getTime();
    localStorage.setItem(USAGE_KEY, JSON.stringify({ [dayKey(old)]: 5, [dayKey(at(9))]: 3, junk: 9, '2026-12-27': -1, '2026-12-26': 'x' }));
    addMinute(at(10));
    expect(readUsage()).toEqual({ [dayKey(at(10))]: 4 });
    localStorage.setItem(USAGE_KEY, JSON.stringify({ [dayKey(at(10))]: 99999 }));
    addMinute(at(10));
    expect(readUsage()[dayKey(at(10))]).toBe(24 * 60);
    localStorage.setItem(USAGE_KEY, '[1]');
    expect(readUsage()).toEqual({});
    localStorage.setItem(USAGE_KEY, '{x');
    expect(readUsage()).toEqual({});
  });

  it('lists the last days oldest first, with zero for a day without use', () => {
    const days = lastDays(3, at(12), { [dayKey(at(12))]: 7 });
    expect(days.map((d) => d.minutes)).toEqual([0, 0, 7]);
    expect(days[0].day).toBe('2026-12-26');
    expect(lastDays(1, new Date(2027, 0, 1, 0, 30).getTime(), {})[0].day).toBe('2027-01-01');
  });
});

describe('the wellbeing clock', () => {
  function clock(over: Partial<WellbeingDeps> = {}) {
    let now = at(9);
    const toast = vi.fn();
    const showSummary = vi.fn();
    const deps: WellbeingDeps = {
      now: () => now, visible: () => true, inCall: () => false, quietNow: () => false, toast, showSummary, ...over,
    };
    const c = new WellbeingClock(deps);
    return { c, toast, showSummary, advance: (ms: number) => { now += ms; }, get now() { return now; } };
  }

  it('counts a minute only when the person is there and asked for it', () => {
    const k = clock();
    k.c.tick();
    expect(readUsage()).toEqual({});
    saveWellbeing({ ...DEFAULT_WELLBEING, usage: true });
    k.c.tick();
    expect(readUsage()[dayKey(k.now)]).toBe(1);
    k.advance(AWAY_AFTER_MS);
    k.c.tick();
    expect(readUsage()[dayKey(k.now)]).toBe(1);
    k.c.touched();
    k.c.tick();
    expect(readUsage()[dayKey(k.now)]).toBe(2);
    const hidden = clock({ visible: () => false });
    hidden.c.tick();
    expect(readUsage()[dayKey(k.now)]).toBe(2);
  });

  it('says once after a long stretch, never during a call, and starts again after a pause', () => {
    saveWellbeing({ ...DEFAULT_WELLBEING, breaks: true, breakMinutes: 30 });
    let calling = true;
    const k = clock({ inCall: () => calling });
    for (let i = 0; i < 31; i++) { k.c.touched(); k.c.tick(); }
    expect(k.toast).not.toHaveBeenCalled();
    calling = false;
    k.c.touched(); k.c.tick();
    expect(k.toast).toHaveBeenCalledTimes(1);
    expect(k.toast.mock.calls[0][0]).toMatch(/30/);
    for (let i = 0; i < 20; i++) { k.c.touched(); k.c.tick(); }
    k.advance(AWAY_AFTER_MS);
    k.c.tick();
    for (let i = 0; i < 20; i++) { k.c.touched(); k.c.tick(); }
    expect(k.toast).toHaveBeenCalledTimes(1);
    saveWellbeing({ ...DEFAULT_WELLBEING, breaks: false });
    for (let i = 0; i < 40; i++) { k.c.touched(); k.c.tick(); }
    expect(k.toast).toHaveBeenCalledTimes(1);
  });

  it('shows the summary once it is no longer quiet, and clears it when closed', () => {
    let quiet = true;
    const k = clock({ quietNow: () => quiet });
    k.c.maybeSummary();
    recordHeld({ kind: 'message', name: 'Ada', at: 1 });
    k.c.tick();
    expect(k.showSummary).not.toHaveBeenCalled();
    quiet = false;
    k.c.tick();
    k.c.maybeSummary();
    expect(k.showSummary).toHaveBeenCalledTimes(1);
    expect(k.showSummary.mock.calls[0][0]).toMatchObject({ messages: 1, names: ['Ada'] });
    k.showSummary.mock.calls[0][1]();
    expect(readHeld()).toEqual([]);
    saveWellbeing({ ...DEFAULT_WELLBEING, summaries: false });
    recordHeld({ kind: 'call', name: 'Ben', at: 2 });
    k.c.tick();
    expect(k.showSummary).toHaveBeenCalledTimes(1);
    expect(readHeld()).toEqual([]);
  });
});

describe('starting wellbeing in the app', () => {
  it('starts once, listens for the person, and shows a real summary that opens the inbox', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(at(9));
    const showInbox = vi.fn();
    const toast = vi.fn();
    BridgeRegistry.register('showInbox', showInbox as never);
    BridgeRegistry.register('toast', toast as never);
    BridgeRegistry.register('voicePanel:getControlState', (() => ({ inVoice: false })) as never);
    try {
      const c = initWellbeing();
      expect(initWellbeing()).toBe(c);
      saveWellbeing({ ...DEFAULT_WELLBEING, breaks: true, breakMinutes: 30, usage: true });
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      for (let i = 0; i < 30; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown'));
        vi.advanceTimersByTime(60_000);
      }
      expect(toast).toHaveBeenCalledWith(expect.stringMatching(/30/), 'info');
      recordHeld({ kind: 'mention', name: 'Ada', at: 1 });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(document.querySelector('[data-testid="quiet-summary"]')).not.toBeNull());
      expect(document.body.textContent).toMatch(/Ada/);
      (([...document.querySelectorAll<HTMLButtonElement>('[data-testid="quiet-summary"] button')].find((b) => /Gelen kutusunu/.test(b.textContent ?? '')))!).click();
      expect(showInbox).toHaveBeenCalled();
      expect(document.querySelector('[data-testid="quiet-summary"]')).toBeNull();
      expect(readHeld()).toEqual([]);
      // Escape closes it too.
      recordHeld({ kind: 'call', name: 'Ben', at: 2 });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(document.querySelector('[data-testid="quiet-summary"]')).not.toBeNull());
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(document.querySelector('[data-testid="quiet-summary"]')).toBeNull();
      expect(readHeld()).toEqual([]);
    } finally {
      for (const n of ['showInbox', 'toast', 'voicePanel:getControlState']) BridgeRegistry.unregister(n);
    }
  });
});
