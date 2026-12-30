// client/tests/status-incidents.test.ts — staff announcements and incidents in the web app (D10-39-06…09): the notice
// drawn from each realtime event, the notices at the top of the app, the setting to hear of incidents, and the staff page.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async (_o: { message: string }) => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm, promptProductText: vi.fn() }));

import { BridgeRegistry, type AnyFn } from '../js/core/bridge-registry.ts';
import {
  addNotice, noticeFromAnnouncement, noticeFromIncident, readIncidentSubscription, setIncidentSubscription, type Notice,
} from '../js/core/status/status-client.ts';
import { _notices, startSystemNotices, stopSystemNotices } from '../js/core/status/system-notices.ts';
import { partName, severityName, stageName } from '../js/core/status/status-names.ts';
import IncidentSubscription from '../js/core/status/IncidentSubscription.svelte';
import AdminIncidents from '../js/admin/AdminIncidents.svelte';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('socket'); });

describe('notices from realtime events', () => {
  it('an announcement keeps its words, type and sender, and nothing broken passes', () => {
    expect(noticeFromAnnouncement({ message: ' Down at 02:00\u0007 ', type: 'maintenance', from: 'Ops', ts: 50 }))
      .toEqual({ id: 'announcement:50', tone: 'maintenance', text: 'Down at 02:00', from: 'Ops', stage: null, at: 50 });
    expect(noticeFromAnnouncement({ message: 'x', type: 'shout' })?.tone).toBe('info');
    expect(noticeFromAnnouncement({ message: 'x', type: 'warning' })?.tone).toBe('warning');
    expect(noticeFromAnnouncement({ message: 'x'.repeat(900) })?.text.length).toBe(500);
    for (const bad of [null, 'text', { message: '   ' }, { message: 4 }]) expect(noticeFromAnnouncement(bad)).toBeNull();
  });

  it('an incident becomes one notice per incident, toned by its stage', () => {
    expect(noticeFromIncident({ id: 'inc-1', title: 'Calls drop', stage: 'investigating', at: 9 }))
      .toEqual({ id: 'incident:inc-1', tone: 'incident', text: 'Calls drop', from: '', stage: 'investigating', at: 9 });
    expect(noticeFromIncident({ id: 'inc-1', title: 'Calls drop', stage: 'resolved' })?.tone).toBe('resolved');
    expect(noticeFromIncident({ id: 'inc-1', title: 'Upgrade', stage: 'monitoring', maintenance: true })?.tone).toBe('maintenance');
    for (const bad of [null, { id: 'a b', title: 'x', stage: 'resolved' }, { id: 'a', title: '', stage: 'resolved' }, { id: 'a', title: 'x', stage: 'gone' }]) {
      expect(noticeFromIncident(bad)).toBeNull();
    }
  });

  it('keeps the newest three, one for each incident', () => {
    const n = (id: string): Notice => ({ id, tone: 'info', text: id, from: '', stage: null, at: 1 });
    let list: Notice[] = [];
    for (const id of ['a', 'b', 'c', 'b', 'd']) list = addNotice(list, n(id));
    expect(list.map((x) => x.id)).toEqual(['d', 'b', 'c']);
  });

  it('names stages, severities and parts, falling back for an unknown one', () => {
    expect(stageName('monitoring')).toBe('Watching the fix');
    expect(stageName('weird')).toBe('Investigating');
    expect(severityName('critical')).toBe('Critical');
    expect(severityName('x')).toBe('Minor');
    expect(partName('sign-in')).toBe('Signing in');
    expect(partName('x')).toBe('Messaging');
  });
});

