// X-P8-D — game activity in Settings (set/clear with visibility) and in the member profile popover.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import GameActivityControl from '../js/core/settings/GameActivityControl.svelte';
import { gameIdFor } from '../js/core/settings/game-activity.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); vi.restoreAllMocks(); });

describe('gameIdFor', () => {
  it('derives a server-valid id from the visible name and falls back safely', () => {
    expect(gameIdFor('Counter-Strike 2')).toBe('counter-strike-2');
    expect(gameIdFor('  Çiftlik Oyunu! ')).toBe('ciftlik-oyunu');
    expect(gameIdFor('原神')).toBe('custom-game');
    expect(gameIdFor('ab')).toBe('custom-game');
    expect(gameIdFor('x'.repeat(80))).toHaveLength(64);
  });
});

describe('GameActivityControl', () => {
  it('waits for the current activity and visibility before allowing an update', async () => {
    let finishLoad!: (response: Response) => void;
    const initial = new Promise<Response>((resolve) => { finishLoad = resolve; });
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => init?.method ? json({ ok: true }) : initial);
    BridgeRegistry.register('apiFetch', fetcher);
    const ui = render(GameActivityControl);
    const game = ui.getByTestId('game-activity-game') as HTMLInputElement;
    const detail = ui.getByTestId('game-activity-detail') as HTMLInputElement;
    const visibility = ui.getByTestId('game-activity-visibility') as HTMLSelectElement;
    const save = ui.getByTestId('game-activity-save') as HTMLButtonElement;
    expect([game.disabled, detail.disabled, visibility.disabled, save.disabled]).toEqual([true, true, true, true]);
    expect(fetcher).toHaveBeenCalledTimes(1);

    finishLoad(json({ activity: { presence: { state: 'Chess' }, visibility: 'hidden' } }));
    await waitFor(() => expect(game.value).toBe('Chess'));
    expect([game.disabled, detail.disabled, visibility.disabled, save.disabled]).toEqual([false, false, false, false]);
    expect(visibility.value).toBe('hidden');
    await fireEvent.input(game, { target: { value: 'Counter-Strike 2' } });
    await fireEvent.click(save);
    const put = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ presence: { state: 'Counter-Strike 2' }, visibility: 'hidden' });
    await ui.findByRole('status');
  });

  it('shows the current activity, saves with the chosen visibility and clears it', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (!init?.method) return json({ activity: { presence: { state: 'Valorant', detail: 'Ranked' }, visibility: 'friends' } });
      return json({ ok: true });
    }) as never);
    const ui = render(GameActivityControl);
    await waitFor(() => expect((ui.getByTestId('game-activity-game') as HTMLInputElement).value).toBe('Valorant'));
    expect((ui.getByTestId('game-activity-visibility') as HTMLSelectElement).value).toBe('friends');

    await fireEvent.input(ui.getByTestId('game-activity-game'), { target: { value: 'Counter-Strike 2' } });
    await fireEvent.change(ui.getByTestId('game-activity-visibility'), { target: { value: 'hidden' } });
    await fireEvent.click(ui.getByTestId('game-activity-save'));
    await waitFor(() => expect(calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
    const put = calls.find(([, i]) => i?.method === 'PUT')!;
    expect(put[0]).toMatch(/\/api\/v1\/game-activity\/me$/);
    expect(JSON.parse(String(put[1]!.body))).toEqual({ presence: { gameId: 'counter-strike-2', state: 'Counter-Strike 2', detail: 'Ranked' }, visibility: 'hidden' });
    await ui.findByRole('status');

    await fireEvent.click(ui.getByTestId('game-activity-clear'));
    await waitFor(() => expect(calls.some(([, i]) => i?.method === 'DELETE')).toBe(true));
    await waitFor(() => expect((ui.getByTestId('game-activity-game') as HTMLInputElement).value).toBe(''));
    expect(ui.queryByTestId('game-activity-clear')).toBeNull();
  });

  it('reports refused text, throttling and network failures; save is disabled without a game name', async () => {
    let next: () => Response | Promise<Response> = () => json({}, 400);
    BridgeRegistry.register('apiFetch', (async (_u: string, init?: RequestInit) => (init?.method ? next() : json({ activity: null }))) as never);
    const ui = render(GameActivityControl);
    expect((ui.getByTestId('game-activity-save') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect((ui.getByTestId('game-activity-game') as HTMLInputElement).disabled).toBe(false));
    expect((ui.getByTestId('game-activity-save') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(ui.getByTestId('game-activity-game'), { target: { value: 'Chess' } });
    await fireEvent.click(ui.getByTestId('game-activity-save'));
    expect((await ui.findByRole('alert')).textContent).toMatch(/.+/);
    next = () => json({}, 429);
    await fireEvent.click(ui.getByTestId('game-activity-save'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBeTruthy());
    next = () => { throw new TypeError('offline'); };
    await fireEvent.click(ui.getByTestId('game-activity-save'));
    await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  });

  it('works without an API and survives a failing initial load', async () => {
    const ui = render(GameActivityControl);
    expect(ui.getByTestId('game-activity-control')).toBeTruthy();
    cleanup();
    BridgeRegistry.register('apiFetch', (async () => json({}, 500)) as never);
    const ui2 = render(GameActivityControl);
    await new Promise((r) => setTimeout(r, 0));
    expect((ui2.getByTestId('game-activity-game') as HTMLInputElement).value).toBe('');
    await waitFor(() => expect((ui2.getByTestId('game-activity-game') as HTMLInputElement).disabled).toBe(false));
  });
});
