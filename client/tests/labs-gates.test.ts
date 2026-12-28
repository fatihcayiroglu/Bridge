// client/tests/labs-gates.test.ts — each feature that Bridge Labs can switch off asks it, and follows a change (D10-24-08).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock('../js/core/api-fetch.js', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
let currentUser: Record<string, unknown> | null = null;
vi.mock('../js/core/state', () => ({ getCurrentUser: () => currentUser }));

import { labOn, labsView, onLabsChange, refreshLabs, resetLabsForTests, type LabsView } from '../js/core/labs/labs-client.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { onSpaceKey, initSpaces } from '../js/core/spaces/space-runtime.ts';
import { appTarget } from '../js/core/spaces/space-target.ts';
import { SpaceStore } from '../js/core/spaces/space-store.ts';
import { makeSpace } from '../js/core/spaces/space-model.ts';
import { WellbeingClock } from '../js/core/wellbeing/wellbeing-runtime.ts';
import { recordHeld, readHeld } from '../js/core/wellbeing/wellbeing-store.ts';
import StatusWordsPart from '../js/core/settings/tabs/StatusWordsPart.svelte';
import MemberListPanel from '../js/core/MemberListPanel.svelte';

const killed = (ids: string[]): LabsView => ({
  channel: 'stable', optIns: [], optOuts: [],
  features: ['spaces', 'space-workflows', 'quiet-summary', 'live-captions', 'status-intent', 'automation'].map((id) => ({
    id, channel: 'stable', where: 'client', requires: [], securitySensitive: false,
    on: !ids.includes(id), reason: ids.includes(id) ? 'killed' : 'on',
  })),
}) as LabsView;
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

beforeAll(async () => { await setLocale('en'); });
beforeEach(() => { localStorage.clear(); resetLabsForTests(); apiFetch.mockReset(); currentUser = { _id: 'u1', presenceStatus: 'online' }; });
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('Labs gates', () => {
  it('space shortcuts do nothing while spaces are switched off', async () => {
    const inbox = vi.fn();
    BridgeRegistry.register('showInbox', inbox);
    const store = new SpaceStore({ ...appTarget, presence: async () => true }, null);
    const s = store.save({ ...makeSpace('work', 'Work'), shortcuts: { inbox: 'Alt+I' } })!;
    await store.activate(s.id);
    const press = () => new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, cancelable: true });
    resetLabsForTests(killed(['spaces']));
    onSpaceKey(store, press());
    expect(inbox).not.toHaveBeenCalled();
    resetLabsForTests(killed([]));
    onSpaceKey(store, press());
    expect(inbox).toHaveBeenCalledTimes(1);
    BridgeRegistry.unregister('showInbox');
  });

  it('the summary after a quiet time waits while switched off, and what was held stays', () => {
    const showSummary = vi.fn();
    const c = new WellbeingClock({ now: () => 1000, visible: () => true, inCall: () => false, quietNow: () => false, toast: vi.fn(), showSummary });
    recordHeld({ kind: 'message', name: 'Ada', at: 1 });
    resetLabsForTests(killed(['quiet-summary']));
    c.maybeSummary();
    expect(showSummary).not.toHaveBeenCalled();
    expect(readHeld()).toHaveLength(1);
    resetLabsForTests(killed([]));
    c.maybeSummary();
    expect(showSummary).toHaveBeenCalledOnce();
  });

  it('intents are neither offered nor shown while switched off, and come back on the next answer', async () => {
    resetLabsForTests(killed(['status-intent']));
    const words = render(StatusWordsPart);
    expect(words.queryByLabelText('What are you open to now?')).toBeNull();
    expect(words.getByLabelText('What are you up to?')).toBeTruthy();
    cleanup();

    document.body.innerHTML = '<aside id="member-list"></aside>';
    apiFetch.mockResolvedValue(json([{ id: 'ada', displayName: 'Ada', status: 'online', intent: 'play' }]));
    const list = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'gate-server' } }));
    await list.findByText('Ada');
    expect(list.queryByText('Looking for a game')).toBeNull();
    apiFetch.mockResolvedValueOnce(json(killed([])));
    await refreshLabs();
    await waitFor(() => expect(list.getByText('Looking for a game')).toBeTruthy());
  });

  it('switched off, the space bar is hidden and the space is left; switched on, the bar comes back', async () => {
    document.body.innerHTML = '<div id="space-bar"></div>';
    resetLabsForTests(killed([]));
    const store = initSpaces();
    const s = store.save(makeSpace('work', 'Work'))!;
    await store.activate(s.id);
    expect(store.active?.id).toBe(s.id);
    apiFetch.mockResolvedValueOnce(json(killed(['spaces'])));
    await refreshLabs();
    await waitFor(() => expect(store.active).toBeNull());
    expect((document.getElementById('space-bar') as HTMLElement).hidden).toBe(true);
    apiFetch.mockResolvedValueOnce(json(killed([])));
    await refreshLabs();
    await waitFor(() => expect((document.getElementById('space-bar') as HTMLElement).hidden).toBe(false));
  });

  it('a store that cannot be written, a broken kept answer and a failing listener change nothing else', async () => {
    localStorage.setItem('bridge_labs_v1', JSON.stringify({ channel: 'stable' }));
    resetLabsForTests(null);
    expect(labsView()).toBeNull();
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    const after = vi.fn();
    onLabsChange(() => { throw new Error('listener'); });
    onLabsChange(after);
    apiFetch.mockResolvedValueOnce(json(killed(['spaces'])));
    await refreshLabs();
    expect(labOn('spaces')).toBe(false);
    expect(after).toHaveBeenCalledOnce();
    set.mockRestore();
  });

  it('status words: no change sends nothing; a choice of end alone with no words keeps no end; a missing presence is online', async () => {
    const sent: Array<Record<string, unknown>> = [];
    BridgeRegistry.register('socket', { connected: true, emit: (_e: string, p: Record<string, unknown>, ack: (r: unknown) => void) => { sent.push(p); ack({ ok: true }); } } as never);
    currentUser = { _id: 'u1', statusText: 'x' };
    const view = render(StatusWordsPart);
    (view.container.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    expect(sent).toEqual([]);
    const text = view.getByLabelText('What are you up to?') as HTMLInputElement;
    text.value = ''; text.dispatchEvent(new Event('input'));
    const clear = view.getByLabelText('Clear') as HTMLSelectElement;
    clear.value = '1h'; clear.dispatchEvent(new Event('change'));
    await waitFor(() => expect((view.getByRole('button', { name: 'Save status' }) as HTMLButtonElement).disabled).toBe(false));
    view.getByRole('button', { name: 'Save status' }).click();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ status: 'online', statusText: '', statusEmoji: '', intent: '', statusExpiresAt: null });
    currentUser = null;
    cleanup();
    const again = render(StatusWordsPart);
    const t2 = again.getByLabelText('What are you up to?') as HTMLInputElement;
    t2.value = 'Hi'; t2.dispatchEvent(new Event('input'));
    await waitFor(() => expect((again.getByRole('button', { name: 'Save status' }) as HTMLButtonElement).disabled).toBe(false));
    again.getByRole('button', { name: 'Save status' }).click();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ status: 'online', statusText: 'Hi' });
    BridgeRegistry.unregister('socket');
  });
});
