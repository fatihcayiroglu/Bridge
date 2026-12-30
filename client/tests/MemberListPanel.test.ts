import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import MemberListPanel from '../js/core/MemberListPanel.svelte';


// Bu dosyanin iddialari INGILIZCE arayuz metnine dayanir.
// Dil, ortamdan (jsdom `navigator.language`) SIZMAMALI; acikca
// belirtilir. Genel test kurulumu urunun birincil dili olan
// Turkce'ye sabitler, burasi onu bilerek ezer.
import { setLocale as __setLocale } from '../js/core/i18n/index.ts';
beforeAll(async () => { await __setLocale('en'); });
const { registry, apiFetch } = vi.hoisted(() => ({
  registry: {} as Record<string, (...args: unknown[]) => unknown>,
  apiFetch: vi.fn(),
}));

vi.mock('../js/core/api-fetch.js', () => ({ apiFetch }));
vi.mock('../js/core/globals.js', () => ({ getAPI: () => 'http://bridge.test' }));
vi.mock('../js/core/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../js/core/bridge-registry.js', () => ({
  BridgeRegistry: {
    register: (key: string, fn: (...args: unknown[]) => unknown) => { registry[key] = fn; },
    unregister: (key: string) => { delete registry[key]; },
    call: (key: string, ...args: unknown[]) => registry[key]?.(...args),
    has: (key: string) => typeof registry[key] === 'function',
    // The canonical registry also exposes `get` (returns the registered value,
    // or null). Production reads owners with it; omitting it from the double
    // threw "BridgeRegistry.get is not a function" before a single assertion ran.
    get: (key: string) => registry[key] ?? null,
  },
}));

