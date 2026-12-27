import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  LAYOUT_MODES,
  LAYOUT_STORAGE_KEY,
  __resetLayoutPrefsForTests,
  getLayoutMode,
  isBridgeLayoutMode,
  setLayoutMode,
  subscribeLayoutMode,
} from '../js/core/layout-prefs.ts';

afterEach(() => { localStorage.clear(); __resetLayoutPrefsForTests(); });

describe('layout preference observable contract', () => {
  it('stands on the page at once, and a new start finds it again; a value nobody knows is the classic one', () => {
    const shown = () => document.documentElement.dataset.layout;
    expect([getLayoutMode(), shown()]).toEqual(['classic', 'classic']);
    setLayoutMode('focus');
    expect(shown()).toBe('focus');
    delete document.documentElement.dataset.layout;
    __resetLayoutPrefsForTests();
    expect([getLayoutMode(), shown()]).toEqual(['focus', 'focus']);
    localStorage.setItem(LAYOUT_STORAGE_KEY, 'cozy');
    __resetLayoutPrefsForTests();
    expect([getLayoutMode(), shown()]).toEqual(['classic', 'classic']);
  });

  it('the script before the first paint knows the same key and the same arrangements', () => {
    const page = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    const boot = /<script>\s*\(function \(\) \{\s*var THEMES[\s\S]*?<\/script>/.exec(page)![0].replace(/<\/?script>/g, '');
    for (const mode of [...LAYOUT_MODES, 'cozy']) {
      localStorage.setItem(LAYOUT_STORAGE_KEY, mode); localStorage.setItem('bridge_ui_density', 'compact');
      new Function(boot)();
      expect(document.documentElement.dataset.layout).toBe(mode === 'cozy' ? 'classic' : mode);
      expect(document.documentElement.dataset.uiDensity).toBe('compact');
    }
  });

  it('publishes real layout changes to live subscribers and stops after unsubscribe', () => {
    const seen: string[] = [];
    const stop = subscribeLayoutMode(mode => seen.push(mode));
    expect(seen).toEqual(['classic']);

    setLayoutMode('compact');
    setLayoutMode('focus');
    expect(getLayoutMode()).toBe('focus');
    expect(seen).toEqual(['classic', 'compact', 'focus']);

    stop();
    stop();
    setLayoutMode('classic');
    expect(seen).toEqual(['classic', 'compact', 'focus']);
  });

  it('does not emit duplicate notifications for an idempotent set', () => {
    const listener = vi.fn();
    subscribeLayoutMode(listener);
    listener.mockClear();
    setLayoutMode('classic');
    expect(listener).not.toHaveBeenCalled();
    setLayoutMode('compact');
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith('compact');
  });

  it('uses a snapshot so a subscriber may unsubscribe itself without skipping peers', () => {
    const events: string[] = [];
    let stopFirst = () => {};
    stopFirst = subscribeLayoutMode(mode => {
      events.push(`first:${mode}`);
      if (mode === 'compact') stopFirst();
    });
    subscribeLayoutMode(mode => events.push(`second:${mode}`));
    events.length = 0;

    setLayoutMode('compact');
    setLayoutMode('focus');
    expect(events).toEqual(['first:compact', 'second:compact', 'second:focus']);
  });

  it('isolates a failing subscriber so later consumers still receive the committed mode', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const healthy = vi.fn();
    subscribeLayoutMode(() => { throw new Error('consumer exploded'); });
    subscribeLayoutMode(healthy);
    healthy.mockClear();

    expect(() => setLayoutMode('focus')).not.toThrow();
    expect(getLayoutMode()).toBe('focus');
    expect(healthy).toHaveBeenCalledOnce();
    expect(healthy).toHaveBeenCalledWith('focus');
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('rejects malformed runtime values instead of poisoning shared layout state', () => {
    expect(isBridgeLayoutMode('focus')).toBe(true);
    expect(isBridgeLayoutMode('not-a-layout')).toBe(false);
    expect(() => setLayoutMode('not-a-layout' as never)).toThrow(TypeError);
    expect(getLayoutMode()).toBe('classic');
    expect(() => subscribeLayoutMode(null as never)).toThrow(TypeError);
  });
});
