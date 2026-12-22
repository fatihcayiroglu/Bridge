// client/tests/server-events-activity-picker.test.ts
//
// X-P10-C — the event form chooses a voice channel and the activity scheduled in it (server migration 105).
// Before this change the activity could only be set through the API: the panel never sent channelId or activity.
//
// Rules pinned here:
//   · only voice channels of the open community are offered (activities run in voice rooms);
//   · the activity select stays disabled until a voice channel is chosen, and clearing the channel clears it;
//   · create sends channelId/activity only when chosen;
//   · edit sends channelId only when it changed, activity only when it changed (null clears);
//   · an event attached to a channel the picker cannot offer keeps that channel and cannot gain an activity;
//   · the server's ACTIVITY_NEEDS_VOICE_CHANNEL refusal is shown as a specific message.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ServerEventsPanel from '../js/core/ServerEventsPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

const OWNED_KEYS = ['apiFetch', 'socket', 'currentServer', 'openServerEvents', 'closeServerEvents', 'getCurrentServerChannels', 'navigateToChannel', 'getAvailableServers', 'requestScheduledActivity'];
const ADMINISTRATOR = 1 << 30;
const SRV = 'srv-1';

const CHANNELS = [
  { _id: 'txt-1', name: 'genel', type: 'text' },
  { _id: 'v-1', name: 'Oyun odası', type: 'voice' },
  { _id: 'v-2', name: 'Sinema', type: 'VOICE' },
  { _id: '', name: 'kimliksiz', type: 'voice' },
  { name: 'kimliği yok', type: 'voice' },
  { _id: 'v-other', name: 'başka sunucu', type: 'voice', serverId: 'srv-2' },
  { _id: 'untyped', name: 'türsüz' },
  { _id: 'v-3', type: 'voice', serverId: 'srv-1' },
  null,
  'bozuk',
];

function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const eventRow = (over: Record<string, unknown> = {}) => ({
  id: 'ev-1', title: 'Satranç gecesi', description: '', location: '',
  starts_at: '2026-12-10T18:00:00.000Z', ends_at: null,
  status: 'scheduled', rsvp_count: 0, my_rsvp: null, channel_id: null, ...over,
});

let apiFetch: ReturnType<typeof vi.fn>;
let rows: unknown[];

function install(list: unknown[] = [], write?: (init: RequestInit) => Response | Promise<Response>): void {
  rows = list;
  apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/me/permissions')) return response({ permissions: ADMINISTRATOR });
    if (init?.method === 'POST' || init?.method === 'PATCH') return write ? write(init) : response({ event: {} });
    return response({ events: rows, total: rows.length });
  });
  BridgeRegistry.register('apiFetch', apiFetch as never);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) { await tick(); await Promise.resolve(); }
}

async function openPanel(): Promise<void> {
  BridgeRegistry.call('openServerEvents');
  await waitFor(() => expect(document.querySelector('.events-panel')).not.toBeNull());
  await waitFor(() => expect(document.querySelector('.header-actions .primary')).not.toBeNull());
  await flush();
}

const channelSelect = () => document.querySelector<HTMLSelectElement>('[data-testid="event-channel"]');
const activitySelect = () => document.querySelector<HTMLSelectElement>('[data-testid="event-activity-select"]');
const optionValues = (select: HTMLSelectElement | null) => [...(select?.options ?? [])].map((option) => option.value);
const errorText = () => document.querySelector('.events-error')?.textContent ?? '';

async function choose(select: HTMLSelectElement | null, value: string): Promise<void> {
  await fireEvent.change(select!, { target: { value } });
  await flush();
}

async function fillRequired(): Promise<void> {
  const [titleInput, , , startInput] = [...document.querySelector('.create-box')!.querySelectorAll<HTMLInputElement>('input, textarea')];
  await fireEvent.input(titleInput!, { target: { value: 'Satranç gecesi' } });
  await fireEvent.input(startInput!, { target: { value: '2026-12-10T18:00' } });
  await flush();
}

