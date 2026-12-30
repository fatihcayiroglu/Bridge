// client/tests/space-bar.test.ts — the bar of the space that is on (D10-16).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import SpaceBar from '../js/core/spaces/SpaceBar.svelte';
import { SpaceStore, type ApplyTarget } from '../js/core/spaces/space-store.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { makeSpace, type Space } from '../js/core/spaces/space-model.ts';
import { mountSpaceBar } from '../js/core/spaces/space-bar-mount.ts';

function answer(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const target: ApplyTarget = {
  read: () => ({ theme: 'dark', mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true,
    cues: { volume: 60, sound: { message: true, mention: true, call: true, connectLost: true, connectBack: true, voiceJoin: true, voiceLeave: true }, channelMessages: false, show: true, announce: true, vibrate: false },
    device: { dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' } }),
  theme: vi.fn(), layout: vi.fn(), cues: vi.fn(), device: vi.fn(), performance: vi.fn(), modules: vi.fn(), presence: vi.fn(async () => true),
};
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (text: RegExp) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => text.test(b.textContent ?? ''));
const registered: string[] = [];
const register = (name: string, fn: (...a: never[]) => unknown) => { BridgeRegistry.register(name, fn as never); registered.push(name); };

let instance: ReturnType<typeof mount> | null = null;
let store: SpaceStore;
let clock = 1_000_000;
async function open(space: Partial<Space>) {
  store = new SpaceStore(target, null);
  const s = store.save({ ...makeSpace('custom', 'Desk'), ...space })!;
  store.save(makeSpace('gaming', 'Games'));
  await store.activate(s.id);
  instance = mount(SpaceBar, { target: document.body, props: { store, now: () => clock } });
  await settle();
  return s;
}

beforeEach(() => { localStorage.clear(); apiFetch.mockReset(); vi.useRealTimers(); clock = 1_000_000; });
afterEach(() => {
  if (instance) void unmount(instance);
  instance = null;
  for (const n of registered.splice(0)) BridgeRegistry.unregister(n);
  document.body.innerHTML = '';
});

describe('SpaceBar', () => {
  it('shows nothing while no space is on', async () => {
    store = new SpaceStore(target, null);
    instance = mount(SpaceBar, { target: document.body, props: { store } });
    await settle();
    expect(q('[data-testid="space-bar"]')).toBeNull();
  });

  it('switches to another space, leaves them, or opens their settings', async () => {
    const opened = vi.fn();
    register('openSettingsModal', opened);
    await open({});
    expect(q('.space-bar-name')!.textContent!.trim()).toBe('Desk');
    q<HTMLButtonElement>('.space-bar-name')!.click();
    await settle();
    expect(q('.space-bar-name')!.getAttribute('aria-expanded')).toBe('true');
    button(/^Games$/)!.click();
    await settle();
    expect(q('.space-bar-name')!.textContent!.trim()).toBe('Games');
    q<HTMLButtonElement>('.space-bar-name')!.click();
    await settle();
    button(/Alanları düzenle/)!.click();
    expect(opened).toHaveBeenCalledWith('spaces');
    q<HTMLButtonElement>('.space-bar-name')!.click();
    await settle();
    button(/Alanlardan çık/)!.click();
    await settle();
    expect(q('[data-testid="space-bar"]')).toBeNull();
  });

  it('shows the time, counts a focus period down, and says when it is over', async () => {
    vi.useFakeTimers();
    await open({ widgets: ['clock', 'timer'] });
    expect(q('.space-clock')!.textContent).toMatch(/\d\d/);
    const minutes = q<HTMLSelectElement>('[data-widget="timer"] select')!;
    minutes.value = '15';
    minutes.dispatchEvent(new Event('change', { bubbles: true }));
    button(/Odaklan/)!.click();
    await settle();
    expect(q('.space-timer')!.textContent).toBe('15:00');
    clock += 60_500;
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(q('.space-timer')!.textContent).toBe('14:00');
    button(/Durdur/)!.click();
    await settle();
    expect(q('.space-timer')).toBeNull();
    button(/Odaklan/)!.click();
    clock += 16 * 60_000;
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(document.body.textContent).toMatch(/Süre doldu/);
    vi.useRealTimers();
  });

  it('works the microphone and speaker in a call, and says when there is none', async () => {
    await open({ widgets: ['voice', 'inbox'] });
    expect(document.body.textContent).toMatch(/ses kanalında değilsin/);
    let state = { inVoice: true, muted: false, deafened: false };
    register('voicePanel:getControlState', () => state);
    register('voicePanel:toggleMute', () => { state = { ...state, muted: !state.muted }; });
    register('voicePanel:toggleDeafen', () => { state = { ...state, deafened: !state.deafened }; });
    const inbox = vi.fn();
    register('showInbox', inbox);
    void unmount(instance!);
    instance = mount(SpaceBar, { target: document.body, props: { store } });
    await settle();
    button(/Mikrofonu/)!.click();
    await settle();
    expect(button(/Mikrofonu/)!.getAttribute('aria-pressed')).toBe('true');
    button(/Hoparlörü/)!.click();
    await settle();
    expect(button(/Hoparlörü/)!.getAttribute('aria-pressed')).toBe('true');
    button(/Gelen kutusu/)!.click();
    expect(inbox).toHaveBeenCalled();
  });

  it('keeps a note on this device for this space', async () => {
    const s = await open({ widgets: ['notes'] });
    const area = q<HTMLTextAreaElement>('[data-widget="notes"] textarea')!;
    area.value = 'buy milk';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.dispatchEvent(new Event('change', { bubbles: true }));
    expect(localStorage.getItem(`bridge_space_note_${s.id}`)).toBe('buy milk');
    void unmount(instance!);
    instance = mount(SpaceBar, { target: document.body, props: { store } });
    await settle();
    expect(q<HTMLTextAreaElement>('[data-widget="notes"] textarea')!.value).toBe('buy milk');
  });

  it('opens a pinned channel, community or conversation, and says when one is gone', async () => {
    const servers = [{ _id: 's1', name: 'Home' }];
    const select = vi.fn();
    const go = vi.fn(async () => true);
    const dm = vi.fn();
    await open({ pinned: [
      { kind: 'channel', id: 'c1', serverId: 's1', label: '#general' },
      { kind: 'server', id: 's1', label: 'Home' },
      { kind: 'dm', id: 'u1', label: 'Ada' },
      { kind: 'channel', id: 'c9', serverId: 's9', label: '#elsewhere' },
    ] });
    button(/Ada/)!.click();
    await settle();
    expect(document.body.textContent).toMatch(/Ada artık açılamıyor/);
    button(/#general/)!.click();
    await settle();
    expect(document.body.textContent).toMatch(/#general artık açılamıyor/);
    register('getAvailableServers', () => servers);
    register('selectServer', select);
    button(/#general/)!.click();
    await settle();
    expect(document.body.textContent).toMatch(/#general artık açılamıyor/);
    register('navigateToChannel', go);
    register('openDm', dm);
    button(/#general/)!.click();
    await settle();
    expect(go).toHaveBeenCalledWith('c1', undefined, servers[0]);
    button(/^Home$/)!.click();
    expect(select).toHaveBeenCalledWith(servers[0]);
    button(/Ada/)!.click();
    expect(dm).toHaveBeenCalledWith('u1', 'Ada');
    button(/#elsewhere/)!.click();
    await settle();
    expect(document.body.textContent).toMatch(/#elsewhere artık açılamıyor/);
    go.mockResolvedValueOnce(false);
    button(/#general/)!.click();
    await settle();
    expect(document.body.textContent).toMatch(/#general artık açılamıyor/);
  });

  it('starts a workflow and says how it went', async () => {
    await open({ workflows: [{ serverId: 's1', workflowId: 'w1', label: 'Raid mode' }] });
    const run = () => button(/Raid mode/)!.click();
    apiFetch.mockResolvedValueOnce(answer(200, { run: { status: 'done' } }));
    run(); await settle();
    expect(apiFetch).toHaveBeenLastCalledWith('/api/servers/s1/automation/workflows/w1/run', expect.objectContaining({ method: 'POST' }));
    expect(document.body.textContent).toMatch(/Raid mode başladı/);
    apiFetch.mockResolvedValueOnce(answer(409, { error: 'PAUSED' }));
    run(); await settle();
    expect(document.body.textContent).toMatch(/duraklatılmış/);
    apiFetch.mockResolvedValueOnce(answer(403, { error: 'FORBIDDEN' }));
    run(); await settle();
    expect(document.body.textContent).toMatch(/yetkin yok/);
    apiFetch.mockResolvedValueOnce(new Response('not json', { status: 500 }));
    run(); await settle();
    expect(document.body.textContent).toMatch(/şu anda çalışmadı/);
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    run(); await settle();
    expect(document.body.textContent).toMatch(/şu anda çalışmadı/);
  });

  it('mounts into the page from its own small file', async () => {
    store = new SpaceStore(target, null);
    const s = store.save(makeSpace('focus', 'Quiet'))!;
    await store.activate(s.id);
    const el = document.createElement('div');
    document.body.appendChild(el);
    mountSpaceBar(el, store);
    await settle();
    expect(el.querySelector('[data-testid="space-bar"]')).not.toBeNull();
  });
});
