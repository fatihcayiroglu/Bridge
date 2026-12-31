import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const registry = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock('../js/core/bridge-registry.ts', () => ({
  BridgeRegistry: {
    register: (key: string, fn: (...args: unknown[]) => unknown) => { registry.set(key, fn); },
    unregister: (key: string) => { registry.delete(key); },
    has: (key: string) => registry.has(key),
    get: (key: string) => registry.get(key) ?? null,
    call: (key: string, ...args: unknown[]) => registry.get(key)?.(...args),
  },
}));

beforeEach(() => {
  registry.clear();
  document.body.innerHTML = `
    <div class="server-list"></div><div class="channel-sidebar"></div>
    <div class="member-list is-collapsed"></div>
    <div id="mobile-backdrop"></div>
  `;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
  Object.defineProperty(window, 'Capacitor', { configurable: true, writable: true, value: undefined });
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('mobile shell module lifecycle', () => {
  it('loading belgede DOMContentLoaded, socket ve auth bariyerlerinde adapteri kurar', async () => {
    vi.useFakeTimers();
    const ready = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');

    await import('../js/mobile.ts');
    expect(registry.has('toggleMemberList')).toBe(true);

    document.dispatchEvent(new Event('DOMContentLoaded'));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);

    document.dispatchEvent(new Event('bridge:socket-ready'));
    await Promise.resolve();
    document.dispatchEvent(new Event('bridge:auth-success'));
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.has('toggleMemberList')).toBe(true);
    ready.mockRestore();
  });

  it('native Capacitor ortaminda web swipe dinleyicilerini kurmaz', async () => {
    const native = vi.fn(() => true);
    Object.defineProperty(window, 'Capacitor', {
      configurable: true, writable: true, value: { isNativePlatform: native },
    });
    const add = vi.spyOn(document, 'addEventListener');

    await import('../js/mobile.ts');

    expect(native).toHaveBeenCalledOnce();
    expect(add.mock.calls.some(([type]) => type === 'touchstart')).toBe(false);
    expect(add.mock.calls.some(([type]) => type === 'touchmove')).toBe(false);
  });

  it('never says the visible part is taller than the window, also while the engine still reports the old size', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    const view = Object.assign(new EventTarget(), { height: 4320, offsetTop: 0 });
    vi.stubGlobal('visualViewport', view);
    await import('../js/mobile.ts');
    const root = document.documentElement.style;
    expect(root.getPropertyValue('--bridge-visual-viewport-height')).toBe('768px');
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('0px');
    view.height = 400; view.dispatchEvent(new Event('resize'));
    expect(root.getPropertyValue('--bridge-visual-viewport-height')).toBe('400px');
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('368px');
    vi.unstubAllGlobals();
  });

  it('a window that grew is not taken for a keyboard while the engine still reports the smaller one', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 320 });
    const view = Object.assign(new EventTarget(), { height: 320, offsetTop: 0 });
    vi.stubGlobal('visualViewport', view);
    await import('../js/mobile.ts');
    const root = document.documentElement.style;
    // WebKit, busy: the window is 768 high, the visible part still said to be the old 320.
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    window.dispatchEvent(new Event('resize'));
    expect(root.getPropertyValue('--bridge-visual-viewport-height')).toBe('768px');
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('0px');
    // Dialogs are fitted to the same: no lower edge is given to their cover for a keyboard that is not there.
    const { seenDownTo } = await import('../js/core/dialog-room.ts');
    expect(seenDownTo()).toBe(768);
    // Caught up: the viewport's own resize says what is seen.
    view.height = 768; view.dispatchEvent(new Event('resize'));
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('0px');
    expect(seenDownTo()).toBe(768);
    // A keyboard after that is one: it only shrinks the visible part.
    view.height = 430; view.dispatchEvent(new Event('resize'));
    expect(root.getPropertyValue('--bridge-visual-viewport-height')).toBe('430px');
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('338px');
    expect(seenDownTo()).toBe(430);
    // A window that grows together with what is seen (the keyboard of Android closing) is read as it is.
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    view.height = 900; window.dispatchEvent(new Event('resize'));
    expect(root.getPropertyValue('--bridge-keyboard-inset')).toBe('0px');
    vi.unstubAllGlobals();
  });
});
