// The room of a voice channel's world (D10-09-03): offered in the channel menu of a voice channel to whoever may
// manage it; the square from above, things put with a click or moved with their fields, what can be seen at once
// is said where it is, and the server's answer is shown in words. Only the network and the permission probe are mocked.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));
vi.mock('../js/core/api-fetch.js', () => ({ apiFetch: mockApiFetch }));
vi.mock('../js/core/globals.js', () => ({ getAPI: () => 'http://api' }));
vi.mock('../js/core/permissions/myPermissions.ts', () => ({ canManageChannels: vi.fn(async () => true), clearPermsCache: vi.fn() }));

import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import ChannelActionMenu from '../js/core/channel-perms/ChannelActionMenu.svelte';
import WorldRoomEditor from '../js/core/world-room/WorldRoomEditor.svelte';
import { NO_STEPS, STEPS_KEPT, problemOf, redo, remember, roomOf, snap, undo, type Item, type Room } from '../js/core/world-room/world-room.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';

const reply = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;
const puts = () => mockApiFetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
let host: HTMLDivElement;
let instance: ReturnType<typeof mount> | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  flushSync();
}
const item = (kind: Item['kind'], x: number, z: number, turned = false): Item => ({ kind, x, z, turned });

beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
beforeEach(() => {
  mockApiFetch.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  if (instance) unmount(instance);
  instance = null;
  for (const k of ['getCurrentServer', 'getMe']) BridgeRegistry.unregister(k);
  document.body.innerHTML = '';
});

describe('what the editor sees at once', () => {
  it('outside, on a spawn, on a fixed prop or on another thing; floor things may lie anywhere inside', () => {
    expect(problemOf([item('crate', 14, 0)], 0)).toBe('OUTSIDE');
    expect(problemOf([item('crate', 0, 0)], 0)).toBe('ON_SPAWN');
    expect(problemOf([item('rug', 0, 0)], 0)).toBeNull();
    expect(problemOf([item('crate', 0, 8)], 0)).toBe('OVERLAP');
    expect(problemOf([item('crate', 10, 10), item('plant', 10.5, 10.5)], 1)).toBe('OVERLAP');
    expect(problemOf([item('bench', 13, 0, true)], 0)).toBeNull();
    expect(snap(3.26)).toBe(3.5);
    expect(roomOf({ theme: 'pink', items: [{ kind: 'sofa', x: 1, z: 1 }, { kind: 'crate', x: 1, z: 2 }], version: 4 }))
      .toEqual({ theme: 'classic', items: [item('crate', 1, 2)], version: 4 });
  });
});

describe('undo and redo (D10-20-09)', () => {
  const room = (items: Item[], theme: Room['theme'] = 'classic', version = 7): Room => ({ theme, items, version });
  it('goes back and forward over the changes, never over the version the server gave', () => {
    let steps = remember(NO_STEPS, room([]));
    let now = room([item('bench', 1, 1)], 'night', 9);
    const back = undo(steps, now)!;
    expect(back.room).toEqual(room([], 'classic', 9));
    steps = back.steps;
    expect(undo(steps, back.room)).toBeNull();
    const ahead = redo(steps, back.room)!;
    expect(ahead.room).toEqual(now);
    expect(redo(ahead.steps, ahead.room)).toBeNull();
    // A new change after an undo cannot be redone over any more.
    steps = remember(back.steps, back.room);
    expect(steps.ahead).toEqual([]);
    now = room([item('crate', 2, 2)]);
    expect(undo(steps, now)!.room.items).toEqual([]);
  });

  it('keeps the last fifty steps, one for the same room twice, and copies what it keeps', () => {
    let steps = NO_STEPS;
    for (let i = 0; i < STEPS_KEPT + 5; i++) steps = remember(steps, room([item('crate', i, 0)]));
    expect(steps.back).toHaveLength(STEPS_KEPT);
    expect(steps.back[0]!.items[0]!.x).toBe(5);
    const same = remember(steps, room([item('crate', STEPS_KEPT + 4, 0)]));
    expect(same.back).toHaveLength(STEPS_KEPT);
    const items = [item('bench', 1, 1)];
    const kept = remember(NO_STEPS, room(items));
    items[0]!.x = 9;
    expect(kept.back[0]!.items[0]!.x).toBe(1);
  });
});

