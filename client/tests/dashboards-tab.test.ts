// Dashboards of a community (D10-20-07): a manager puts one together from tiles, and each tile shows what it names, read
// when the dashboard is opened from where it lives. Nothing is read for a tile that is not there.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

type Reply = [number, unknown] | ((body: Record<string, unknown> | undefined) => [number, unknown]);
let replies: Record<string, Reply>;
let sent: Array<{ what: string; body: unknown }>;
const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => 'https://bridge.test' }));
vi.mock('../js/core/server-settings/stores/serverSettingsStore.ts', () => ({ isStillCurrentServer: () => true }));
vi.mock('../js/core/api-fetch.ts', () => ({
  apiFetch: async (url: string, init?: RequestInit) => {
    const what = `${init?.method ?? 'GET'} ${url.replace('https://bridge.test/api', '').replace(/tz=[^&]+/, 'tz=Z')}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ what, body });
    const reply = replies[what] ?? [500, {}];
    const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
    return { ok: status < 300, status, json: async () => answer } as Response;
  },
}));

import DashboardsTab from '../js/core/server-settings/tabs/DashboardsTab.svelte';

const BOARD = {
  id: 'd1', name: 'Weekly', version: 1, updatedAt: 1,
  tiles: [
    { id: 'm', kind: 'members' }, { id: 'a', kind: 'active' }, { id: 'c', kind: 'channels', top: 1 }, { id: 'g', kind: 'growth', days: 7 },
    { id: 'h', kind: 'activity' }, { id: 'r', kind: 'retention' }, { id: 't', kind: 'tasks', channelId: 'c1' }, { id: 'n', kind: 'note', text: 'Read the rules first' },
  ],
};
const SUMMARY = { memberCount: 1234, activeUsers7d: 44, activeUsers30d: 210, totalMessages: 9, channelBreakdown: [{ channelId: 'c1', channelName: 'general', msgCount: 70 }, { channelId: 'c2', channelName: 'off', msgCount: 3 }] };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);

describe('DashboardsTab', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; confirm.mockClear(); confirm.mockResolvedValue(true);
    replies = {
      'GET /servers/s1/dashboards': [200, { dashboards: [BOARD] }],
      'GET /servers/s1/stats': [200, SUMMARY],
      'GET /servers/s1/stats/growth?days=7&tz=Z': [200, { joinSeries: [{ day: 'x', newMembers: 2 }, { day: 'y', newMembers: 3 }] }],
      'GET /servers/s1/stats/activity?tz=Z': [200, { peakHour: { hour: 9 }, peakDay: { dow: 1 } }],
      'GET /servers/s1/stats/retention': [200, { dau: 5, wau: 20, mau: 60, dauMauRatio: 25 }],
      'GET /channels/c1/tasks': [200, { tasks: [{ status: 'todo' }, { status: 'doing' }, { done: true }, { status: 'todo' }] }],
    };
    BridgeRegistry.register('getCurrentServerChannels', () => [{ _id: 'c1', name: 'general', type: 'text' }, { _id: 'v', name: 'voice', type: 'voice' }]);
  });
  afterEach(() => { cleanup(); BridgeRegistry.unregister('getCurrentServerChannels'); });

  it('shows each tile with what it names, read when the dashboard is opened', async () => {
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly');
    const tile = (name: string) => screen.getByRole('region', { name });
    await waitFor(() => expect(tile('Members').textContent).toContain('1,234'));
    expect(tile('Active this week').textContent).toContain('210 in 30 days');
    expect(tile('Busiest channels').textContent).toContain('#general');
    expect(tile('Busiest channels').textContent).not.toContain('#off');
    expect(tile('Growth').textContent).toContain('+5');
    expect(tile('Activity hours').textContent).toContain('09:00');
    expect(tile('Retention').textContent).toContain('25%');
    expect(tile('Tasks').textContent).toContain('To do: 2 · In progress: 1 · Done: 1');
    expect(tile('Note').textContent).toContain('Read the rules first');
    // One read for each place, also for tiles that need the same.
    expect(asked('GET /servers/s1/stats')).toHaveLength(1);
    expect(asked('GET /channels/c1/tasks')).toHaveLength(1);
  });

  it('a tile whose figures cannot be read says so, and nothing is read for tiles that are not there', async () => {
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: [{ ...BOARD, tiles: [{ id: 't', kind: 'tasks', channelId: 'c1' }, { id: 'n', kind: 'note', text: 'hi' }] }] }];
    replies['GET /channels/c1/tasks'] = [403, {}];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly');
    await waitFor(() => expect(screen.getByRole('region', { name: 'Tasks' }).textContent).toContain('Could not be read'));
    expect(sent.some((s) => s.what.includes('/stats'))).toBe(false);
  });

  it('makes a dashboard from tiles in the order chosen, with a channel of the community', async () => {
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: [] }];
    replies['POST /servers/s1/dashboards'] = (body) => [201, { id: 'd9', version: 1, updatedAt: 1, ...body }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    expect(await screen.findByText('No dashboards yet.')).toBeTruthy();
    await press('New dashboard');
    await press('Save');
    expect(screen.getByRole('alert').textContent).toBe('Give the dashboard a name.');
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Mods' } });
    for (const kind of ['members', 'tasks', 'note']) {
      await fireEvent.change(screen.getByLabelText('Tile to add'), { target: { value: kind } });
      await press('Add');
    }
    // The voice channel is not offered for tasks.
    expect(screen.getAllByRole('option').map((o) => o.textContent)).not.toContain('#voice');
    await fireEvent.input(screen.getByLabelText('Note'), { target: { value: 'Hello' } });
    await press('Move Note up');
    await press('Remove Members');
    replies['GET /servers/s1/dashboards'] = () => [200, { dashboards: [{ id: 'd9', name: 'Mods', version: 1, updatedAt: 1, tiles: (sent.find((s) => s.what === 'POST /servers/s1/dashboards')!.body as { tiles: unknown[] }).tiles }] }];
    await press('Save');
    await waitFor(() => expect(asked('POST /servers/s1/dashboards')).toHaveLength(1));
    const made = asked('POST /servers/s1/dashboards')[0]!.body as { name: string; tiles: Array<{ kind: string; channelId?: string; text?: string }> };
    expect(made.name).toBe('Mods');
    expect(made.tiles.map((x) => x.kind)).toEqual(['note', 'tasks']);
    expect(made.tiles[0]!.text).toBe('Hello');
    expect(made.tiles[1]!.channelId).toBe('c1');
    expect(await screen.findByRole('heading', { name: 'Mods' })).toBeTruthy();
  });

  it('a change somebody else made meanwhile is said; a name taken and a full community too', async () => {
    replies['PUT /servers/s1/dashboards/d1'] = [409, { code: 'CHANGED', current: { ...BOARD, version: 2 } }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly'); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Weekly 2' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('changed meanwhile');
    replies['PUT /servers/s1/dashboards/d1'] = (body) => (body?.version === 2 ? [409, { code: 'NAME_TAKEN' }] : [500, {}]);
    await press('Save');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('There is a dashboard with this name.'));
    await press('Cancel');
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: Array.from({ length: 10 }, (_, i) => ({ ...BOARD, id: `d${i}`, name: `D${i}` })) }];
    cleanup();
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await screen.findByText('D0');
    expect((screen.getByRole('button', { name: 'New dashboard' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('every figure that cannot be read says so, and a quiet month is said in words', async () => {
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: [{ ...BOARD, tiles: [...BOARD.tiles.slice(0, 6), { id: 'x', kind: 'messages' }] }] }];
    replies['GET /servers/s1/stats'] = [500, {}];
    replies['GET /servers/s1/stats/growth?days=7&tz=Z'] = [500, {}];
    replies['GET /servers/s1/stats/retention'] = [500, {}];
    replies['GET /servers/s1/stats/activity?tz=Z'] = [200, { peakHour: null }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly');
    const tile = (name: string) => screen.getByRole('region', { name });
    await waitFor(() => expect(tile('Activity hours').textContent).toContain('Nobody wrote in the last 30 days.'));
    for (const name of ['Members', 'Active this week', 'Messages', 'Busiest channels', 'Growth', 'Retention']) {
      expect(tile(name).textContent).toContain('Could not be read.');
    }
  });

  it('a tasks tile needs a channel, a full community and a tile the server refuses are said, and tiles move both ways', async () => {
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: [] }];
    BridgeRegistry.register('getCurrentServerChannels', () => [{ _id: 'v', name: 'voice', type: 'voice' }]);
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('New dashboard');
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Board' } });
    for (const kind of ['growth', 'channels', 'tasks']) {
      await fireEvent.change(screen.getByLabelText('Tile to add'), { target: { value: kind } });
      await press('Add');
    }
    await press('Save');
    expect(screen.getByRole('alert').textContent).toBe('Choose a channel for the tasks tile.');
    expect(asked('POST /servers/s1/dashboards')).toHaveLength(0);
    await press('Remove Tasks');
    await press('Move Growth down');
    expect(screen.getAllByRole('button', { name: /^Move .* up$/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Move Busiest channels up', 'Move Growth up']);
    expect((screen.getByRole('button', { name: 'Move Busiest channels up' }) as HTMLButtonElement).disabled).toBe(true);
    replies['POST /servers/s1/dashboards'] = [409, { code: 'FULL' }];
    await press('Save');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('A community can have up to 10 dashboards.'));
    replies['POST /servers/s1/dashboards'] = [400, { code: 'INVALID' }];
    await press('Save');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This dashboard cannot be saved: a tile or channel is not valid.'));
    const tiles = (asked('POST /servers/s1/dashboards').at(-1)!.body as { tiles: Array<{ kind: string; days?: number; top?: number }> }).tiles;
    expect(tiles).toEqual([expect.objectContaining({ kind: 'channels', top: 5 }), expect.objectContaining({ kind: 'growth', days: 30 })]);
  });

  it('deletes only after a yes, and says when one may not', async () => {
    replies['DELETE /servers/s1/dashboards/d1'] = [200, { ok: true }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly');
    confirm.mockResolvedValueOnce(false);
    await press('Delete');
    expect(asked('DELETE /servers/s1/dashboards/d1')).toHaveLength(0);
    replies['GET /servers/s1/dashboards'] = [200, { dashboards: [] }];
    await press('Delete');
    expect(await screen.findByText('Dashboard deleted.')).toBeTruthy();
    expect(await screen.findByText('No dashboards yet.')).toBeTruthy();
    cleanup();
    replies['GET /servers/s1/dashboards'] = [403, {}];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    expect((await screen.findByRole('alert')).textContent).toBe('Dashboards need the permission to manage the server.');
  });

  it('undoes and redoes what was changed in a dashboard being put together, and saves what is shown (D10-20-09)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      replies['PUT /servers/s1/dashboards/d1'] = (body) => [200, { ...BOARD, ...body, version: 2 }];
      render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
      await press('Weekly');
      await press('Edit');
      const undo = () => screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
      const redo = () => screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
      expect(undo().disabled && redo().disabled).toBe(true);
      const name = screen.getByLabelText('Name') as HTMLInputElement;
      for (const word of ['W', 'We', 'Week']) { await fireEvent.input(name, { target: { value: word } }); vi.advanceTimersByTime(100); }
      vi.advanceTimersByTime(2_000);
      await press('Remove Members');
      await waitFor(() => expect(undo().disabled).toBe(false));
      await fireEvent.click(undo());
      await screen.findByRole('button', { name: 'Remove Members' });
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Week');
      await fireEvent.click(undo());
      await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Weekly'));
      expect(undo().disabled).toBe(true);
      await fireEvent.click(redo());
      await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Week'));
      await fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Members' })).toBeNull());
      await fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
      await screen.findByRole('button', { name: 'Remove Members' });
      await press('Save');
      await waitFor(() => expect(asked('PUT /servers/s1/dashboards/d1')).toHaveLength(1));
      const kept = asked('PUT /servers/s1/dashboards/d1')[0]!.body as { name: string; tiles: unknown[]; version: number };
      expect(kept.name).toBe('Week');
      expect(kept.tiles).toHaveLength(BOARD.tiles.length);
      expect(kept.version).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the earlier versions of a dashboard and brings one back as a step that can be undone, kept when saved (D10-20-10)', async () => {
    const OLD = { version: 1, name: 'Monday', tiles: [{ id: 'n', kind: 'note', text: 'Old note' }], savedAt: Date.UTC(2026, 11, 30, 9) };
    replies['GET /servers/s1/dashboards/d1/versions'] = [200, { versions: [{ version: 1, name: 'Monday', tiles: 1, savedAt: OLD.savedAt }] }];
    replies['GET /servers/s1/dashboards/d1/versions/1'] = [200, OLD];
    replies['PUT /servers/s1/dashboards/d1'] = (body) => [200, { ...BOARD, ...body, version: 2 }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('Weekly');
    await press('Edit');
    await press('Earlier versions');
    const list = await screen.findByTestId('dashboard-versions');
    expect(list.textContent).toContain('Version 1');
    expect(list.textContent).toContain('Monday, 1 tiles');
    await press('Edit this version');
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Monday'));
    expect(screen.queryByTestId('dashboard-versions')).toBeNull();
    expect((screen.getByRole('status')).textContent).toContain('as it was in that version');
    expect(screen.queryByRole('button', { name: 'Remove Members' })).toBeNull();
    // Only asked; nothing is kept until it is saved, and then from the version the editor was opened at.
    expect(sent.filter((s) => s.what.startsWith('PUT'))).toEqual([]);
    const undo = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
    await waitFor(() => expect(undo.disabled).toBe(false));
    await fireEvent.click(undo);
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Weekly'));
    await fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Monday'));
    await press('Save');
    await waitFor(() => expect(asked('PUT /servers/s1/dashboards/d1')).toHaveLength(1));
    expect(asked('PUT /servers/s1/dashboards/d1')[0]!.body).toEqual({ name: 'Monday', tiles: OLD.tiles, version: 1 });
  });

  it('says so when there are no earlier versions yet, and offers none for a dashboard not yet saved', async () => {
    replies['GET /servers/s1/dashboards/d1/versions'] = [200, { versions: [] }];
    render(DashboardsTab, { props: { store: { serverId: 's1' } as never } });
    await press('New dashboard');
    expect(screen.queryByRole('button', { name: 'Earlier versions' })).toBeNull();
    await press('Cancel');
    await press('Weekly');
    await press('Edit');
    await press('Earlier versions');
    expect((await screen.findByTestId('dashboard-versions')).textContent).toContain('No earlier versions yet.');
    await press('Earlier versions');
    await waitFor(() => expect(screen.queryByTestId('dashboard-versions')).toBeNull());
  });
});
