// client/tests/labs.test.ts — Bridge Labs (D10-24) in the client: what the server says is on, Settings > Labs with its
// warning before anything experimental, the operator page, and the features that ask.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const confirm = vi.hoisted(() => vi.fn(async (_o: { message: string; warning?: string }) => true));
const prompt = vi.hoisted(() => vi.fn(async (_o: { message: string }) => 'incident' as string | null));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm, promptProductText: prompt }));

import {
  forgetLabs, initLabs, labOn, labsView, onLabsChange, refreshLabs, resetLabsForTests, saveLabsChoice, type LabsView,
} from '../js/core/labs/labs-client.ts';
import { labOnLive } from '../js/core/labs/labs-live.svelte.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import LabsTab from '../js/core/settings/tabs/LabsTab.svelte';
import AdminLabs from '../js/admin/AdminLabs.svelte';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const feature = (id: string, channel: string, on: boolean, reason: string, extra: Record<string, unknown> = {}) =>
  ({ id, channel, where: 'client', requires: [], securitySensitive: false, on, reason, ...extra });
const VIEW = (over: Partial<LabsView> = {}): LabsView => ({
  channel: 'stable', optIns: [], optOuts: [],
  features: [
    feature('spaces', 'stable', true, 'on'),
    feature('space-workflows', 'stable', false, 'dependency', { blockedBy: 'automation' }),
    feature('beta-thing', 'beta', false, 'channel'),
    feature('try-thing', 'experimental', false, 'channel'),
    feature('e2ee-messages', 'experimental', false, 'operator', { securitySensitive: true }),
  ],
  ...over,
}) as LabsView;
const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};

beforeAll(async () => { await setLocale('en'); });
beforeEach(() => {
  localStorage.clear(); resetLabsForTests(); apiFetch.mockReset(); confirm.mockReset(); confirm.mockResolvedValue(true);
  prompt.mockReset(); prompt.mockResolvedValue('incident');
});
afterEach(() => { cleanup(); BridgeRegistry.unregister('socket'); });

describe('labs-client', () => {
  it('before any answer a stable feature is on and anything else off; then the server decides', async () => {
    expect(labOn('spaces')).toBe(true);
    expect(labOn('e2ee-messages')).toBe(false);
    expect(labOn('unknown')).toBe(false);
    apiFetch.mockResolvedValueOnce(json(VIEW({ features: [feature('spaces', 'stable', false, 'killed')] })));
    const heard = vi.fn();
    const off = onLabsChange(heard);
    await refreshLabs();
    expect(labOn('spaces')).toBe(false);
    expect(heard).toHaveBeenCalledOnce();
    off();
    // Kept for the next start.
    resetLabsForTests(JSON.parse(localStorage.getItem('bridge_labs_v1')!));
    expect(labOn('spaces')).toBe(false);
    forgetLabs();
    expect(localStorage.getItem('bridge_labs_v1')).toBeNull();
    expect(labsView()).toBeNull();
  });

  it('a failed or strange answer keeps what is known', async () => {
    resetLabsForTests(VIEW());
    apiFetch.mockResolvedValueOnce(json({}, 503));
    expect(await refreshLabs()).toEqual(VIEW());
    apiFetch.mockResolvedValueOnce(json({ nope: true }));
    expect((await refreshLabs())?.channel).toBe('stable');
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await refreshLabs()).toEqual(VIEW());
    localStorage.setItem('bridge_labs_v1', '{bad');
    resetLabsForTests(null);
    expect(labOn('spaces')).toBe(true);
  });

  it('saves a choice and says why it was refused', async () => {
    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'beta' })));
    expect(await saveLabsChoice({ channel: 'beta', optIns: [], optOuts: [] })).toMatchObject({ ok: true });
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ channel: 'beta', optIns: [], optOuts: [] });
    apiFetch.mockResolvedValueOnce(json({ error: 'LOCKED' }, 409));
    expect(await saveLabsChoice({ channel: 'experimental', optIns: ['e2ee-messages'], optOuts: [] })).toEqual({ ok: false, code: 'LOCKED' });
    apiFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => { throw new Error('x'); } });
    expect(await saveLabsChoice({ channel: 'beta', optIns: [], optOuts: [] })).toEqual({ ok: false, code: 'FAILED' });
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await saveLabsChoice({ channel: 'beta', optIns: [], optOuts: [] })).toEqual({ ok: false, code: 'OFFLINE' });
  });

  it('asks again after sign-in, reconnection and an operator switch, and forgets at sign-out', async () => {
    apiFetch.mockResolvedValue(json(VIEW()));
    const handlers = new Map<string, () => void>();
    BridgeRegistry.register('socket', { on: (event: string, fn: () => void) => handlers.set(event, fn) });
    initLabs();
    initLabs();
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    document.dispatchEvent(new CustomEvent('bridge:socket-reconnected'));
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    handlers.get('labs:changed')!();
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(5));
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    expect(labsView()).toBeNull();
  });

  it('labOnLive follows a change', async () => {
    expect(labOnLive('spaces')).toBe(true);
    apiFetch.mockResolvedValueOnce(json(VIEW({ features: [feature('spaces', 'stable', false, 'killed')] })));
    await refreshLabs();
    expect(labOnLive('spaces')).toBe(false);
  });
});

