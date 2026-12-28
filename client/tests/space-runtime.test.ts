// client/tests/space-runtime.test.ts — a space's shortcuts, keeping it in step through the account, and where its
// values go in the app (D10-16).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { onSpaceKey, runShortcut, syncApi, initSpaces, getSpaceStore } from '../js/core/spaces/space-runtime.ts';
import { appTarget, setPresence } from '../js/core/spaces/space-target.ts';
import { SpaceStore } from '../js/core/spaces/space-store.ts';
import { makeSpace } from '../js/core/spaces/space-model.ts';
import { getLayoutMode } from '../js/core/layout-prefs.ts';
import { getTextSize, getUiDensity } from '../js/core/product-preferences.ts';
import { loadCuePrefs } from '../js/core/cues/cue-policy.ts';
import { loadNotificationDevicePolicy } from '../js/core/notifications/notification-device-policy.ts';
import { readStoredTheme } from '../js/core/theme-store.ts';

function answer(status: number, body: unknown) {
  const res = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as Response & { typed: () => Promise<unknown> };
  res.typed = async () => body;
  return res;
}
const press = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
const registered: string[] = [];
const register = (name: string, fn: (...a: never[]) => unknown) => { BridgeRegistry.register(name, fn as never); registered.push(name); };

beforeEach(() => { localStorage.clear(); apiFetch.mockReset(); });
afterEach(() => { for (const n of registered.splice(0)) BridgeRegistry.unregister(n); document.body.innerHTML = ''; });

describe('space shortcuts', () => {
  it('runs what a combination stands for, only while its space is on', async () => {
    const inbox = vi.fn();
    register('showInbox', inbox);
    const target = { ...appTarget, presence: async () => true };
    const store = new SpaceStore(target, null);
    const s = store.save({ ...makeSpace('work', 'Work'), shortcuts: { inbox: 'Alt+I', nextSpace: 'Alt+N', leaveSpace: 'Alt+L', saved: 'Alt+S' } })!;
    const off = press({ key: 'i', code: 'KeyI', altKey: true });
    onSpaceKey(store, off);
    expect(inbox).not.toHaveBeenCalled();
    await store.activate(s.id);
    const on = press({ key: 'i', code: 'KeyI', altKey: true });
    onSpaceKey(store, on);
    expect(inbox).toHaveBeenCalledTimes(1);
    expect(on.defaultPrevented).toBe(true);
    // A key that nothing here answers to is left to the page.
    const saved = press({ key: 's', code: 'KeyS', altKey: true });
    onSpaceKey(store, saved);
    expect(saved.defaultPrevented).toBe(false);
    for (const skip of [press({ key: 'i', code: 'KeyI', altKey: true, repeat: true }), press({ key: 'x', code: 'KeyX', altKey: true }), press({ key: 'Alt', altKey: true })]) {
      onSpaceKey(store, skip);
    }
    const already = press({ key: 'i', code: 'KeyI', altKey: true });
    already.preventDefault();
    onSpaceKey(store, already);
    expect(inbox).toHaveBeenCalledTimes(1);
    const altGr = press({ key: 'i', code: 'KeyI', altKey: true, ctrlKey: true });
    Object.defineProperty(altGr, 'getModifierState', { value: (k: string) => k === 'AltGraph' });
    onSpaceKey(store, altGr);
    expect(inbox).toHaveBeenCalledTimes(1);
    onSpaceKey(store, press({ key: 'l', code: 'KeyL', altKey: true }));
    expect(store.activeId).toBeNull();
  });

  it('says when what a shortcut stands for is not there right now', async () => {
    const store = new SpaceStore({ ...appTarget, presence: async () => true }, null);
    expect(runShortcut(store, 'toggleMute')).toBe(false);
    register('voicePanel:toggleMute', () => { throw new Error('no call'); });
    expect(runShortcut(store, 'toggleMute')).toBe(false);
    const a = store.save(makeSpace('gaming', 'A'))!;
    expect(runShortcut(store, 'nextSpace')).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(store.activeId).toBe(a.id);
    expect(runShortcut(store, 'leaveSpace')).toBe(true);
    expect(store.activeId).toBeNull();
  });
});

describe('the account’s copy of the spaces', () => {
  it('reads it, sends it, and tells a faster device from a failure', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { version: 2, spaces: [], removed: [] }));
    expect(await syncApi.get()).toEqual({ version: 2, spaces: [], removed: [] });
    apiFetch.mockResolvedValueOnce(answer(500, {}));
    expect(await syncApi.get()).toBeNull();
    apiFetch.mockResolvedValueOnce(answer(200, { version: 3 }));
    expect(await syncApi.put([], [], 2)).toEqual({ version: 3 });
    expect(apiFetch).toHaveBeenLastCalledWith('/api/account/spaces', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ spaces: [], removed: [], version: 2 }) }));
    apiFetch.mockResolvedValueOnce(answer(409, { version: 5 }));
    expect(await syncApi.put([], [], 2)).toBe('conflict');
    apiFetch.mockResolvedValueOnce(answer(400, {}));
    expect(await syncApi.put([], [], 2)).toBeNull();
  });
});

