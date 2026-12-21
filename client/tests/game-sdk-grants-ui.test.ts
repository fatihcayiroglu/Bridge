// X-P8-D — game SDK grant management in Settings: list, create (token shown once), revoke, disabled flag.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { confirmProductAction } from '../js/core/product-dialog.ts';

vi.mock('../js/core/product-dialog.ts', () => ({
  confirmProductAction: vi.fn(async () => true),
}));

const GameSdkGrantsControl = (await import('../js/core/settings/GameSdkGrantsControl.svelte')).default;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const grant = {
  id: '11111111-1111-4111-8111-111111111111',
  gameId: 'live-check',
  scopes: ['presence:write'],
  visibility: 'friends' as const,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_600_000_000,
  lastUsedAt: null,
};

afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); vi.clearAllMocks(); });
beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});

describe('GameSdkGrantsControl', () => {
  it('lists active grants without tokens, creates one and shows the token exactly once', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (!init?.method) return json({ grants: [grant] });
      return json({ token: 'bsdk_secret_token_value', grant: { ...grant, id: '22222222-2222-4222-8222-222222222222', gameId: 'new-game' } }, 201);
    }) as never);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grants-list')).toBeTruthy());
    expect(ui.getByTestId('sdk-grant-live-check').textContent).toContain('live-check');
    expect(ui.getByTestId('sdk-grants-control').textContent).not.toContain('bsdk_');

    await fireEvent.input(ui.getByTestId('sdk-grants-game-id'), { target: { value: 'new-game' } });
    await fireEvent.click(ui.getByTestId('sdk-grants-scope-voice'));
    await fireEvent.input(ui.getByTestId('sdk-grants-days'), { target: { value: '3' } });
    await fireEvent.click(ui.getByTestId('sdk-grants-create'));
    await waitFor(() => expect(ui.queryByTestId('sdk-grants-token')).toBeTruthy());
    const post = calls.find(([, i]) => i?.method === 'POST')!;
    expect(post[0]).toMatch(/\/api\/v1\/game-sdk\/grants$/);
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      gameId: 'new-game', scopes: ['presence:write', 'voice:party'], visibility: 'everyone', days: 3,
    });
    expect(ui.getByTestId('sdk-grants-token').textContent).toBe('bsdk_secret_token_value');
    expect(ui.getByTestId('sdk-grant-new-game')).toBeTruthy();

    await fireEvent.click(ui.getByTestId('sdk-grants-copy'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('bsdk_secret_token_value'));
    expect((ui.getByTestId('sdk-grants-copy') as HTMLButtonElement).textContent).toBeTruthy();

    await fireEvent.click(ui.getByTestId('sdk-grants-token-dismiss'));
    expect(ui.queryByTestId('sdk-grants-token')).toBeNull();
  });

  it('revokes only after confirmation and removes the grant from the list', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (!init?.method) return json({ grants: [grant] });
      return json({ ok: true });
    }) as never);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grant-revoke-live-check')).toBeTruthy());
    await fireEvent.click(ui.getByTestId('sdk-grant-revoke-live-check'));
    await waitFor(() => expect(calls.some(([, i]) => i?.method === 'DELETE')).toBe(true));
    const del = calls.find(([, i]) => i?.method === 'DELETE')!;
    expect(del[0]).toMatch(/\/api\/v1\/game-sdk\/grants\/11111111-1111-4111-8111-111111111111$/);
    expect(confirmProductAction).toHaveBeenCalled();
    await waitFor(() => expect(ui.queryByTestId('sdk-grant-live-check')).toBeNull());
  });

  it('removes a freshly issued secret from the DOM when its grant is revoked', async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ token: 'bsdk_fixture', grant }, 201);
      if (init?.method === 'DELETE') return json({ ok: true });
      return json({ grants: [] });
    });
    BridgeRegistry.register('apiFetch', fetcher);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grants-create')).toBeTruthy());
    const gameInput = ui.getByTestId('sdk-grants-game-id');
    await fireEvent.input(gameInput, { target: { value: 'Invalid ID' } });
    expect((ui.getByTestId('sdk-grants-create') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(gameInput, { target: { value: grant.gameId } });
    await fireEvent.click(ui.getByTestId('sdk-grants-create'));
    expect((await ui.findByTestId('sdk-grants-token')).textContent).toBe('bsdk_fixture');
    await fireEvent.click(ui.getByTestId('sdk-grant-revoke-live-check'));
    await waitFor(() => expect(ui.queryByTestId('sdk-grants-token')).toBeNull());
  });

  it('keeps the grant when the confirmation is cancelled', async () => {
    (confirmProductAction as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
    const calls: Array<[string, RequestInit | undefined]> = [];
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return json({ grants: [grant] });
    }) as never);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grant-revoke-live-check')).toBeTruthy());
    await fireEvent.click(ui.getByTestId('sdk-grant-revoke-live-check'));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
    expect(ui.getByTestId('sdk-grant-live-check')).toBeTruthy();
  });

  it('reports the grant cap, invalid input and network failure', async () => {
    let next: () => Response | Promise<Response> = () => json({ code: 'too_many' }, 409);
    BridgeRegistry.register('apiFetch', (async (_u: string, init?: RequestInit) => (init?.method ? next() : json({ grants: [] }))) as never);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grants-empty')).toBeTruthy());
    expect((ui.getByTestId('sdk-grants-create') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(ui.getByTestId('sdk-grants-game-id'), { target: { value: 'abc' } });
    expect((ui.getByTestId('sdk-grants-create') as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(ui.getByTestId('sdk-grants-create'));
    expect((await ui.findByRole('alert')).textContent).toMatch(/.+/);
    next = () => json({ code: 'invalid_game_id' }, 400);
    await fireEvent.click(ui.getByTestId('sdk-grants-create'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toMatch(/.+/));
    next = () => { throw new TypeError('offline'); };
    await fireEvent.click(ui.getByTestId('sdk-grants-create'));
    await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  });

  it('renders nothing but a note when the server has the game SDK disabled, and handles load errors', async () => {
    BridgeRegistry.register('apiFetch', (async () => json({ error: 'Not found' }, 404)) as never);
    const ui = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui.getByTestId('sdk-grants-unavailable')).toBeTruthy());
    expect(ui.queryByTestId('sdk-grants-control')).toBeNull();
    cleanup();
    BridgeRegistry.register('apiFetch', (async () => { throw new TypeError('offline'); }) as never);
    const ui2 = render(GameSdkGrantsControl);
    await waitFor(() => expect(ui2.getByTestId('sdk-grants-error')).toBeTruthy());
  });

  it('requires at least one scope and shows the initial loading state without an API', async () => {
    let release: (() => void) | null = null;
    BridgeRegistry.register('apiFetch', (async () => new Promise<Response>((resolve) => { release = () => resolve(json({ grants: [] })); })) as never);
    const ui = render(GameSdkGrantsControl);
    expect(ui.getByTestId('sdk-grants-loading')).toBeTruthy();
    release!();
    await waitFor(() => expect(ui.getByTestId('sdk-grants-control')).toBeTruthy());
    await fireEvent.input(ui.getByTestId('sdk-grants-game-id'), { target: { value: 'some-game' } });
    await fireEvent.click(ui.getByTestId('sdk-grants-scope-presence'));
    expect((ui.getByTestId('sdk-grants-create') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(ui.getByTestId('sdk-grants-scope-presence'));
    expect((ui.getByTestId('sdk-grants-create') as HTMLButtonElement).disabled).toBe(false);
  });
});