async function submit(): Promise<void> {
  document.querySelector<HTMLButtonElement>('.create-actions .primary')!.click();
  await flush();
}

function bodyOf(method: 'POST' | 'PATCH'): Record<string, unknown> {
  const call = apiFetch.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === method);
  if (!call) throw new Error(`no ${method} sent`);
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
}

async function openCreate(): Promise<void> {
  document.querySelector<HTMLButtonElement>('.header-actions .primary')!.click();
  await flush();
}

async function openEdit(): Promise<void> {
  document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
  await flush();
}

beforeEach(() => {
  BridgeRegistry.register('currentServer', (() => ({ _id: SRV, name: 'Bridge' })) as never);
  BridgeRegistry.register('getCurrentServerChannels', (() => CHANNELS) as never);
  install();
});

afterEach(() => {
  cleanup();
  for (const key of OWNED_KEYS) BridgeRegistry.unregister(key);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('ServerEventsPanel — voice channel and activity picker (X-P10-C, migration 105)', () => {
  it('offers only valid voice channels of the open community and keeps the activity disabled until one is chosen', async () => {
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();

    expect(optionValues(channelSelect())).toEqual(['', 'v-1', 'v-2', 'v-3']);
    expect([...channelSelect()!.options].map((option) => option.textContent!.trim()).slice(1)).toEqual(['Oyun odası', 'Sinema', 'v-3']); // unnamed channel falls back to its id
    // Only activities the voice-room host can mount are offered (Watch Together awaits the owner's CSP decision).
    expect(optionValues(activitySelect())).toEqual(['', 'chess', 'draw-together']);
    expect(activitySelect()!.disabled).toBe(true);

    await choose(channelSelect(), 'v-1');
    expect(activitySelect()!.disabled).toBe(false);
    await choose(activitySelect(), 'chess');

    await choose(channelSelect(), '');
    expect(activitySelect()!.disabled).toBe(true);
    expect(activitySelect()!.value).toBe('');
  });

  it('creates an event in a voice channel with its activity', async () => {
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();
    await fillRequired();
    await choose(channelSelect(), 'v-2');
    await choose(activitySelect(), 'draw-together');
    await submit();

    const body = bodyOf('POST');
    expect(body.channelId).toBe('v-2');
    expect(body.activity).toBe('draw-together');
    await waitFor(() => expect(document.querySelector('.create-box')).toBeNull());
  });

  it('creates a plain event without channelId or activity, and a channel-only event without activity', async () => {
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();
    await fillRequired();
    await submit();
    let body = bodyOf('POST');
    expect('channelId' in body).toBe(false);
    expect('activity' in body).toBe(false);

    apiFetch.mockClear();
    await openCreate();
    expect(channelSelect()!.value).toBe('');
    expect(activitySelect()!.value).toBe('');
    await fillRequired();
    await choose(channelSelect(), 'v-1');
    await submit();
    body = bodyOf('POST');
    expect(body.channelId).toBe('v-1');
    expect('activity' in body).toBe(false);
  });

  it('prefills an activity event when editing and sends only what changed', async () => {
    install([eventRow({ channel_id: 'v-1', activity: 'chess' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(channelSelect()!.value).toBe('v-1');
    expect(activitySelect()!.value).toBe('chess');

    apiFetch.mockClear();
    await submit();
    let body = bodyOf('PATCH');
    expect('channelId' in body).toBe(false);
    expect('activity' in body).toBe(false);

    await openEdit();
    await choose(activitySelect(), 'draw-together');
    apiFetch.mockClear();
    await submit();
    body = bodyOf('PATCH');
    expect(body.activity).toBe('draw-together');
    expect('channelId' in body).toBe(false);

    await openEdit();
    await choose(channelSelect(), 'v-2');
    apiFetch.mockClear();
    await submit();
    body = bodyOf('PATCH');
    expect(body.channelId).toBe('v-2');
    expect('activity' in body).toBe(false);
  });

  it('an unattached event can be moved into a voice channel and given an activity on edit', async () => {
    install([eventRow()]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(channelSelect()!.value).toBe('');
    expect(optionValues(channelSelect())).toEqual(['', 'v-1', 'v-2', 'v-3']);
    expect(activitySelect()!.disabled).toBe(true);
    apiFetch.mockClear();
    await submit();
    let body = bodyOf('PATCH');
    expect('channelId' in body).toBe(false);
    expect('activity' in body).toBe(false);

    await openEdit();
    await choose(channelSelect(), 'v-3');
    await choose(activitySelect(), 'chess');
    apiFetch.mockClear();
    await submit();
    body = bodyOf('PATCH');
    expect(body).toMatchObject({ channelId: 'v-3', activity: 'chess' });
  });

  it('clears the activity with null; the event keeps its channel', async () => {
    install([eventRow({ channel_id: 'v-1', activity: 'chess' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    await choose(activitySelect(), '');
    apiFetch.mockClear();
    await submit();
    const body = bodyOf('PATCH');
    expect(body.activity).toBeNull();
    expect('channelId' in body).toBe(false);
  });

  it('an event attached to a channel the picker cannot offer keeps that channel and cannot gain an activity', async () => {
    install([eventRow({ channel_id: 'txt-1' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(channelSelect()!.value).toBe('txt-1');
    expect(optionValues(channelSelect())).toEqual(['txt-1', 'v-1', 'v-2', 'v-3']);
    expect(activitySelect()!.disabled).toBe(true);

    apiFetch.mockClear();
    await submit();
    const body = bodyOf('PATCH');
    expect('channelId' in body).toBe(false);
    expect('activity' in body).toBe(false);

    // Moving it to a voice channel unlocks the activity.
    await openEdit();
    await choose(channelSelect(), 'v-1');
    expect(activitySelect()!.disabled).toBe(false);
  });

  it('switching the editor straight to another event re-targets the kept channel option', async () => {
    install([eventRow({ channel_id: 'txt-1' }), eventRow({ id: 'ev-2', title: 'İkinci', channel_id: 'txt-2' })]);
    render(ServerEventsPanel);
    await openPanel();
    const editButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.event-manage .secondary')].filter((b) => b.textContent!.trim() === t('edit'));
    editButtons()[0]!.click(); await flush();
    expect(channelSelect()!.value).toBe('txt-1');
    editButtons()[1]!.click(); await flush();
    expect(optionValues(channelSelect())).toEqual(['txt-2', 'v-1', 'v-2', 'v-3']);
    expect(channelSelect()!.value).toBe('txt-2');
    apiFetch.mockClear();
    await submit();
    expect(apiFetch.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')![0]).toBe(`/api/servers/${SRV}/events/ev-2`);
    expect('channelId' in bodyOf('PATCH')).toBe(false);
  });

  it('a stored activity in a voice channel missing from the list is left alone on edit', async () => {
    install([eventRow({ channel_id: 'v-unlisted', activity: 'chess' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(optionValues(channelSelect())).toEqual(['v-unlisted', 'v-1', 'v-2', 'v-3']);
    expect(activitySelect()!.disabled).toBe(true);
    apiFetch.mockClear();
    await submit();
    const body = bodyOf('PATCH');
    expect('activity' in body).toBe(false);
    expect('channelId' in body).toBe(false);

    // Moving it to a listed channel that cannot keep the activity unselected clears it explicitly.
    await openEdit();
    await choose(channelSelect(), 'v-1');
    expect(activitySelect()!.disabled).toBe(false);
    await choose(activitySelect(), '');
    apiFetch.mockClear();
    await submit();
    expect(bodyOf('PATCH')).toMatchObject({ channelId: 'v-1', activity: null });
  });

  it('an attached event cannot be detached from the form (the API has no detach), so "no channel" is not offered', async () => {
    install([eventRow({ channel_id: 'v-1' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(optionValues(channelSelect())).toEqual(['v-1', 'v-2', 'v-3']);
  });

  it('shows a specific message when the server refuses an activity outside a voice channel', async () => {
    install([], () => response({ code: 'ACTIVITY_NEEDS_VOICE_CHANNEL' }, 400));
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();
    await fillRequired();
    await choose(channelSelect(), 'v-1');
    await choose(activitySelect(), 'chess');
    await submit();
    await waitFor(() => expect(errorText()).toBe(t('event_activity_needs_voice_channel')));
    expect(document.querySelector('.create-box')).not.toBeNull();
  });

  it('other 400 refusals and unreadable bodies keep the generic message', async () => {
    install([], () => ({ ok: false, status: 400, json: async () => { throw new SyntaxError('bad json'); } }) as unknown as Response);
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();
    await fillRequired();
    await submit();
    await waitFor(() => expect(errorText()).toBe(t('ui_etkinlik_olusturulamadi')));

    install([], () => response({ code: 'SOMETHING_ELSE' }, 400));
    await submit();
    await waitFor(() => expect(errorText()).toBe(t('ui_etkinlik_olusturulamadi')));

    install([], () => response(null, 400));
    await submit();
    await waitFor(() => expect(errorText()).toBe(t('ui_etkinlik_olusturulamadi')));
  });

  it('maps the refusal on edit too', async () => {
    install([eventRow({ channel_id: 'v-1', activity: 'chess' })], () => response({ code: 'ACTIVITY_NEEDS_VOICE_CHANNEL' }, 400));
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    await choose(activitySelect(), 'draw-together');
    await submit();
    await waitFor(() => expect(errorText()).toBe(t('event_activity_needs_voice_channel')));
  });

  it('without a channel list (registry missing, throwing or not an array) only "no channel" is offered', async () => {
    for (const provider of [undefined, () => { throw new Error('x'); }, () => ({ nope: true })]) {
      BridgeRegistry.unregister('getCurrentServerChannels');
      if (provider) BridgeRegistry.register('getCurrentServerChannels', provider as never);
      render(ServerEventsPanel);
      await openPanel();
      await openCreate();
      expect(optionValues(channelSelect())).toEqual(['']);
      expect(activitySelect()!.disabled).toBe(true);
      cleanup();
      BridgeRegistry.unregister('openServerEvents');
      BridgeRegistry.unregister('closeServerEvents');
    }
  });

  it('labels both selects for assistive technology and translates every option', async () => {
    render(ServerEventsPanel);
    await openPanel();
    await openCreate();
    expect(channelSelect()!.closest('label')!.textContent).toContain(t('event_channel_label'));
    expect(activitySelect()!.closest('label')!.textContent).toContain(t('event_activity_label'));
    expect(channelSelect()!.options[0]!.textContent!.trim()).toBe(t('event_channel_none'));
    expect(activitySelect()!.options[0]!.textContent!.trim()).toBe(t('event_activity_none'));
    const activityLabels = [...activitySelect()!.options].slice(1).map((option) => option.textContent!.trim());
    expect(activityLabels).toEqual([t('event_activity_option_chess'), t('event_activity_option_draw_together')]);
  });
});

describe('ServerEventsPanel — stored Watch Together events and starting the scheduled activity (X-P10-C)', () => {
  it('a stored Watch Together activity stays selectable as the current value and is not sent unless changed', async () => {
    install([eventRow({ channel_id: 'v-1', activity: 'watch-together' })]);
    render(ServerEventsPanel);
    await openPanel();
    await openEdit();
    expect(optionValues(activitySelect())).toEqual(['', 'watch-together', 'chess', 'draw-together']);
    expect(activitySelect()!.value).toBe('watch-together');
    apiFetch.mockClear();
    await submit();
    expect('activity' in bodyOf('PATCH')).toBe(false);

    await openEdit();
    await choose(activitySelect(), 'chess');
    apiFetch.mockClear();
    await submit();
    expect(bodyOf('PATCH').activity).toBe('chess');
  });

  const openButton = () => document.querySelector<HTMLButtonElement>('[data-testid="event-open-channel"]')!;
  function installLinked(row: Record<string, unknown>, fresh: Record<string, unknown> = row): void {
    install([row]);
    apiFetch.mockImplementation(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: ADMINISTRATOR });
      if (url === `/api/servers/${SRV}/events/ev-1`) return response({ event: fresh });
      return response({ events: [row], total: 1 });
    });
  }

  it('the button joins a mountable activity: navigate first, then hand the host the request, then close', async () => {
    const order: string[] = [];
    const navigate = vi.fn(async () => { order.push('navigate'); return true; });
    const requestStart = vi.fn(() => { order.push('request'); return true; });
    BridgeRegistry.register('navigateToChannel', navigate);
    BridgeRegistry.register('requestScheduledActivity', requestStart);
    installLinked(eventRow({ channel_id: 'v-1', activity: 'chess' }));
    render(ServerEventsPanel);
    await openPanel();
    expect(openButton().textContent!.trim()).toBe(t('event_join_activity'));
    openButton().click();
    await waitFor(() => expect(document.querySelector('.events-panel')).toBeNull());
    expect(navigate).toHaveBeenCalledExactlyOnceWith('v-1', undefined, undefined);
    expect(requestStart).toHaveBeenCalledExactlyOnceWith('v-1', 'chess');
    expect(order).toEqual(['navigate', 'request']);
  });

  it('uses the activity of the freshly read event, not the stale card', async () => {
    const requestStart = vi.fn(() => true);
    BridgeRegistry.register('navigateToChannel', vi.fn(async () => true));
    BridgeRegistry.register('requestScheduledActivity', requestStart);
    installLinked(eventRow({ channel_id: 'v-1', activity: 'chess' }), eventRow({ channel_id: 'v-1', activity: null }));
    render(ServerEventsPanel);
    await openPanel();
    openButton().click();
    await waitFor(() => expect(document.querySelector('.events-panel')).toBeNull());
    expect(requestStart).not.toHaveBeenCalled();
  });

  it('Watch Together and plain linked events only open the channel', async () => {
    for (const activity of ['watch-together', null]) {
      const requestStart = vi.fn(() => true);
      BridgeRegistry.register('navigateToChannel', vi.fn(async () => true));
      BridgeRegistry.register('requestScheduledActivity', requestStart);
      installLinked(eventRow({ channel_id: 'v-1', activity }));
      render(ServerEventsPanel);
      await openPanel();
      expect(openButton().textContent!.trim()).toBe(t('event_open_linked_channel'));
      openButton().click();
      await waitFor(() => expect(document.querySelector('.events-panel')).toBeNull());
      expect(requestStart).not.toHaveBeenCalled();
      cleanup();
      BridgeRegistry.unregister('openServerEvents');
      BridgeRegistry.unregister('closeServerEvents');
    }
  });

  it('a failed navigation hands over nothing and keeps the panel open', async () => {
    const requestStart = vi.fn(() => true);
    BridgeRegistry.register('navigateToChannel', vi.fn(async () => false));
    BridgeRegistry.register('requestScheduledActivity', requestStart);
    installLinked(eventRow({ channel_id: 'v-1', activity: 'chess' }));
    render(ServerEventsPanel);
    await openPanel();
    openButton().click();
    await waitFor(() => expect(errorText()).not.toBe(''));
    expect(requestStart).not.toHaveBeenCalled();
    expect(document.querySelector('.events-panel')).not.toBeNull();
  });

  it('without a host (not registered or throwing) the channel still opens and the panel closes', async () => {
    for (const host of [undefined, () => { throw new Error('host gone'); }]) {
      BridgeRegistry.unregister('requestScheduledActivity');
      if (host) BridgeRegistry.register('requestScheduledActivity', host as never);
      BridgeRegistry.register('navigateToChannel', vi.fn(async () => true));
      installLinked(eventRow({ channel_id: 'v-1', activity: 'draw-together' }));
      render(ServerEventsPanel);
      await openPanel();
      openButton().click();
      await waitFor(() => expect(document.querySelector('.events-panel')).toBeNull());
      cleanup();
      BridgeRegistry.unregister('openServerEvents');
      BridgeRegistry.unregister('closeServerEvents');
    }
  });
});
