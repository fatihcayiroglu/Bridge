// P10-04 / X-P10-G — listening activity control (Settings).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import ListeningActivityControl from '../js/core/settings/ListeningActivityControl.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); vi.restoreAllMocks(); });

describe('ListeningActivityControl', () => {
  it('loads the current activity, saves track/artist/visibility and clears', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (!init?.method) return json({ activity: { presence: { state: 'So What', detail: 'Miles Davis' }, visibility: 'friends' }, sources: ['manual'] });
      return json({ ok: true });
    }) as never);
    const ui = render(ListeningActivityControl);
    await waitFor(() => expect((ui.getByTestId('listening-activity-track') as HTMLInputElement).value).toBe('So What'));
    expect((ui.getByTestId('listening-activity-artist') as HTMLInputElement).value).toBe('Miles Davis');
    expect((ui.getByTestId('listening-activity-visibility') as HTMLSelectElement).value).toBe('friends');
    await fireEvent.input(ui.getByTestId('listening-activity-track'), { target: { value: '  Blue in Green ' } });
    await fireEvent.click(ui.getByTestId('listening-activity-save'));
    await waitFor(() => expect(calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
    const put = calls.find(([, i]) => i?.method === 'PUT')!;
    expect(put[0]).toMatch(/\/api\/v1\/game-activity\/listening\/me$/);
    expect(JSON.parse(String(put[1]!.body))).toEqual({ listening: { track: 'Blue in Green', artist: 'Miles Davis' }, visibility: 'friends' });
    expect((await ui.findByRole('status')).textContent).toBe(t('listening_activity_saved'));
    await fireEvent.click(ui.getByTestId('listening-activity-clear'));
    await waitFor(() => expect((ui.getByTestId('listening-activity-track') as HTMLInputElement).value).toBe(''));
    expect(ui.queryByTestId('listening-activity-clear')).toBeNull();
    expect(ui.getByRole('status').textContent).toBe(t('listening_activity_cleared'));
  });

  it('reports refusals, throttling and failures; save needs a track', async () => {
    let next: () => Response | Promise<Response> = () => json({}, 400);
    BridgeRegistry.register('apiFetch', (async (_u: string, init?: RequestInit) => (init?.method ? next() : json({ activity: null }))) as never);
    const ui = render(ListeningActivityControl);
    expect((ui.getByTestId('listening-activity-save') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(ui.getByTestId('listening-activity-track'), { target: { value: 'Track' } });
    await fireEvent.click(ui.getByTestId('listening-activity-save'));
    expect((await ui.findByRole('alert')).textContent).toBe(t('game_activity_invalid'));
    next = () => json({}, 429);
    await fireEvent.click(ui.getByTestId('listening-activity-save'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('game_activity_too_often')));
    next = () => { throw new TypeError('offline'); };
    await fireEvent.click(ui.getByTestId('listening-activity-save'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('listening_activity_failed')));
  });

  it('clear failures are reported; works without an API and with a failing first load', async () => {
    let del: () => Response | Promise<Response> = () => json({}, 503);
    BridgeRegistry.register('apiFetch', (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return del();
      return json({ activity: { presence: { state: 'A' }, visibility: 'everyone' } });
    }) as never);
    let ui = render(ListeningActivityControl);
    await waitFor(() => expect(ui.getByTestId('listening-activity-clear')).toBeTruthy());
    expect((ui.getByTestId('listening-activity-artist') as HTMLInputElement).value).toBe('');
    await fireEvent.click(ui.getByTestId('listening-activity-clear'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('listening_activity_failed')));
    del = () => { throw new TypeError('offline'); };
    await fireEvent.click(ui.getByTestId('listening-activity-clear'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('listening_activity_failed')));
    cleanup();
    BridgeRegistry.unregister('apiFetch');
    ui = render(ListeningActivityControl);
    expect(ui.getByTestId('listening-activity-control')).toBeTruthy();
    cleanup();
    BridgeRegistry.register('apiFetch', (async () => json({}, 500)) as never);
    ui = render(ListeningActivityControl);
    await new Promise((r) => setTimeout(r, 0));
    expect((ui.getByTestId('listening-activity-track') as HTMLInputElement).value).toBe('');
    cleanup();
    BridgeRegistry.register('apiFetch', (async () => { throw new TypeError('offline'); }) as never);
    ui = render(ListeningActivityControl);
    await new Promise((r) => setTimeout(r, 0));
    expect((ui.getByTestId('listening-activity-track') as HTMLInputElement).value).toBe('');
  });
});