describe('WorldRoomEditor', () => {
  const kept = { theme: 'garden', items: [item('bench', 11.5, -2)], version: 2, updatedAt: 1, may: { change: true } };
  function open(get: unknown = kept, put?: (body: Record<string, unknown>) => Response, onClose = vi.fn()) {
    mockApiFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? (put ?? ((b) => reply({ ...b, version: 3, may: { change: true } })))(JSON.parse(String(init.body))) : reply(get));
    instance = mount(WorldRoomEditor, { target: host, props: { channelId: 'v/1', channelName: '<b>lounge</b>', onClose } });
    return onClose;
  }

  it('shows the kept room, adds a thing with a click on the square and keeps the room with its version', async () => {
    open();
    await settle();
    expect(mockApiFetch.mock.calls[0]![0]).toBe('http://api/api/channels/v%2F1/world-room');
    expect(document.querySelector('#wr-title')!.textContent).toContain('<b>lounge</b>');
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('garden');
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(1);
    // A click at 3/4 across and 1/4 down: (8, -8).
    document.querySelector<HTMLInputElement>('input[value="tree"]')!.click();
    const svg = document.querySelector<SVGSVGElement>('svg.wr-map')!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 384, right: 384, bottom: 384, x: 0, y: 0, toJSON: () => ({}) });
    svg.dispatchEvent(new MouseEvent('click', { clientX: 288, clientY: 96, bubbles: true }));
    flushSync();
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    // On a spawn place: said on its row, and the room is not sent.
    expect(document.querySelector('.wr-problem')!.textContent).toMatch(/where people appear/);
    expect(document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.disabled).toBe(true);
    const z = document.querySelectorAll<HTMLInputElement>('.wr-list li')[1]!.querySelectorAll('input')[1]!;
    z.value = '-11.3';
    z.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(document.querySelector('.wr-problem')?.textContent ?? null).toBeNull();
    document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.click();
    await settle();
    expect(JSON.parse(String((puts()[0]![1] as RequestInit).body))).toEqual({
      theme: 'garden', items: [item('bench', 11.5, -2), item('tree', 8, -11.5)], version: 2,
    });
    expect(document.querySelector('.wr-said')!.textContent).toMatch(/everyone in this world sees it now/);
  });

  it('undoes and redoes a thing put, its place and the colours, by its buttons and by the keyboard', async () => {
    open();
    await settle();
    const [undoButton, redoButton] = [...document.querySelectorAll<HTMLButtonElement>('.wr-footer .btn')].filter((b) => /Undo|Redo/.test(b.textContent!));
    expect(undoButton!.disabled && redoButton!.disabled).toBe(true);
    const svg = document.querySelector<SVGSVGElement>('svg.wr-map')!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 384, right: 384, bottom: 384, x: 0, y: 0, toJSON: () => ({}) });
    svg.dispatchEvent(new MouseEvent('click', { clientX: 288, clientY: 48, bubbles: true }));
    flushSync();
    const select = document.querySelector<HTMLSelectElement>('select')!;
    select.value = 'winter';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    undoButton!.click();
    flushSync();
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('garden');
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    flushSync();
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(1);
    expect(undoButton!.disabled).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    flushSync();
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    redoButton!.click();
    flushSync();
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('winter');
    expect(redoButton!.disabled).toBe(true);
    // In a field, its own undo is left to the field.
    const x = document.querySelector<HTMLInputElement>('.wr-list li input')!;
    x.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    flushSync();
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    // What is kept is the room as it stands after the steps.
    document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.click();
    await settle();
    const body = JSON.parse(String((puts()[0]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.theme).toBe('winter');
    expect(body.version).toBe(2);
  });

  it('lists the earlier versions and brings one back into the editor, kept only when saved (D10-20-10)', async () => {
    mockApiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return reply({ ...JSON.parse(String(init.body)), version: 3, may: { change: true } });
      if (url.endsWith('/world-room/versions')) return reply({ versions: [{ version: 1, theme: 'night', items: 2, savedAt: 1_700_000_000_000 }] });
      if (url.endsWith('/world-room/versions/1')) return reply({ theme: 'night', items: [item('crate', 10, 10), item('rug', 0, 0)], version: 1, savedAt: 1 });
      return reply(kept);
    });
    instance = mount(WorldRoomEditor, { target: host, props: { channelId: 'v1', channelName: 'v', onClose: vi.fn() } });
    await settle();
    const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.wr-card button')].find((b) => b.textContent === name)!;
    button('Earlier versions').click();
    await settle();
    const list = document.querySelector('[data-testid="world-room-versions"]')!;
    expect(list.textContent).toMatch(/Version 1/);
    expect(list.textContent).toMatch(/Night, 2 things/i);
    button('Edit this version').click();
    await settle();
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('night');
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(2);
    expect(document.querySelector('.wr-said')!.textContent).toMatch(/save to keep it/);
    expect(puts()).toHaveLength(0);
    // It is a step: undone, the room is as before.
    button('Undo').click();
    flushSync();
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('garden');
    button('Redo').click();
    flushSync();
    document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.click();
    await settle();
    // Kept on top of the version that is there now, not the old one.
    expect(JSON.parse(String((puts()[0]![1] as RequestInit).body))).toMatchObject({ theme: 'night', version: 2 });
  });

  it('says why the server refused, and shows the room as it is after someone else changed it', async () => {
    open(kept, () => reply({ code: 'SHUTS_IN' }, 400));
    await settle();
    document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.click();
    await settle();
    expect(document.querySelector('.wr-error')!.textContent).toMatch(/leave a way through/);
    mockApiFetch.mockImplementation(async (_u: string, init?: RequestInit) => init?.method === 'PUT'
      ? reply({ code: 'CHANGED', current: { theme: 'night', items: [], version: 5 } }, 409) : reply(kept));
    document.querySelector<HTMLButtonElement>('.wr-footer .btn-primary')!.click();
    await settle();
    expect(document.querySelector('.wr-error')!.textContent).toMatch(/Someone changed the room/);
    expect(document.querySelector<HTMLSelectElement>('select')!.value).toBe('night');
    expect(document.querySelectorAll('.wr-list li')).toHaveLength(0);
    // Their room is not undone into this one.
    expect([...document.querySelectorAll<HTMLButtonElement>('.wr-footer .btn')].find((b) => b.textContent === 'Undo')!.disabled).toBe(true);
  });

  it('without the right to change it, the room is only shown; with the world off, that is said', async () => {
    open({ ...kept, may: { change: false } });
    await settle();
    expect(document.querySelector('.wr-footer .btn-primary')).toBeNull();
    expect(document.querySelector<HTMLSelectElement>('select')!.disabled).toBe(true);
    unmount(instance!);
    instance = null;
    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.appendChild(host);
    mockApiFetch.mockResolvedValue(reply({ code: 'WORLD_OFF' }, 404));
    instance = mount(WorldRoomEditor, { target: host, props: { channelId: 'v1', channelName: 'v', onClose: vi.fn() } });
    await settle();
    expect(document.querySelector('.wr-error')!.textContent).toBe('The world is off on this server.');
  });
});

describe('the channel menu', () => {
  async function openMenu(type?: string) {
    BridgeRegistry.register('getCurrentServer', () => ({ _id: 's1', ownerId: 'someone' }));
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    instance = mount(ChannelActionMenu, { target: host });
    flushSync();
    await BridgeRegistry.call('openChannelMenu', 'v1', 'lounge', new MouseEvent('click', { clientX: 5, clientY: 5 }), type);
    flushSync();
  }

  it('offers the room of a voice channel only', async () => {
    await openMenu('text');
    expect(document.querySelector('[data-testid="world-room-open"]')).toBeNull();
    unmount(instance!);
    instance = null;
    await openMenu('voice');
    mockApiFetch.mockResolvedValue(reply({ theme: 'classic', items: [], version: 0, updatedAt: null, may: { change: true } }));
    document.querySelector<HTMLButtonElement>('[data-testid="world-room-open"]')!.click();
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="world-room"]')).not.toBeNull();
    expect(document.querySelector('#wr-title')!.textContent).toContain('lounge');
  });
});