describe('Settings > Labs', () => {
  it('shows each feature with why it is on or off, and a security-sensitive one can never be turned on', async () => {
    apiFetch.mockResolvedValueOnce(json(VIEW()));
    const view = render(LabsTab);
    await view.findByText('Spaces');
    expect(view.getByText('Off because Workflows is off')).toBeTruthy();
    expect(view.getByText('Not available on this installation')).toBeTruthy();
    const e2ee = document.querySelector('[data-feature="e2ee-messages"]')!;
    expect(e2ee.querySelector('button')).toBeNull();
    expect(document.querySelector('[data-feature="spaces"] button')).toBeNull();
  });

  it('asks before the experimental channel, sends the acknowledgement, and does nothing when declined', async () => {
    apiFetch.mockResolvedValueOnce(json(VIEW()));
    render(LabsTab);
    await vi.waitFor(() => expect(document.querySelector('[data-channel="experimental"]')).toBeTruthy());
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(document.querySelector('[data-channel="experimental"]')!);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger', warning: expect.stringMatching(/No security-related feature/) }));
    expect(apiFetch).toHaveBeenCalledTimes(1);

    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'experimental', features: [feature('try-thing', 'experimental', false, 'not_chosen')] })));
    await fireEvent.click(document.querySelector('[data-channel="experimental"]')!);
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ channel: 'experimental', optIns: [], optOuts: [], acknowledged: true });
    await vi.waitFor(() => expect(document.querySelector('[data-feature="try-thing"] button')?.textContent?.trim()).toBe('Turn on'));

    // Turning on an experiment asks too; turning it off does not.
    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'experimental', optIns: ['try-thing'], features: [feature('try-thing', 'experimental', true, 'on')] })));
    await fireEvent.click(button('Turn on'));
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(3));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(JSON.parse(apiFetch.mock.calls[2][1].body)).toMatchObject({ optIns: ['try-thing'], acknowledged: true });
    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'experimental', features: [feature('try-thing', 'experimental', false, 'not_chosen')] })));
    await vi.waitFor(() => expect(button('Turn off')).toBeTruthy());
    await fireEvent.click(button('Turn off'));
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(4));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(JSON.parse(apiFetch.mock.calls[3][1].body)).toEqual({ channel: 'experimental', optIns: [], optOuts: [] });
  });

  it('on beta, leaves a feature out and takes it back without a warning; says a refusal', async () => {
    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'beta', features: [feature('beta-thing', 'beta', true, 'on')] })));
    render(LabsTab);
    await vi.waitFor(() => expect(button('Leave out')).toBeTruthy());
    apiFetch.mockResolvedValueOnce(json(VIEW({ channel: 'beta', optOuts: ['beta-thing'], features: [feature('beta-thing', 'beta', false, 'left_out')] })));
    await fireEvent.click(button('Leave out'));
    await vi.waitFor(() => expect(button('Take back')).toBeTruthy());
    expect(confirm).not.toHaveBeenCalled();
    apiFetch.mockResolvedValueOnce(json({ error: 'FAILED' }, 500));
    await fireEvent.click(button('Take back'));
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/could not be saved/));
    apiFetch.mockResolvedValueOnce(json({ error: 'LOCKED' }, 409));
    await fireEvent.click(document.querySelector('[data-channel="stable"]')!);
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/Security-related/));
  });

  it('says when Labs cannot be read', async () => {
    apiFetch.mockResolvedValueOnce(json({}, 503));
    render(LabsTab);
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/cannot be read/));
  });
});