describe('where a space’s values go', () => {
  it('sets theme, layout, sounds, quiet hours, motion and the parts shown through their own owners', () => {
    document.body.innerHTML = '<div id="member-list"></div><button id="btn-members"></button>';
    appTarget.theme('light');
    expect(readStoredTheme()).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    appTarget.theme('system');
    expect(readStoredTheme()).toBeNull();
    appTarget.layout('focus', 'compact', 'large', false);
    expect([getLayoutMode(), getUiDensity(), getTextSize()]).toEqual(['focus', 'compact', 'large']);
    expect(document.getElementById('member-list')!.classList.contains('is-collapsed')).toBe(true);
    expect(document.getElementById('btn-members')!.getAttribute('aria-expanded')).toBe('false');
    const snap = appTarget.read();
    expect(snap).toMatchObject({ theme: 'system', mode: 'focus', density: 'compact', textSize: 'large', memberList: false });
    appTarget.layout('classic', 'comfortable', 'standard', true);
    expect(appTarget.read().memberList).toBe(true);
    appTarget.cues({ ...loadCuePrefs(), volume: 15 });
    expect(loadCuePrefs().volume).toBe(15);
    appTarget.device({ dnd: true, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' });
    expect(loadNotificationDevicePolicy().dnd).toBe(true);
    appTarget.performance('saver');
    expect(document.documentElement.dataset.perf).toBe('saver');
    appTarget.performance(null);
    expect(document.documentElement.dataset.perf).toBeUndefined();
    appTarget.modules(['pins', 'pages']);
    expect(document.documentElement.dataset.spaceOff).toBe('pins pages');
    appTarget.modules([]);
    expect(document.documentElement.dataset.spaceOff).toBeUndefined();
    document.body.innerHTML = '';
    appTarget.layout('classic', 'comfortable', 'standard', false);
    expect(appTarget.read().memberList).toBe(true);
  });

  it('sets the status through the connection, and says when that is not possible', async () => {
    expect(await setPresence('dnd')).toBe(false);
    const emit = vi.fn((_e: string, _p: unknown, ack: (r: unknown) => void) => ack({ ok: true, status: 'dnd' }));
    register('socket', { connected: true, emit } as never);
    expect(await appTarget.presence('dnd')).toBe(true);
    expect(emit).toHaveBeenCalledWith('status:update', { status: 'dnd' }, expect.any(Function));
    BridgeRegistry.unregister('socket');
    register('socket', { connected: true, emit: (_e: string, _p: unknown, ack: (r: unknown) => void) => ack({ ok: false }) } as never);
    expect(await setPresence('idle')).toBe(false);
    BridgeRegistry.unregister('socket');
    register('socket', { connected: true, emit: () => undefined } as never);
    expect(await setPresence('idle', 5)).toBe(false);
    // The person's own dot changes with the status the server took; a late answer changes nothing.
    const w = globalThis as unknown as { currentUser?: Record<string, unknown> | null };
    w.currentUser = { _id: 'me', status: 'online' };
    let late: ((r: unknown) => void) | null = null;
    BridgeRegistry.unregister('socket');
    register('socket', { connected: true, emit: (_e: string, _p: unknown, ack: (r: unknown) => void) => { late = ack; ack({ ok: true }); } } as never);
    expect(await setPresence('idle')).toBe(true);
    expect(w.currentUser).toMatchObject({ presenceStatus: 'idle', status: 'idle' });
    late!({ ok: true, status: 'dnd' });
    expect(w.currentUser.status).toBe('idle');
    w.currentUser = null;
  });
});

describe('starting spaces in the app', () => {
  it('registers once, puts the bar up for a space that is on, and pulls on a sign-in when asked to', async () => {
    document.body.innerHTML = '<div id="space-bar"></div>';
    apiFetch.mockResolvedValue(answer(200, { version: 0, spaces: [], removed: [] }));
    const store = initSpaces();
    expect(initSpaces()).toBe(store);
    expect(getSpaceStore()).toBe(store);
    expect(BridgeRegistry.call('spaces:store')).toBe(store);
    const s = store.save(makeSpace('focus', 'Focus'))!;
    expect(await BridgeRegistry.call<Promise<boolean>>('spaces:activate', s.id)).toBe(true);
    expect(await BridgeRegistry.call<Promise<boolean>>('spaces:activate', 3)).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="space-bar"]')).not.toBeNull(), { timeout: 5000 });
    window.dispatchEvent(press({ key: 'x', code: 'KeyX', altKey: true }));
    BridgeRegistry.call('spaces:leave');
    expect(store.activeId).toBeNull();
    await store.setSync(true);
    apiFetch.mockClear();
    document.dispatchEvent(new Event('bridge:auth-success'));
    expect(apiFetch).toHaveBeenCalledWith('/api/account/spaces');
    // When another device keeps a newer list, the connection says so and this device reads it.
    const handlers: Record<string, (p: unknown) => void> = {};
    register('socket', { on: (e: string, fn: (p: unknown) => void) => { handlers[e] = fn; } } as never);
    document.dispatchEvent(new Event('bridge:socket-ready'));
    document.dispatchEvent(new Event('bridge:socket-ready'));
    apiFetch.mockClear();
    handlers['account:spaces']({ revision: 0 });
    expect(apiFetch).not.toHaveBeenCalled();
    handlers['account:spaces']({ revision: 99 });
    expect(apiFetch).toHaveBeenCalledWith('/api/account/spaces');
    await store.setSync(false);
  });
});