function response(data: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: vi.fn(async () => data) } as unknown as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  apiFetch.mockReset();
  Object.keys(registry).forEach(key => delete registry[key]);
  document.body.innerHTML = `
    <aside id="member-list"><div id="member-list-content"></div></aside>
    <button id="btn-members" aria-expanded="true"></button>
  `;
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('MemberListPanel — canonical production owner', () => {
  it('updates only the matching member from realtime presence and ignores invalid or unknown users', async () => {
    const callbacks = new Map<string, (data: unknown) => void>();
    const socket = { on: vi.fn((name: string, fn: (data: unknown) => void) => { callbacks.set(name, fn); }), off: vi.fn() };
    registry.socket = socket as unknown as (...args: unknown[]) => unknown;
    apiFetch.mockResolvedValue(response([{ id: 'alice', displayName: 'Alice', status: 'online' }, { id: 'bob', displayName: 'Bob', status: 'online' }]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'presence-server' } }));
    await view.findByText('Alice');
    const status = callbacks.get('user:status')!;
    status(undefined); status({}); status({ userId: 'unknown', status: 'offline' });
    expect(registry.getCurrentServerMembers()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'alice', status: 'online' }), expect.objectContaining({ id: 'bob', status: 'online' })]));
    status({ userId: 'alice', status: 'idle' }); status({ userId: 'bob', status: 'offline' });
    await waitFor(() => expect(registry.getCurrentServerMembers()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'alice', status: 'idle' }), expect.objectContaining({ id: 'bob', status: 'offline' })])));
  });

  it('shows status words and what a member is open to, and follows them live (D10-22-15)', async () => {
    const callbacks = new Map<string, (data: unknown) => void>();
    registry.socket = { on: vi.fn((name: string, fn: (data: unknown) => void) => { callbacks.set(name, fn); }), off: vi.fn() } as unknown as (...args: unknown[]) => unknown;
    apiFetch.mockResolvedValue(response([
      { id: 'alice', displayName: 'Alice', status: 'online', statusEmoji: '🎮', statusText: 'ranked', intent: 'play' },
      { id: 'bob', displayName: 'Bob', status: 'offline', statusText: 'away', intent: 'chat' },
    ]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'words-server' } }));
    await view.findByText('🎮 ranked');
    expect(view.getByText('Looking for a game')).toBeTruthy();
    // Someone offline shows neither.
    expect(view.queryByText('away')).toBeNull();
    expect(view.queryByText('Open to chat')).toBeNull();

    const status = callbacks.get('user:status')!;
    status({ userId: 'alice', status: 'online', statusText: '', statusEmoji: '', intent: 'help' });
    await view.findByText('Happy to help');
    expect(view.queryByText('🎮 ranked')).toBeNull();
    // A payload without the words leaves them as they were.
    status({ userId: 'alice', status: 'idle' });
    await waitFor(() => expect(registry.getCurrentServerMembers()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'alice', status: 'idle', intent: 'help' })])));
  });

  it('moves the presence subscription to the replacement socket once and releases it on unmount', async () => {
    const first = { on: vi.fn(), off: vi.fn() }; const second = { on: vi.fn(), off: vi.fn() };
    registry.socket = first as unknown as (...args: unknown[]) => unknown;
    const view = render(MemberListPanel);
    expect(first.on).toHaveBeenCalledOnce();
    registry.socket = second as unknown as (...args: unknown[]) => unknown;
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    expect(first.off).toHaveBeenCalledWith('user:status', expect.any(Function)); expect(second.on).toHaveBeenCalledOnce();
    view.unmount(); expect(second.off).toHaveBeenCalledWith('user:status', expect.any(Function));
  });

  it('does not request a previous account server on auth success before any server is selected', () => {
    render(MemberListPanel); document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    expect(apiFetch).not.toHaveBeenCalled(); expect(registry.getCurrentServerMembers()).toEqual([]);
  });

  it('clears already-rendered account data immediately on logout', async () => {
    apiFetch.mockResolvedValue(response([{ id: 'private-old', displayName: 'Old account private member' }]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'old-server' } }));
    await view.findByText('Old account private member');
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await waitFor(() => expect(view.queryByText('Old account private member')).not.toBeInTheDocument());
    expect(registry.getCurrentServerMembers()).toEqual([]);
  });

  it('discards a response body parsed after an account transition and never retries the previous server', async () => {
    let resolveBody!: (members: unknown[]) => void;
    const body = new Promise<unknown[]>(resolve => { resolveBody = resolve; });
    const json = vi.fn(() => body);
    apiFetch.mockResolvedValueOnce({ ok: true, status: 200, json });
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'old-server' } }));
    await waitFor(() => expect(json).toHaveBeenCalledOnce());
    document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
    resolveBody([{ id: 'private-old', displayName: 'Old account private member' }]);
    await body;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(view.queryByText('Old account private member')).not.toBeInTheDocument();
    expect(registry.getCurrentServerMembers()).toEqual([]);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('reloads the selected list under a renewed session and discards the earlier body', async () => {
    let resolveBody!: (members: unknown[]) => void;
    const body = new Promise<unknown[]>(resolve => { resolveBody = resolve; });
    const json = vi.fn(() => body);
    apiFetch.mockResolvedValueOnce({ ok: true, status: 200, json })
      .mockResolvedValueOnce(response([{ id: 'new', displayName: 'Current account member' }]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));
    await waitFor(() => expect(json).toHaveBeenCalledOnce());
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    resolveBody([{ id: 'private-old', displayName: 'Old account private member' }]);
    await view.findByText('Current account member');
    expect(view.queryByText('Old account private member')).not.toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('asks again when a page load starts its session after the first request, and not after a logout', async () => {
    apiFetch.mockResolvedValue(response([{ id: 'm', displayName: 'Maya Kim' }]));
    const view = render(MemberListPanel);
    const say = (name: string, detail?: object): void => { document.dispatchEvent(new CustomEvent(name, { detail })); };
    say('bridge:load-members', { serverId: 'server-1' });
    // startApp: the transition first, then the success.
    say('bridge:auth-transition'); say('bridge:auth-success');
    await view.findByText('Maya Kim');
    expect(apiFetch).toHaveBeenCalledTimes(2);
    say('bridge:auth-transition'); say('bridge:auth-logout'); say('bridge:auth-transition'); say('bridge:auth-success');
    await waitFor(() => expect(view.queryByText('Maya Kim')).not.toBeInTheDocument());
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('asks who is there once the connection stands, and keeps the list when that fails', async () => {
    apiFetch.mockResolvedValueOnce(response([{ id: 'm', displayName: 'Maya Kim', status: 'offline' }]))
      .mockResolvedValueOnce(response([{ id: 'm', displayName: 'Maya Kim', status: 'online' }]))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:socket-ready')); // nothing chosen yet: nothing to ask
    expect(apiFetch).not.toHaveBeenCalled();
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));
    await view.findByText('Offline — 1');
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    await view.findByText('Online — 1');
    document.dispatchEvent(new CustomEvent('bridge:socket-reconnected'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.getByText('Online — 1')).toBeInTheDocument();
  });

  it('loads the selected server and renders dense online/offline groups', async () => {
    apiFetch.mockResolvedValue(response([
      { _id: 'a', displayName: 'Maya Kim', status: 'online', avatarColor: '#8257e6', activity: 'Design systems' },
      { _id: 'b', displayName: 'Nora Vale', status: 'offline', avatarColor: '#676b78' },
    ]));
    const view = render(MemberListPanel);

    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    await waitFor(() => expect(view.getByText('Maya Kim')).toBeInTheDocument());
    expect(view.getByText('Online — 1')).toBeInTheDocument();
    expect(view.getByText('Offline — 1')).toBeInTheDocument();
    expect(view.getByText('Design systems')).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('http://bridge.test/api/servers/server-1/members');
  });

  it('renders user-controlled names as text and rejects unsafe avatar schemes', async () => {
    apiFetch.mockResolvedValue(response([
      { _id: 'x', displayName: '<img src=x onerror=alert(1)>', status: 'online', avatarUrl: 'javascript:alert(1)' },
    ]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    await waitFor(() => expect(view.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument());
    expect(view.container.querySelector('.member-avatar img')).toBeNull();
    expect(view.container.querySelector('script')).toBeNull();
  });

  it('owns the desktop member toggle without duplicating member state', async () => {
    render(MemberListPanel);
    await waitFor(() => expect(registry.toggleMemberList).toBeTypeOf('function'));
    const panel = document.getElementById('member-list')!;
    const button = document.getElementById('btn-members')!;

    registry.toggleMemberList();
    expect(panel).toHaveClass('is-collapsed');
    expect(button).toHaveAttribute('aria-expanded', 'false');

    registry.toggleMemberList();
    expect(panel).not.toHaveClass('is-collapsed');
    expect(button).toHaveAttribute('aria-expanded', 'true');
  });

  it('exposes a compact retry state without leaking raw response bodies', async () => {
    apiFetch.mockResolvedValueOnce(response({}, false)).mockResolvedValueOnce(response([]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    const retry = await view.findByRole('button', { name: 'Try again' });
    expect(view.getByText('Members could not be loaded.')).toBeInTheDocument();
    await retry.click();
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
  });

  // P7: measured on 143/143 lab page loads — startApp() (fresh login AND session restore) bumps the
  // apiFetch auth generation, so a member-list request already in flight came back as the client's
  // synthesized `409 AUTH_SESSION_CHANGED` and the panel showed "Members could not be loaded." for a
  // perfectly valid, same-account session. A cancellation is re-requested ONCE under the current session.
  async function cancelledResponse(): Promise<Response> {
    const marker = await import('../js/core/session-cancellation.ts').catch(() => null);
    expect(marker, 'core/session-cancellation.ts must exist').not.toBeNull();
    const cancelled = { ok: false, status: 409, json: vi.fn(async () => ({ error: 'AUTH_SESSION_CHANGED' })) } as unknown as Response;
    marker!.markSessionChangeCancellation(cancelled);
    return cancelled;
  }

  it('P7: a member list cancelled by a session (re)start is re-requested and shown, not reported as failed', async () => {
    apiFetch
      .mockResolvedValueOnce(await cancelledResponse())
      .mockResolvedValueOnce(response([{ _id: 'a', displayName: 'Maya Kim', status: 'online' }]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    await waitFor(() => expect(view.getByText('Maya Kim')).toBeInTheDocument());
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(apiFetch).toHaveBeenNthCalledWith(2, 'http://bridge.test/api/servers/server-1/members');
    expect(view.queryByText('Members could not be loaded.')).not.toBeInTheDocument();
  });

  it('P7: the re-request happens at most once; a second cancellation shows the normal retry state', async () => {
    apiFetch.mockResolvedValueOnce(await cancelledResponse()).mockResolvedValueOnce(await cancelledResponse());
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    expect(await view.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('P7: a REAL server 409 is not re-requested (only the client marker counts)', async () => {
    apiFetch.mockResolvedValueOnce({ ok: false, status: 409, json: vi.fn(async () => ({ error: 'AUTH_SESSION_CHANGED' })) } as unknown as Response);
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    expect(await view.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('opens the canonical profile owner and falls back to DM when it is unavailable', async () => {
    apiFetch.mockResolvedValue(response([
      { id: 'legacy-id', nickname: 'Lin', username: 'lin', status: 'idle', avatarColor: '#abcd' },
    ]));
    const openProfile = vi.fn();
    const openDm = vi.fn();
    registry.openMemberProfile = openProfile;
    registry.openDm = openDm;
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));
    const row = await view.findByRole('button', { name: /Lin.*Open profile/i });

    await fireEvent.click(row);
    expect(openProfile).toHaveBeenCalledWith('legacy-id');
    expect(openDm).not.toHaveBeenCalled();

    delete registry.openMemberProfile;
    await fireEvent.click(row);
    expect(openDm).toHaveBeenCalledWith('legacy-id', 'Lin', '#abcd');

    delete registry.openDm;
    await expect(fireEvent.click(row)).resolves.toBe(true);
  });

  it('normalizes hostile member payloads and de-duplicates canonical identities', async () => {
    apiFetch.mockResolvedValue(response([
      null, 'not-an-object', [], {},
      { _id: 'same', displayName: 'First', status: 'online' },
      { _id: 'same', displayName: 'Shadow', status: 'offline' },
      { id: 'second', displayName: 'Second', status: 'offline' },
    ]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));

    await waitFor(() => expect(view.getByText('First')).toBeInTheDocument());
    expect(view.getByText('Second')).toBeInTheDocument();
    expect(view.queryByText('Shadow')).not.toBeInTheDocument();
    expect(view.getByLabelText('2 Members')).toBeInTheDocument();
    expect(view.container.querySelectorAll('.member-row')).toHaveLength(2);
  });

  it('accepts only real CSS hex lengths and permits only local/http avatar URLs', async () => {
    apiFetch.mockResolvedValue(response([
      { _id: 'bad-color', displayName: 'Bad Color', avatarColor: '#12345', avatarUrl: 'ftp://evil.test/a.png' },
      { _id: 'local', displayName: 'Local Avatar', avatarColor: '#abcd', avatarUrl: '/avatars/local.png' },
      { _id: 'remote', displayName: 'Remote Avatar', avatarColor: '#11223344', avatarUrl: 'https://cdn.test/a.png' },
    ]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));
    await waitFor(() => expect(view.getByText('Bad Color')).toBeInTheDocument());

    const rows = [...view.container.querySelectorAll<HTMLElement>('.member-row')];
    expect(rows[0].querySelector('.member-avatar')?.getAttribute('style')).toContain('var(--brand)');
    expect(rows[0].querySelector('img')).toBeNull();
    expect(rows[1].querySelector('.member-avatar')?.getAttribute('style')).not.toContain('var(--brand)');
    expect(rows[1].querySelector('img')?.getAttribute('src')).toBe('http://bridge.test/avatars/local.png');
    expect(rows[2].querySelector('img')?.getAttribute('src')).toBe('https://cdn.test/a.png');
  });

  it('keeps the newest server response authoritative when requests resolve out of order', async () => {
    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    apiFetch
      .mockReturnValueOnce(new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { resolveSecond = resolve; }));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'old/server' } }));
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'new server' } }));

    resolveSecond(response([{ _id: 'new', displayName: 'Newest', status: 'online' }]));
    await waitFor(() => expect(view.getByText('Newest')).toBeInTheDocument());
    resolveFirst(response([{ _id: 'old', displayName: 'Stale', status: 'online' }]));
    await Promise.resolve();
    await Promise.resolve();

    expect(view.queryByText('Stale')).not.toBeInTheDocument();
    expect(view.getByRole('region', { name: 'Members' })).toHaveAttribute('aria-busy', 'false');
    expect(apiFetch).toHaveBeenNthCalledWith(1, 'http://bridge.test/api/servers/old%2Fserver/members');
    expect(apiFetch).toHaveBeenNthCalledWith(2, 'http://bridge.test/api/servers/new%20server/members');
  });

  it('auto-loads the current server and lets the registry refresh that same owner', async () => {
    registry.getCurrentServer = () => ({ _id: 'auto' });
    apiFetch
      .mockResolvedValueOnce(response([{ _id: 'a', displayName: 'Initial', status: 'online' }]))
      .mockResolvedValueOnce(response([{ _id: 'b', displayName: 'Refreshed', status: 'online' }]));
    const view = render(MemberListPanel);

    await waitFor(() => expect(view.getByText('Initial')).toBeInTheDocument());
    await registry.loadMembers();
    await waitFor(() => expect(view.getByText('Refreshed')).toBeInTheDocument());
    expect(registry.getCurrentServerMembers()).toEqual([expect.objectContaining({ _id: 'b' })]);
    expect(registry.currentServerMembers()).toEqual([expect.objectContaining({ _id: 'b' })]);
  });

  it('ignores empty load requests and handles non-array or non-Error failures safely', async () => {
    apiFetch.mockResolvedValueOnce(response({ members: [] })).mockRejectedValueOnce('offline');
    const view = render(MemberListPanel);
    await registry.loadMembers();
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: {} }));
    await Promise.resolve();
    expect(apiFetch).not.toHaveBeenCalled();

    await registry.loadMembers('server-1');
    await waitFor(() => expect(view.getByText('No members to show yet.')).toBeInTheDocument());
    await registry.loadMembers('server-2');
    expect(await view.findByRole('alert')).toHaveTextContent('Members could not be loaded.');
  });

  it('renders a pending load and all canonical name, status, badge, and avatar fallbacks', async () => {
    let resolveMembers!: (value: Response) => void;
    apiFetch.mockReturnValue(new Promise<Response>((resolve) => { resolveMembers = resolve; }));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'server-1' } }));
    await waitFor(() => expect(view.getByRole('region', { name: 'Members' })).toHaveAttribute('aria-busy', 'true'));
    expect(view.getByText('Loading members…')).toBeInTheDocument();

    resolveMembers(response([
      { _id: 'nick', nickname: 'Nick Name', status: 'dnd', badge: 'MOD' },
      { _id: 'user', username: 'username-only', status: 'mystery' },
      { _id: 'fallback', status: 'online', avatarUrl: 'http://[::1' },
      { _id: 'off', displayName: 'Offline Avatar', status: 'offline', badge: 'BOT', avatarUrl: '/avatars/off.png' },
    ]));

    await waitFor(() => expect(view.getByText('Nick Name')).toBeInTheDocument());
    expect(view.getByText('username-only')).toBeInTheDocument();
    expect(view.getByText('Bridge member')).toBeInTheDocument();
    expect(view.getByText('MOD')).toBeInTheDocument();
    expect(view.getByText('BOT')).toBeInTheDocument();
    expect(view.getByRole('button', { name: /Nick Name.*Open profile/i })).toHaveAttribute('title', expect.stringContaining('Do not disturb'));
    expect(view.getByRole('button', { name: /username-only.*Open profile/i })).toHaveAttribute('title', expect.stringContaining('Online'));
    expect(view.getByRole('button', { name: /Offline Avatar.*Open profile/i })).toHaveAttribute('title', expect.stringContaining('Offline'));
    expect(view.getByText('Bridge member').closest('.member-row')?.querySelector('img')).toBeNull();
    expect(view.getByText('Offline Avatar').closest('.member-row')?.querySelector('img')?.getAttribute('src')).toBe('http://bridge.test/avatars/off.png');
  });

  it('restores a hidden member list and safely ignores a missing shell panel', async () => {
    render(MemberListPanel);
    await waitFor(() => expect(registry.toggleMemberList).toBeTypeOf('function'));
    const panel = document.getElementById('member-list')!;
    const button = document.getElementById('btn-members')!;
    panel.hidden = true;
    panel.classList.add('is-collapsed');

    registry.toggleMemberList();
    expect(panel.hidden).toBe(false);
    expect(panel).not.toHaveClass('is-collapsed');
    expect(button).toHaveAttribute('aria-expanded', 'true');

    panel.remove();
    await expect(Promise.resolve(registry.toggleMemberList())).resolves.toBeUndefined();
  });

  it('directive 11: members can be searched, a group folds away, and a large list is drawn in pages', async () => {
    const many = Array.from({ length: 160 }, (_, i) => ({ id: `u${i}`, displayName: `Person ${i}`, status: 'offline' }));
    apiFetch.mockResolvedValue(response([{ id: 'alice', displayName: 'Alice', username: 'ally', status: 'online' }, ...many]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'big-server' } }));
    await view.findByText('Alice');
    // 150 offline rows at first, then the rest on request.
    expect(view.container.querySelectorAll('.member-row-offline')).toHaveLength(150);
    await fireEvent.click(view.getByText('Show 10 more members'));
    expect(view.container.querySelectorAll('.member-row-offline')).toHaveLength(160);
    // Folding a group hides its rows; its header says so.
    const offlineHeader = view.getByRole('button', { name: /Offline — 160/ });
    await fireEvent.click(offlineHeader);
    expect(offlineHeader.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelectorAll('.member-row-offline')).toHaveLength(0);
    // Search matches the user name too, and says when nothing matches.
    const search = view.getByLabelText('Search members') as HTMLInputElement;
    await fireEvent.input(search, { target: { value: 'ALLY' } });
    expect(view.queryByText('Alice')).not.toBeNull();
    expect(view.queryByRole('button', { name: /Offline/ })).toBeNull();
    await fireEvent.input(search, { target: { value: 'nobody here' } });
    expect(view.getByText('No member matches this search.')).toBeTruthy();
  });

  it('D11-07-07: on-line members stand under the highest role set apart for them, groups fold, and nothing malformed is set apart', async () => {
    const callbacks = new Map<string, (data: unknown) => void>();
    registry.socket = { on: vi.fn((name: string, fn: (data: unknown) => void) => { callbacks.set(name, fn); }), off: vi.fn() } as unknown as (...args: unknown[]) => unknown;
    apiFetch.mockResolvedValue(response([
      { id: 'ana', displayName: 'Ana', status: 'online', listGroup: { id: 'staff', name: 'Staff', color: '#ff0000', position: 30 } },
      { id: 'ben', displayName: 'Ben', status: 'idle', listGroup: { id: 'helpers', name: 'Helpers', color: '#00ff00', position: 20 } },
      { id: 'cem', displayName: 'Cem', status: 'online', listGroup: { id: 'helpers', name: 'Helpers', color: '#00ff00', position: 20 } },
      { id: 'dia', displayName: 'Dia', status: 'online' },
      { id: 'eli', displayName: 'Eli', status: 'online', listGroup: { id: 'x', name: '   ', color: 'url(javascript:alert(1))' } },
      { id: 'fay', displayName: 'Fay', status: 'online', listGroup: { id: 'evil', name: 'Evil', color: 'red; background:url(x)', position: 99 } },
      { id: 'gus', displayName: 'Gus', status: 'offline', listGroup: { id: 'staff', name: 'Staff', color: '#ff0000', position: 30 } },
      { id: 'hal', displayName: 'Hal', status: 'online', listGroup: { id: 5, name: 'Number' } },
      { id: 'ivy', displayName: 'Ivy', status: 'online', listGroup: { id: 'b', name: 'Beta', color: 7, position: 'high' } },
      { id: 'jon', displayName: 'Jon', status: 'online', listGroup: { id: 'a', name: 'Alpha' } },
    ]));
    const view = render(MemberListPanel);
    document.dispatchEvent(new CustomEvent('bridge:load-members', { detail: { serverId: 'groups-server' } }));
    await view.findByText('Ana');
    const heads = [...view.container.querySelectorAll('.member-cat')].map((el) => el.textContent?.replace(/[▸▾]/g, '').trim());
    // Highest role first; who is off line is never set apart; a nameless group sets nobody apart.
    // A group with no place stands below the others, and two at one place go by name.
    expect(heads).toEqual(['Evil — 1', 'Staff — 1', 'Helpers — 2', 'Alpha — 1', 'Beta — 1', 'Online — 3', 'Offline — 1']);
    expect(view.container.querySelector('[data-group="role:b"] .member-cat-dot')).toBeNull();
    // A colour that is not a plain hex colour is never written into the page.
    const evil = view.container.querySelector('[data-group="role:evil"]')!;
    expect(evil.querySelector('.member-cat-dot')).toBeNull();
    expect(view.container.querySelector('[data-group="role:staff"] .member-cat-dot')?.getAttribute('style')).toContain('rgb(255, 0, 0)');
    // A role group folds like any other.
    const helpers = view.getByRole('button', { name: /Helpers — 2/ });
    await fireEvent.click(helpers);
    expect(helpers.getAttribute('aria-expanded')).toBe('false');
    expect(view.queryByText('Ben')).toBeNull();
    expect(view.queryByText('Cem')).toBeNull();
    // Search narrows the groups too.
    await fireEvent.input(view.getByLabelText('Search members'), { target: { value: 'ana' } });
    expect([...view.container.querySelectorAll('.member-cat')].map((el) => el.getAttribute('data-group'))).toEqual(['role:staff']);
    await fireEvent.input(view.getByLabelText('Search members'), { target: { value: '' } });
    // Going off line moves a member out of their role group.
    callbacks.get('user:status')!({ userId: 'ana', status: 'offline' });
    await waitFor(() => expect(view.queryByRole('button', { name: /Staff/ })).toBeNull());
    expect(view.getByRole('button', { name: /Offline — 2/ })).toBeTruthy();
  });

  it('D11-05-09: the member list stays folded on this device, beside the conversation', async () => {
    const { isFolded, setFolded } = await import('../js/core/layout/panel-widths.ts');
    localStorage.clear();
    apiFetch.mockResolvedValue(response([]));
    const first = render(MemberListPanel);
    registry.toggleMemberList();
    expect(document.getElementById('member-list')!.classList.contains('is-collapsed')).toBe(true);
    expect(isFolded('members')).toBe(true);
    first.unmount();
    // A new page: the list comes back folded and its button says so.
    document.getElementById('member-list')!.classList.remove('is-collapsed');
    document.getElementById('btn-members')!.setAttribute('aria-expanded', 'true');
    const second = render(MemberListPanel);
    expect(document.getElementById('member-list')!.classList.contains('is-collapsed')).toBe(true);
    expect(document.getElementById('btn-members')!.getAttribute('aria-expanded')).toBe('false');
    registry.toggleMemberList();
    expect(isFolded('members')).toBe(false);
    second.unmount();
    // Where the list is a drawer, a kept fold is not put back.
    setFolded('members', true);
    document.getElementById('member-list')!.classList.remove('is-collapsed');
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false }) as MediaQueryList));
    render(MemberListPanel);
    expect(document.getElementById('member-list')!.classList.contains('is-collapsed')).toBe(false);
    vi.unstubAllGlobals();
    localStorage.clear();
  });
});