describe('operator page', () => {
  const ADMIN = {
    features: [
      { id: 'spaces', channel: 'stable', killable: true, securitySensitive: false, operatorSwitch: null, operatorOn: null, killed: false, signatureHolds: true, note: '', updatedAt: null },
      { id: 'automation', channel: 'stable', killable: true, securitySensitive: false, operatorSwitch: null, operatorOn: null, killed: true, signatureHolds: true, note: 'incident', updatedAt: 5 },
      { id: 'live-captions', channel: 'stable', killable: true, securitySensitive: false, operatorSwitch: null, operatorOn: null, killed: true, signatureHolds: false, note: '', updatedAt: 6 },
      { id: 'e2ee-messages', channel: 'experimental', killable: true, securitySensitive: true, operatorSwitch: 'BRIDGE_E2EE_ENABLED', operatorOn: false, killed: false, signatureHolds: true, note: '', updatedAt: null },
    ],
    history: [{ id: 'h1', featureId: 'automation', killed: true, note: 'incident', changedAt: 5, byStaff: true }],
  };
  const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
  const notify = vi.fn();
  const guard = async (run: () => Promise<void>) => { try { await run(); } catch { notify('failed', 'error'); } };
  beforeEach(() => { request.mockReset(); notify.mockReset(); request.mockImplementation(async (path) => (path === '/labs' ? json(ADMIN) : json({ id: 'x', killed: true }))); });

  it('shows each switch, its signature and the history', async () => {
    render(AdminLabs, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-feature="spaces"]')).toBeTruthy());
    expect(document.querySelector('[data-feature="automation"]')!.textContent).toMatch(/Off for everybody/);
    expect(document.querySelector('[data-feature="live-captions"]')!.textContent).toMatch(/Signature does not hold/);
    expect(document.querySelector('[data-feature="e2ee-messages"]')!.textContent).toMatch(/Installation setting off \(BRIDGE_E2EE_ENABLED\)/);
    expect(document.querySelector('.history li')?.textContent?.replace(/\s+/g, ' ')).toMatch(/automation · Off for everybody/);
    expect(document.querySelector('.history li')?.textContent).toContain('incident');
  });

  it('switches off with a reason, on again, and rolls back, each after asking', async () => {
    render(AdminLabs, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-feature="spaces"] button')).toBeTruthy());
    await fireEvent.click(document.querySelector('[data-feature="spaces"] button')!);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/labs/spaces', expect.objectContaining({ method: 'PUT' })));
    expect(JSON.parse(String(request.mock.calls.find(([p]) => p === '/labs/spaces')![1]!.body))).toEqual({ killed: true, note: 'incident' });
    await vi.waitFor(() => expect((document.querySelector('[data-feature="spaces"] button') as HTMLButtonElement).disabled).toBe(false));
    prompt.mockResolvedValueOnce(null);
    const before = request.mock.calls.length;
    await fireEvent.click(document.querySelector('[data-feature="spaces"] button')!);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(request.mock.calls.length).toBe(before);

    const auto = () => [...document.querySelectorAll('[data-feature="automation"] button')] as HTMLButtonElement[];
    const ready = () => vi.waitFor(() => expect(auto()[0]?.disabled).toBe(false));
    await ready();
    await fireEvent.click(auto()[0]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/labs/automation', expect.objectContaining({ body: JSON.stringify({ killed: false, note: '' }) })));
    await ready();
    await fireEvent.click(auto()[1]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/labs/automation/rollback', { method: 'POST' }));
    request.mockImplementation(async (path) => (path === '/labs' ? json(ADMIN) : json({ error: 'NOTHING_TO_ROLL_BACK' }, 404)));
    await ready();
    await fireEvent.click(auto()[1]);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('There is no change to roll back.', 'error'));
    await ready();
    confirm.mockResolvedValueOnce(false);
    const n = request.mock.calls.length;
    await fireEvent.click(auto()[1]);
    expect(request.mock.calls.length).toBe(n);
  });

  it('a declined restore sends nothing; a refused change or rollback is said; an empty history says so', async () => {
    const quiet = { features: ADMIN.features, history: [] as unknown[] };
    request.mockImplementation(async (path, init) => (path === '/labs' ? json(quiet) : json({ error: 'x' }, init?.method === 'POST' ? 500 : 503)));
    render(AdminLabs, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/No changes yet/));
    const auto = () => [...document.querySelectorAll('[data-feature="automation"] button')] as HTMLButtonElement[];
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(auto()[0]);
    expect(request).toHaveBeenCalledTimes(1);
    await fireEvent.click(auto()[0]);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('failed', 'error'));
    await vi.waitFor(() => expect(auto()[1].disabled).toBe(false));
    await fireEvent.click(auto()[1]);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    cleanup();
    request.mockImplementation(async (path) => (path === '/labs' ? json({ features: [], history: [{ id: 'h', featureId: 'spaces', killed: false, note: '', changedAt: 9, byStaff: false }] }) : json({})));
    render(AdminLabs, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('.history li')?.textContent).toMatch(/spaces · On$/));
  });

  it('shows no buttons without labs.manage, and says a failure', async () => {
    render(AdminLabs, { props: { request, canManage: false, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-feature="spaces"]')).toBeTruthy());
    expect(document.querySelectorAll('[data-feature] button')).toHaveLength(0);
    cleanup();
    request.mockResolvedValueOnce(json({}, 500));
    render(AdminLabs, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('failed', 'error'));
  });
});
