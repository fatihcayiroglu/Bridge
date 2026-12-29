// P10-02 / X-P10-B — "People you may know": opt-in, reciprocal, counts-only explanations.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import FriendSuggestions from '../js/core/FriendSuggestions.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); vi.restoreAllMocks(); });

const SUGGESTIONS = [
  { user: { _id: 'ada', username: 'ada', displayName: 'Ada' }, mutualFriends: 3, sharedCommunities: 2 },
  { user: { _id: 'bob', username: 'bob' }, mutualFriends: 1, sharedCommunities: 0 },
  { user: { _id: 'nouser' }, mutualFriends: 1, sharedCommunities: 0 },
  { user: null, mutualFriends: 1, sharedCommunities: 0 },
];

function install(opts: { enabled?: boolean; settingsStatus?: number; listStatus?: number; putStatus?: number; requestStatus?: number } = {}) {
  const calls: Array<[string, RequestInit | undefined]> = [];
  BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    if (url.endsWith('/api/friends/suggestions/settings')) {
      if (init?.method === 'PUT') return json(JSON.parse(String(init.body)), opts.putStatus ?? 200);
      return json({ enabled: opts.enabled ?? false }, opts.settingsStatus ?? 200);
    }
    if (url.includes('/api/friends/suggestions?')) return json({ enabled: true, suggestions: SUGGESTIONS }, opts.listStatus ?? 200);
    if (url.endsWith('/api/friends/request')) return json({ ok: true }, opts.requestStatus ?? 200);
    return json({}, 404);
  }) as never);
  return calls;
}

describe('FriendSuggestions', () => {
  it('off by default: only the setting is read, no suggestions are requested', async () => {
    const calls = install();
    const ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByTestId('friend-suggestions-toggle').getAttribute('aria-pressed')).toBe('false'));
    expect(calls.map(([u]) => u)).toEqual([`${location.origin}/api/friends/suggestions/settings`]);
    expect(ui.queryAllByTestId('friend-suggestion')).toHaveLength(0);
  });

  it('turning it on saves the choice, then lists valid suggestions with counts-only reasons', async () => {
    const calls = install();
    const ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByTestId('friend-suggestions-toggle')).toBeTruthy());
    await fireEvent.click(ui.getByTestId('friend-suggestions-toggle'));
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3));
    const put = calls.find(([, i]) => i?.method === 'PUT')!;
    expect(JSON.parse(String(put[1]!.body))).toEqual({ enabled: true });
    const rows = ui.getAllByTestId('friend-suggestion').map((r) => r.textContent ?? '');
    expect(rows[0]).toContain('Ada');
    expect(rows[0]).toContain(t('fs_mutual_friends', undefined, { count: 3 }));
    expect(rows[0]).toContain(t('fs_shared_communities', undefined, { count: 2 }));
    expect(rows[1]).not.toContain(t('fs_shared_communities', undefined, { count: 0 }));
    // A suggestion without a username cannot be requested.
    expect((ui.getAllByTestId('friend-suggestion')[2]!.querySelector('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends a request by username, removes the row and tells the panel', async () => {
    const calls = install({ enabled: true });
    const onSent = vi.fn();
    const ui = render(FriendSuggestions, { props: { onSent } });
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3));
    await fireEvent.click(ui.getAllByTestId('friend-suggestion')[0]!.querySelector('button')!);
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(2));
    const req = calls.find(([u]) => u.endsWith('/api/friends/request'))!;
    expect(JSON.parse(String(req[1]!.body))).toEqual({ username: 'ada' });
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(ui.getByRole('status').textContent).toBe(t('fs_sent'));
  });

  it('turning it off clears the list; an empty result says so', async () => {
    install({ enabled: true });
    const ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3));
    await fireEvent.click(ui.getByTestId('friend-suggestions-toggle'));
    await waitFor(() => expect(ui.queryAllByTestId('friend-suggestion')).toHaveLength(0));
    expect(ui.getByTestId('friend-suggestions-toggle').getAttribute('aria-pressed')).toBe('false');
    cleanup();
    BridgeRegistry.register('apiFetch', (async (url: string) => (url.endsWith('/settings') ? json({ enabled: true }) : json({ suggestions: 'x' }))) as never);
    const empty = render(FriendSuggestions);
    await waitFor(() => expect(empty.getByTestId('friend-suggestions-empty')).toBeTruthy());
  });

  it('reports every failure without showing stale data', async () => {
    install({ settingsStatus: 503 });
    let ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_failed')));
    expect(ui.queryByTestId('friend-suggestions-toggle')).toBeNull();
    cleanup();

    install({ enabled: true, listStatus: 503 });
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_failed')));
    cleanup();

    install({ putStatus: 500 });
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByTestId('friend-suggestions-toggle')).toBeTruthy());
    await fireEvent.click(ui.getByTestId('friend-suggestions-toggle'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_save_failed')));
    expect(ui.getByTestId('friend-suggestions-toggle').getAttribute('aria-pressed')).toBe('false');
    cleanup();

    install({ enabled: true, requestStatus: 409 });
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3));
    await fireEvent.click(ui.getAllByTestId('friend-suggestion')[0]!.querySelector('button')!);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('ui_istek_gonderilemedi')));
    expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3);
  });

  it('survives a thrown transport and a missing API client', async () => {
    BridgeRegistry.register('apiFetch', (async () => { throw new TypeError('offline'); }) as never);
    let ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_failed')));
    cleanup();

    let mode: 'ok' | 'throw' = 'ok';
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      if (mode === 'throw') throw new TypeError('offline');
      if (url.endsWith('/settings') && !init?.method) return json({ enabled: true });
      return json({ enabled: true, suggestions: SUGGESTIONS });
    }) as never);
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getAllByTestId('friend-suggestion')).toHaveLength(3));
    mode = 'throw';
    await fireEvent.click(ui.getAllByTestId('friend-suggestion')[0]!.querySelector('button')!);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('ui_istek_gonderilemedi')));
    await fireEvent.click(ui.getByTestId('friend-suggestions-toggle'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_save_failed')));
    cleanup();

    BridgeRegistry.unregister('apiFetch');
    ui = render(FriendSuggestions);
    expect(ui.getByTestId('friend-suggestions')).toBeTruthy();
    expect(ui.queryByTestId('friend-suggestions-toggle')).toBeNull();
  });
});

describe('FriendSuggestions when the server says no', () => {
  it('says so when the setting, the list, a change or a request cannot be had, and shows an empty list as empty', async () => {
    install({ settingsStatus: 500 });
    let ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBeTruthy());
    cleanup();

    install({ enabled: true, listStatus: 503 });
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_failed', 'Öneriler yüklenemedi.')));
    cleanup();

    install({ enabled: false, putStatus: 500 });
    ui = render(FriendSuggestions);
    await waitFor(() => expect(ui.getByTestId('friend-suggestions-toggle').getAttribute('aria-pressed')).toBe('false'));
    await fireEvent.click(ui.getByTestId('friend-suggestions-toggle'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('fs_save_failed', 'Ayar kaydedilemedi.')));
    cleanup();

    install({ enabled: true, requestStatus: 500 });
    ui = render(FriendSuggestions);
    const first = (await ui.findAllByTestId('friend-suggestion'))[0]!;
    await fireEvent.click(first.querySelector('button')!);
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBe(t('ui_istek_gonderilemedi', 'İstek gönderilemedi.')));
  });
});