describe('the notices at the top of the app', () => {
  type Handler = (p: unknown) => void;
  let handlers: Map<string, Handler[]>;
  const emit = (event: string, payload: unknown) => { for (const f of handlers.get(event) ?? []) f(payload); };
  beforeEach(() => {
    handlers = new Map();
    BridgeRegistry.register('socket', {
      on: (e: string, f: Handler) => { handlers.set(e, [...(handlers.get(e) ?? []), f]); },
      off: (e: string, f: Handler) => { handlers.set(e, (handlers.get(e) ?? []).filter((x) => x !== f)); },
    } as unknown as AnyFn);
  });
  afterEach(() => stopSystemNotices());

  it('shows announcements and incidents, replaces news of the same incident, and lets the person dismiss them', async () => {
    startSystemNotices();
    startSystemNotices();
    emit('system_announcement', { message: 'Upgrade tonight', type: 'maintenance', from: 'Ops', ts: 1 });
    emit('status:incident', { id: 'i1', title: 'Calls drop', stage: 'investigating', at: 2 });
    await tick();
    const shown = () => [...document.querySelectorAll('[data-testid="system-notice"]')].map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(shown()).toEqual(['Incident · Investigating: Calls drop ×', 'Maintenance Upgrade tonight · Ops ×']);
    expect(document.querySelector('[data-testid="system-notice"]')!.getAttribute('role')).toBe('alert');
    emit('status:incident', { id: 'i1', title: 'Calls drop', stage: 'resolved', at: 3 });
    emit('status:incident', { bad: true });
    await tick();
    expect(shown()[0]).toBe('Incident · Resolved: Calls drop ×');
    expect(_notices()).toHaveLength(2);
    await fireEvent.click(document.querySelector('[data-testid="system-notice"] button')!);
    expect(_notices().map((n) => n.id)).toEqual(['announcement:1']);
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await tick();
    expect(document.querySelector('[data-testid="system-notices"]')).toBeNull();
  });

  it('marks planned work and warnings apart, and follows a new socket', async () => {
    startSystemNotices();
    emit('status:incident', { id: 'm1', title: 'Database upgrade', stage: 'monitoring', maintenance: true });
    emit('system_announcement', { message: 'Careful', type: 'warning' });
    emit('system_announcement', { message: 'Hello' });
    await tick();
    const text = document.querySelector('[data-testid="system-notices"]')!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Maintenance · Watching the fix: Database upgrade');
    expect(text).toContain('Warning Careful');
    expect(text).toContain('Announcement Hello');
    const fresh = { on: vi.fn(), off: vi.fn() };
    BridgeRegistry.register('socket', fresh as unknown as AnyFn);
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    expect(fresh.on).toHaveBeenCalledWith('status:incident', expect.any(Function));
  });
});

describe('hearing of incidents', () => {
  it('reads and changes the setting through the server, and says when it cannot', { timeout: 30_000 }, async () => {
    const calls: string[] = [];
    let on = false;
    const api = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (init?.method === 'PUT') on = true;
      if (init?.method === 'DELETE') on = false;
      return json({ subscribed: on });
    });
    expect(await readIncidentSubscription(api)).toBe(false);
    expect(await setIncidentSubscription(api, true)).toBe(true);
    expect(await setIncidentSubscription(api, false)).toBe(false);
    expect(calls).toEqual(['GET /api/status/subscription', 'PUT /api/status/subscription', 'DELETE /api/status/subscription']);
    await expect(readIncidentSubscription(async () => json({}, 500))).rejects.toThrow('HTTP 500');

    // api-fetch.ts registers the real apiFetch when it is first loaded, and something the panel imports loads it later,
    // on a slow run after this test has put its own in: then the panel asked the real one and never got an answer.
    // Loading it first makes the order fixed. The waits stay generous for a run of every file side by side.
    await import('../js/core/api-fetch.ts');
    const WAIT = { timeout: 10_000 };
    BridgeRegistry.register('apiFetch', api as unknown as AnyFn);
    const { getByTestId } = render(IncidentSubscription);
    const toggle = getByTestId('incident-sub-toggle');
    await vi.waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false), WAIT);
    await fireEvent.click(toggle);
    await vi.waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'), WAIT);
    api.mockImplementationOnce(async () => json({}, 500));
    await fireEvent.click(toggle);
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/could not be read or saved/), WAIT);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('stays off and says so when the setting cannot be read, and does nothing without the server', async () => {
    BridgeRegistry.register('apiFetch', (async () => json({}, 503)) as unknown as AnyFn);
    const first = render(IncidentSubscription);
    await vi.waitFor(() => expect(first.getByTestId('incident-sub-problem').getAttribute('role')).toBeNull());
    expect((first.getByTestId('incident-sub-toggle') as HTMLButtonElement).disabled).toBe(true);
    first.unmount();
    BridgeRegistry.unregister('apiFetch');
    const second = render(IncidentSubscription);
    await fireEvent.click(second.getByTestId('incident-sub-toggle'));
    expect(second.getByTestId('incident-sub-toggle').getAttribute('aria-checked')).toBe('false');
  });
});

