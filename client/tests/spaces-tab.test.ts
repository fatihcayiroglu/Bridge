// client/tests/spaces-tab.test.ts — Settings > Spaces (D10-16).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

import SpacesTab from '../js/core/settings/tabs/SpacesTab.svelte';
import { SpaceStore, type ApplyTarget, type Snapshot, type SyncApi } from '../js/core/spaces/space-store.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { makeSpace } from '../js/core/spaces/space-model.ts';

function answer(status: number, body: unknown) {
  const res = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as Response & { typed: () => Promise<unknown> };
  res.typed = async () => body;
  return res;
}
const settle = async () => { for (let i = 0; i < 12; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const BEFORE: Snapshot = {
  theme: 'aurora', mode: 'compact', density: 'compact', textSize: 'large', memberList: false,
  cues: { volume: 25, sound: { message: false, mention: true, call: true, connectLost: true, connectBack: true, voiceJoin: false, voiceLeave: false }, channelMessages: true, show: false, announce: true, vibrate: true },
  device: { dnd: true, quietEnabled: true, quietStart: '23:00', quietEnd: '07:00' },
};
const target: ApplyTarget = {
  read: () => JSON.parse(JSON.stringify(BEFORE)), theme: vi.fn(), layout: vi.fn(), cues: vi.fn(), device: vi.fn(),
  performance: vi.fn(), modules: vi.fn(), presence: vi.fn(async () => true),
};
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s);
const qa = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)];
const button = (text: RegExp) => qa<HTMLButtonElement>('button').find((b) => text.test(b.textContent ?? ''))!;
const set = (el: HTMLInputElement | HTMLSelectElement, value: string) => { el.value = value; el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
const check = (el: HTMLInputElement, on: boolean) => { el.checked = on; el.dispatchEvent(new Event('change', { bubbles: true })); };

let instance: ReturnType<typeof mount> | null = null;
let store: SpaceStore;
async function open(api: SyncApi | null = null) {
  store = new SpaceStore(target, api);
  instance = mount(SpacesTab, { target: document.body, props: { spaces: store } });
  await settle();
}
const registered: string[] = [];
const register = (name: string, fn: (...a: never[]) => unknown) => { BridgeRegistry.register(name, fn as never); registered.push(name); };

beforeEach(() => { localStorage.clear(); apiFetch.mockReset(); confirm.mockClear(); });
afterEach(() => {
  if (instance) void unmount(instance);
  instance = null;
  for (const n of registered.splice(0)) BridgeRegistry.unregister(n);
  document.body.innerHTML = '';
});

describe('SpacesTab', () => {
  it('makes a space of a kind, edits it and turns it on and off', async () => {
    await open();
    expect(q('[data-testid="spaces-tab"]')!.textContent).toMatch(/Henüz bir alanın yok/);
    set(q<HTMLSelectElement>('#space-kind')!, 'study');
    button(/Alan oluştur/).click();
    await settle();
    expect(store.spaces).toHaveLength(1);
    expect(q('[data-testid="space-editor"]')).not.toBeNull();
    set(q<HTMLInputElement>('#space-name')!, 'Finals');
    set(q<HTMLSelectElement>('#space-theme')!, 'light');
    set(q<HTMLSelectElement>('#space-presence')!, 'idle');
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    expect(store.spaces[0]).toMatchObject({ name: 'Finals', theme: 'light', presence: 'idle', kind: 'study' });
    expect(q('[data-testid="space-editor"]')).toBeNull();
    button(/^Aç$/).click();
    await settle();
    expect(store.activeId).toBe(store.spaces[0].id);
    expect(q('.space-row')!.getAttribute('data-active')).toBe('true');
    button(/Alanlardan çık/).click();
    await settle();
    expect(store.activeId).toBeNull();
  });

  it('takes the app’s current settings into a space, and keeps a name', async () => {
    await open();
    store.save(makeSpace('gaming', 'Games'));
    await settle();
    button(/Düzenle/).click();
    await settle();
    button(/Şu anki ayarlarımı al/).click();
    await settle();
    expect(q<HTMLSelectElement>('#space-theme')!.value).toBe('aurora');
    expect(q<HTMLSelectElement>('#space-layout')!.value).toBe('compact');
    expect(q<HTMLInputElement>('#space-volume')!.value).toBe('25');
    expect(q<HTMLInputElement>('#space-quiet-start')!.value).toBe('23:00');
    set(q<HTMLInputElement>('#space-name')!, '   ');
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    expect(document.body.textContent).toMatch(/adı olmalı/);
    button(/Vazgeç/).click();
    await settle();
    expect(q('[data-testid="space-editor"]')).toBeNull();
    expect(store.spaces[0].theme).toBe('amoled');
  });

  it('orders, removes after asking, and holds at most twelve', async () => {
    await open();
    for (const name of ['One', 'Two']) store.save(makeSpace('custom', name));
    await settle();
    qa<HTMLButtonElement>('.space-row')[0].querySelectorAll<HTMLButtonElement>('.btn-icon')[1].click();
    await settle();
    expect(store.spaces.map((s) => s.name)).toEqual(['Two', 'One']);
    qa<HTMLButtonElement>('.space-row')[1].querySelectorAll<HTMLButtonElement>('.btn-icon')[0].click();
    await settle();
    expect(store.spaces.map((s) => s.name)).toEqual(['One', 'Two']);
    button(/Düzenle/).click();
    await settle();
    confirm.mockResolvedValueOnce(false);
    qa<HTMLButtonElement>('.btn-danger')[0].click();
    await settle();
    expect(store.spaces).toHaveLength(2);
    qa<HTMLButtonElement>('.btn-danger')[0].click();
    await settle();
    expect(store.spaces.map((s) => s.name)).toEqual(['Two']);
    expect(q('[data-testid="space-editor"]')).toBeNull();
    for (let i = 0; i < 11; i++) store.save(makeSpace('custom', `S${i}`));
    await settle();
    button(/Alan oluştur/).click();
    await settle();
    expect(document.body.textContent).toMatch(/En fazla 12/);
  });

  it('chooses widgets and their order, the parts shown, sounds and performance', async () => {
    await open();
    store.save(makeSpace('custom', 'Mine'));
    await settle();
    button(/Düzenle/).click();
    await settle();
    const widget = (name: RegExp) => qa<HTMLElement>('.widget-row').find((r) => name.test(r.textContent ?? ''))!;
    check(widget(/Not/).querySelector('input')!, true);
    check(widget(/Odak sayacı/).querySelector('input')!, true);
    await settle();
    widget(/Odak sayacı/).querySelectorAll<HTMLButtonElement>('.btn-icon')[0].click();
    await settle();
    check(widget(/Saat/).querySelector('input')!, false);
    await settle();
    widget(/Not/).querySelectorAll<HTMLButtonElement>('.btn-icon')[0].click();
    const pins = qa<HTMLInputElement>('fieldset')[1].querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    check(pins, false);
    qa<HTMLInputElement>('input[name="space-perf"]').find((r) => r.value === 'saver')!.click();
    check(qa<HTMLInputElement>('fieldset')[4].querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0], false);
    check(qa<HTMLInputElement>('fieldset')[3].querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0], true);
    check(qa<HTMLInputElement>('fieldset')[3].querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1], true);
    await settle();
    set(q<HTMLInputElement>('#space-quiet-start')!, '21:30');
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    const s = store.spaces[0];
    expect(s.widgets).toEqual(['notes', 'timer']);
    expect(s.modules.pins).toBe(false);
    expect(s.performance).toBe('saver');
    expect(s.audio.sounds.message).toBe(false);
    expect(s.notifications.dnd).toBe(true);
    expect(s.notifications.quiet).toEqual({ enabled: true, start: '21:30', end: '08:00' });
  });

  it('pins the channel that is open, and refuses when none is or the list is full', async () => {
    await open();
    store.save(makeSpace('custom', 'Mine'));
    await settle();
    button(/Düzenle/).click();
    await settle();
    button(/Açık olan kanalı sabitle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/Önce sabitlemek istediğin kanalı aç/);
    register('getCurrentChannel', () => ({ _id: 'c1', name: 'general' }));
    register('currentServer', () => ({ _id: 's1', name: 'Home' }));
    button(/Açık olan kanalı sabitle/).click();
    button(/Açık olan kanalı sabitle/).click();
    await settle();
    expect(qa('.pinned-row').map((r) => r.textContent)).toEqual([expect.stringContaining('#general')]);
    qa<HTMLElement>('.pinned-row')[0].querySelector('button')!.click();
    await settle();
    expect(qa('.pinned-row')).toHaveLength(0);
    const full = { ...store.spaces[0], pinned: Array.from({ length: 12 }, (_, i) => ({ kind: 'server' as const, id: `s${i}`, label: `S${i}` })) };
    store.save(full);
    await settle();
    button(/Düzenle/).click();
    await settle();
    button(/Açık olan kanalı sabitle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/en fazla 12 yer/);
  });

  it('sets a shortcut by pressing it, and refuses one that is taken or reserved', async () => {
    await open();
    store.save({ ...makeSpace('custom', 'Mine'), shortcuts: { inbox: 'Alt+I' } });
    await settle();
    button(/Düzenle/).click();
    await settle();
    const row = (name: RegExp) => qa<HTMLElement>('.shortcut-row').find((r) => name.test(r.textContent ?? ''))!;
    row(/Arkadaşlar/).querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    expect(document.body.textContent).toMatch(/Şimdi tuşlara bas/);
    const key = (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    key({ key: 'Shift', shiftKey: true });
    key({ key: 'k', code: 'KeyK', ctrlKey: true });
    await settle();
    expect(document.body.textContent).toMatch(/zaten kullanılıyor/);
    key({ key: 'f', code: 'KeyF' });
    await settle();
    expect(document.body.textContent).toMatch(/Ctrl, Alt ya da Cmd/);
    key({ key: 'i', code: 'KeyI', altKey: true });
    await settle();
    expect(document.body.textContent).toMatch(/zaten şunu yapıyor/);
    key({ key: 'Dead', code: '', altKey: true });
    await settle();
    expect(document.body.textContent).toMatch(/kısayol olamaz/);
    key({ key: 'f', code: 'KeyF', altKey: true });
    await settle();
    expect(row(/Arkadaşlar/).querySelector('kbd')!.textContent).toBe('Alt+F');
    row(/Arkadaşlar/).querySelectorAll<HTMLButtonElement>('button')[1].click();
    await settle();
    expect(row(/Arkadaşlar/).querySelector('kbd')!.textContent).toBe('yok');
    row(/Gelen kutusu/).querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    key({ key: 'Escape' });
    await settle();
    expect(document.body.textContent).not.toMatch(/Şimdi tuşlara bas/);
    row(/Gelen kutusu/).querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    row(/Gelen kutusu/).querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    expect(store.spaces[0].shortcuts).toEqual({ inbox: 'Alt+I' });
  });

  it('adds the manual workflows of the open community, and says why there are none', async () => {
    await open();
    store.save(makeSpace('creator', 'Make'));
    await settle();
    button(/Düzenle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/önce o topluluğu aç/);
    button(/Vazgeç/).click();
    register('currentServer', () => ({ _id: 's1' }));
    apiFetch.mockResolvedValueOnce(answer(403, {}));
    button(/Düzenle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/yalnızca yönetenler/);
    button(/Vazgeç/).click();
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    button(/Düzenle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/şu anda ulaşılamıyor/);
    button(/Vazgeç/).click();
    apiFetch.mockResolvedValueOnce(answer(200, { workflows: [{ id: 'w1', name: 'Auto', definition: { trigger: { type: 'member.joined' } }, paused: false }] }));
    button(/Düzenle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/el ile çalışan bir iş akışı yok/);
    button(/Vazgeç/).click();
    apiFetch.mockResolvedValueOnce(answer(200, { workflows: [
      { id: 'w2', name: 'Raid mode', definition: { trigger: { type: 'manual' } }, paused: false },
      { id: 'w3', name: 'Off', definition: { trigger: { type: 'manual' } }, paused: true },
    ] }));
    button(/Düzenle/).click();
    await settle();
    expect(apiFetch).toHaveBeenLastCalledWith('/api/servers/s1/automation/workflows');
    button(/Raid mode ekle/).click();
    await settle();
    expect(qa('.pinned-row').map((r) => r.textContent)).toEqual([expect.stringContaining('Raid mode')]);
    expect(button(/Raid mode ekle/)).toBeUndefined();
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    expect(store.spaces[0].workflows).toEqual([{ serverId: 's1', workflowId: 'w2', label: 'Raid mode' }]);
    apiFetch.mockResolvedValueOnce(answer(200, { workflows: [{ id: 'w9', name: 'Seventh', definition: {}, paused: false }, { id: 'w8', name: 'Eighth', definition: { trigger: { type: 'manual' } }, paused: false }] }));
    store.save({ ...store.spaces[0], workflows: Array.from({ length: 6 }, (_, i) => ({ serverId: 's1', workflowId: `x${i}`, label: `X${i}` })) });
    await settle();
    button(/Düzenle/).click();
    await settle();
    button(/Eighth ekle/).click();
    await settle();
    expect(document.body.textContent).toMatch(/en fazla 6 iş akışı/);
    qa<HTMLElement>('.pinned-row')[0].querySelector('button')!.click();
    await settle();
    expect(qa('.pinned-row')).toHaveLength(5);
  });

  it('keeps what only this device does differently, and keeps the list in step when asked', async () => {
    let fail = true;
    const api: SyncApi = {
      get: async () => (fail ? null : { spaces: [], removed: [], version: 0 }),
      put: async () => ({ version: 1 }),
    };
    await open(api);
    store.save(makeSpace('gaming', 'Games'));
    await settle();
    q<HTMLButtonElement>('[role="switch"]')!.click();
    await settle();
    expect(document.body.textContent).toMatch(/şu anda eşitlenemedi/);
    expect(store.syncing).toBe(true);
    q<HTMLButtonElement>('[role="switch"]')!.click();
    await settle();
    expect(store.syncing).toBe(false);
    fail = false;
    q<HTMLButtonElement>('[role="switch"]')!.click();
    await settle();
    expect(q('[role="switch"]')!.getAttribute('aria-checked')).toBe('true');
    button(/Düzenle/).click();
    await settle();
    const own = qa<HTMLInputElement>('fieldset')[7].querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    check(own, true);
    await settle();
    set(q<HTMLSelectElement>('#device-perf')!, 'saver');
    set(q<HTMLSelectElement>('#device-layout')!, 'focus');
    set(q<HTMLSelectElement>('#device-density')!, 'comfortable');
    set(q<HTMLSelectElement>('#device-size')!, 'larger');
    set(q<HTMLInputElement>('#device-volume')!, '10');
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    const id = store.spaces[0].id;
    expect(store.override(id)).toMatchObject({ performance: 'saver', layout: { mode: 'focus', density: 'comfortable', textSize: 'larger' }, audio: { volume: 10 } });
    button(/Düzenle/).click();
    await settle();
    check(qa<HTMLInputElement>('fieldset')[7].querySelector<HTMLInputElement>('input[type="checkbox"]')!, false);
    q<HTMLFormElement>('[data-testid="space-editor"]')!.requestSubmit();
    await settle();
    expect(store.override(id)).toEqual({});
  });

  it('reads the spaces of the app when none is given, and survives without them', async () => {
    instance = mount(SpacesTab, { target: document.body, props: {} });
    await settle();
    expect(document.body.textContent).toMatch(/Henüz bir alanın yok/);
    button(/Alan oluştur/).click();
    q<HTMLButtonElement>('[role="switch"]')!.click();
    await settle();
    void unmount(instance);
    const own = new SpaceStore(target, null);
    own.save(makeSpace('social', 'Friends'));
    register('spaces:store', () => own);
    instance = mount(SpacesTab, { target: document.body, props: {} });
    await settle();
    expect(q('.space-name')!.textContent).toBe('Friends');
  });
});