describe('the incidents page of staff', () => {
  const base = { severity: 'major', parts: ['messaging'], maintenance: false, postmortem: null, startedAt: 1000, resolvedAt: null, updatedAt: 1000 };
  let incidents: Array<Record<string, unknown>>;
  let request: ReturnType<typeof vi.fn>;
  const notify = vi.fn();
  const guard = async (run: () => Promise<void>) => { try { await run(); } catch { notify('failed', 'error'); } };

  beforeEach(() => {
    confirm.mockReset(); confirm.mockResolvedValue(true); notify.mockReset();
    incidents = [
      { ...base, id: 'open', title: 'Late messages', stage: 'identified', updates: [{ at: 1000, stage: 'investigating', text: 'Looking' }, { at: 2000, stage: 'identified', text: 'A disk' }] },
      { ...base, id: 'done', title: 'Calls dropped', stage: 'resolved', resolvedAt: 5000, updates: [{ at: 4000, stage: 'resolved', text: 'Back' }], postmortem: 'It was the disk.' },
    ];
    request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/incidents' && !init) return json({ incidents });
      if (path === '/incidents' && init?.method === 'POST') { incidents.unshift({ ...base, id: 'new', ...JSON.parse(String(init.body)), stage: 'investigating', updates: [] }); return json({}, 201); }
      if (path.endsWith('/updates')) return json({});
      if (path.endsWith('/postmortem')) return json({});
      return json({}, 404);
    });
  });

  it('shows the incidents with their updates newest first, and only reading for staff who may not manage', async () => {
    render(AdminIncidents, { props: { request, canManage: false, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-incident="open"]')).toBeTruthy());
    const open = document.querySelector('[data-incident="open"]')!;
    expect(open.textContent!.replace(/\s+/g, ' ')).toMatch(/Major · Cause found · Messaging/);
    expect([...open.querySelectorAll('.updates li')].map((li) => li.textContent)).toEqual([expect.stringContaining('A disk'), expect.stringContaining('Looking')]);
    expect(document.querySelector('[data-testid="ainc-open"]')).toBeNull();
    expect(document.querySelector('[data-testid="ainc-update"]')).toBeNull();
    expect(document.querySelector('[data-incident="done"]')!.textContent).toContain('It was the disk.');
  });

  it('opens an incident after asking, refuses one without its parts, and publishes updates and postmortems', async () => {
    render(AdminIncidents, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="ainc-open"]')).toBeTruthy());
    await fireEvent.input(document.querySelector('[data-testid="ainc-title"]')!, { target: { value: 'Uploads fail' } });
    await fireEvent.input(document.querySelector('[data-testid="ainc-text"]')!, { target: { value: 'Looking into it' } });
    await fireEvent.submit(document.querySelector('form')!);
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/needed/), 'error');
    await fireEvent.click(document.querySelector('[data-testid="ainc-part-media"]')!);
    await fireEvent.click(document.querySelector('[data-testid="ainc-part-voice"]')!);
    await fireEvent.click(document.querySelector('[data-testid="ainc-part-voice"]')!);
    await fireEvent.change(document.querySelector('[data-testid="ainc-severity"]')!, { target: { value: 'critical' } });
    confirm.mockResolvedValueOnce(false);
    await fireEvent.submit(document.querySelector('form')!);
    expect(request).not.toHaveBeenCalledWith('/incidents', expect.objectContaining({ method: 'POST' }));
    await fireEvent.submit(document.querySelector('form')!);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/incidents', expect.objectContaining({ method: 'POST' })));
    const sent = JSON.parse(String(request.mock.calls.find(([, i]) => i?.method === 'POST')![1].body));
    expect(sent).toEqual({ title: 'Uploads fail', severity: 'critical', parts: ['media'], maintenance: false, text: 'Looking into it' });
    await vi.waitFor(() => expect(document.querySelector('[data-incident="new"]')).toBeTruthy());

    const openCard = document.querySelector('[data-incident="open"]')!;
    await fireEvent.click(openCard.querySelector('[data-testid="ainc-update"]')!);
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/needs some words/), 'error');
    expect((openCard.querySelector('[data-testid="ainc-next-stage"]') as HTMLSelectElement).value).toBe('monitoring');
    await fireEvent.input(openCard.querySelector('[data-testid="ainc-update-text"]')!, { target: { value: 'Freed space' } });
    await fireEvent.click(openCard.querySelector('[data-testid="ainc-update"]')!);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/incidents/open/updates', expect.objectContaining({ method: 'POST', body: JSON.stringify({ stage: 'monitoring', text: 'Freed space' }) })));

    await vi.waitFor(() => expect((openCard.querySelector('[data-testid="ainc-update"]') as HTMLButtonElement).disabled).toBe(false));
    await fireEvent.change(openCard.querySelector('[data-testid="ainc-next-stage"]')!, { target: { value: 'resolved' } });
    await fireEvent.input(openCard.querySelector('[data-testid="ainc-update-text"]')!, { target: { value: 'Fixed' } });
    confirm.mockResolvedValueOnce(false);
    const before = request.mock.calls.length;
    await fireEvent.click(openCard.querySelector('[data-testid="ainc-update"]')!);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
    expect(request.mock.calls.length).toBe(before);

    const done = document.querySelector('[data-incident="done"]')!;
    await fireEvent.input(done.querySelector('[data-testid="ainc-postmortem"]')!, { target: { value: '  ' } });
    await fireEvent.click(done.querySelector('[data-testid="ainc-postmortem-save"]')!);
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/cannot be empty/), 'error');
    await fireEvent.input(done.querySelector('[data-testid="ainc-postmortem"]')!, { target: { value: 'The disk filled up.' } });
    await fireEvent.click(done.querySelector('[data-testid="ainc-postmortem-save"]')!);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/incidents/done/postmortem', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ text: 'The disk filled up.' }) })));
    await vi.waitFor(() => expect((done.querySelector('[data-testid="ainc-postmortem-remove"]') as HTMLButtonElement)?.disabled).toBe(false));
    await fireEvent.click(done.querySelector('[data-testid="ainc-postmortem-remove"]')!);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/incidents/done/postmortem', expect.objectContaining({ body: JSON.stringify({ text: null }) })));
  });

  it('suggests the next stage, marks planned work, and reports a refused change', async () => {
    incidents = [
      { ...base, id: 'a', title: 'A', stage: 'investigating', updates: [] },
      { ...base, id: 'b', title: 'B', stage: 'monitoring', maintenance: true, updates: [] },
      { ...base, id: 'c', title: 'C', stage: 'resolved', resolvedAt: 9000, postmortem: null, updates: [] },
    ];
    request.mockImplementation(async (path: string, init?: RequestInit) => (init ? json({}, 500) : json({ incidents })));
    render(AdminIncidents, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-incident="a"]')).toBeTruthy());
    const stage = (id: string) => (document.querySelector(`[data-incident="${id}"] [data-testid="ainc-next-stage"]`) as HTMLSelectElement).value;
    expect([stage('a'), stage('b')]).toEqual(['identified', 'resolved']);
    expect(document.querySelector('[data-incident="b"]')!.textContent).toContain('Maintenance');
    expect(document.querySelector('[data-incident="c"]')!.textContent).toContain('→');
    expect(document.querySelector('[data-incident="c"] [data-testid="ainc-postmortem-remove"]')).toBeNull();
    await fireEvent.input(document.querySelector('[data-testid="ainc-title"]')!, { target: { value: 'Planned' } });
    await fireEvent.input(document.querySelector('[data-testid="ainc-text"]')!, { target: { value: 'Upgrade' } });
    await fireEvent.click(document.querySelector('[data-testid="ainc-part-messaging"]')!);
    await fireEvent.click(document.querySelector('[data-testid="ainc-maintenance"]')!);
    await fireEvent.submit(document.querySelector('form')!);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('failed', 'error'));
    expect(JSON.parse(String(request.mock.calls.find(([, i]) => i?.method === 'POST')![1].body)).maintenance).toBe(true);
    expect((document.querySelector('[data-testid="ainc-title"]') as HTMLInputElement).value).toBe('Planned');
  });

  it('reloads when an incident changed elsewhere, and says when the page cannot load', async () => {
    request.mockImplementation(async (path: string, init?: RequestInit) => (init ? json({}, 409) : json({ incidents })));
    render(AdminIncidents, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.querySelector('[data-incident="open"]')).toBeTruthy());
    const card = document.querySelector('[data-incident="open"]')!;
    await fireEvent.input(card.querySelector('[data-testid="ainc-update-text"]')!, { target: { value: 'x' } });
    await fireEvent.click(card.querySelector('[data-testid="ainc-update"]')!);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringMatching(/changed/), 'error'));
    cleanup();
    request.mockImplementation(async () => json({}, 500));
    render(AdminIncidents, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('failed', 'error'));
    expect(document.querySelector('[role="status"]')?.textContent).toMatch(/Loading/);
    cleanup();
    request.mockImplementation(async () => json({ incidents: [] }));
    render(AdminIncidents, { props: { request, canManage: true, notify, guard } });
    await vi.waitFor(() => expect(document.body.textContent).toContain('No incidents yet.'));
  });
});
