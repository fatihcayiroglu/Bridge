// Notes, wiki and tasks of a channel: what is offered, what is sent, and what happens when somebody else was faster.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ChannelPagesPanel from '../js/core/ChannelPagesPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { dropPageDraft, readPageDraft } from '../js/core/local-first/page-drafts.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

// jsdom has no IndexedDB: the same encrypted store over memory that outlives its handles (the browser tests use the real one).
vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply)>;
let sent: Array<{ what: string; body: unknown }>;
let heard: Record<string, (payload: unknown) => void>;
const PAGE = { id: 'p1', title: 'Rules', body: '# Be kind\nsee [[Plan]] and [[Nothing yet]] **always**', version: 2, updatedAt: 5, createdBy: 'me' };
const TASK = { id: 't1', title: 'sweep', done: false, assigneeId: null, dueAt: null, version: 1, createdBy: 'other' };
const MAY = { write: true, moderate: false };

const open = async () => { render(ChannelPagesPanel); await tick(); BridgeRegistry.call('openChannelPages'); await waitFor(() => expect(sent.length).toBeGreaterThan(0)); await tick(); };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

describe('ChannelPagesPanel', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); });
  beforeEach(() => {
    confirm.mockClear(); confirm.mockResolvedValue(true);
    sent = []; heard = {};
    replies = {
      'GET pages': [200, { pages: [PAGE, { id: 'p2', title: 'Plan', version: 1, updatedAt: 4 }], may: MAY }],
      'GET tasks': [200, { tasks: [TASK], may: MAY }],
      'GET pages/p1': [200, PAGE],
      'GET pages/p2': [200, { ...PAGE, id: 'p2', title: 'Plan', body: 'first this', version: 1, createdBy: 'other' }],
    };
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c/1', name: 'general' }));
    BridgeRegistry.register('getCurrentServerMembers', () => [{ userId: 'u2', displayName: 'Ben' }]);
    BridgeRegistry.register('toast', vi.fn());
    BridgeRegistry.register('socket', { on: (event: string, fn: (p: unknown) => void) => { heard[event] = fn; }, off: vi.fn() } as never);
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url.replace('/api/channels/c%2F1/', '')}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ what, body });
      const reply = replies[what] ?? [500, {}];
      const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(async () => {
    cleanup();
    await dropPageDraft('me', 'c/1');
    for (const key of ['getMe', 'getCurrentChannel', 'getCurrentServerMembers', 'toast', 'socket', 'apiFetch']) BridgeRegistry.unregister(key);
  });

  it('shows a page with its headings and its ways to other pages, also to one that is not there yet', async () => {
    await open();
    await press(/^Rules/);
    expect(await screen.findByRole('heading', { name: 'Be kind' })).toBeTruthy();
    expect(screen.getByText('always').tagName).toBe('STRONG');
    await press('Plan');
    expect(await screen.findByText('first this')).toBeTruthy();
    // Of somebody else, and one may not moderate: nothing to delete.
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    await press('← Pages'); await press(/^Rules/);
    await press('Nothing yet');
    expect((await screen.findByLabelText('Title') as HTMLInputElement).value).toBe('Nothing yet');
  });

  it('when somebody else was faster nothing is lost: theirs is shown, and mine is saved over it only when I say so', async () => {
    replies['PUT pages/p1'] = (body) => (body.version === 2 ? [409, { code: 'CHANGED', current: { ...PAGE, body: 'theirs', version: 3 } }] : [200, { ...PAGE, ...body, version: 4 }]);
    await open(); await press(/^Rules/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'mine' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('What you wrote is still here');
    expect(screen.getByText('theirs')).toBeTruthy();
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('mine');
    await press('Save mine');
    await waitFor(() => expect(sent.filter((s) => s.what === 'PUT pages/p1').map((s) => s.body)).toEqual([
      { title: 'Rules', body: 'mine', version: 2 }, { title: 'Rules', body: 'mine', version: 3 }]));
    expect(await screen.findByText('mine')).toBeTruthy();
  });

  it('what is written is not thrown away without a question', async () => {
    await open(); await press('New page');
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'Half' } });
    confirm.mockResolvedValue(false);
    await press('Close');
    await press('Tasks');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Half');
    confirm.mockResolvedValue(true);
    await press('Close');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([['TITLE_TAKEN', 409, 'already a page with this title'], ['FULL', 409, 'no room'], ['CHANNEL_ENCRYPTED', 409, 'encrypted'], ['AUTOMOD_BLOCKED', 422, 'rules of this community'], ['', 500, 'did not work']])(
    'says why a page was not saved: %s', async (code, status, words) => {
      replies['POST pages'] = [status, { code }];
      await open(); await press('New page');
      await press('Save');
      expect((await screen.findByRole('alert')).textContent).toContain('needs a title');
      await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'x' } });
      await press('Save');
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(words));
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('x');
    });

  it('an earlier version comes back into the editor, made from what is there now', async () => {
    replies['GET pages/p1/versions'] = [200, { versions: [{ version: 1, title: 'Old', savedAt: 1 }] }];
    replies['GET pages/p1/versions/1'] = [200, { title: 'Old', body: 'as it was' }];
    replies['PUT pages/p1'] = (body) => [200, { ...PAGE, ...body, version: 3 }];
    await open(); await press(/^Rules/); await press('Earlier versions'); await press('Edit this version');
    expect((await screen.findByLabelText('Text') as HTMLTextAreaElement).value).toBe('as it was');
    await press('Save');
    await waitFor(() => expect(sent.find((s) => s.what === 'PUT pages/p1')?.body).toEqual({ title: 'Old', body: 'as it was', version: 2 }));
  });

  it('tasks are added, given to somebody, dated and done; a refusal brings back what is true', async () => {
    replies['POST tasks'] = [201, TASK];
    replies['PATCH tasks/t1'] = (body) => ('done' in body ? [409, { code: 'CHANGED', current: TASK }] : [200, { ...TASK, ...body }]);
    await open(); await press('Tasks');
    const [add] = await screen.findAllByLabelText('What is to be done?');
    await fireEvent.input(add!, { target: { value: ' mop ' } });
    await press('Add');
    await waitFor(() => expect(sent).toContainEqual({ what: 'POST tasks', body: { title: 'mop' } }));
    await fireEvent.change(screen.getByLabelText('Who does it'), { target: { value: 'u2' } });
    await fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2027-01-02' } });
    await waitFor(() => expect(sent.filter((s) => s.what === 'PATCH tasks/t1').map((s) => s.body)).toEqual([
      { assigneeId: 'u2', version: 1 }, { dueAt: new Date('2027-01-02T23:59:00').getTime(), version: 1 }]));
    const box = screen.getByRole('checkbox', { name: 'sweep' }) as HTMLInputElement;
    await fireEvent.click(box);
    expect((await screen.findByRole('alert')).textContent).toContain('changed in the meantime');
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'sweep' }) as HTMLInputElement).checked).toBe(false));
  });

  it('who may only read is offered nothing to write', async () => {
    replies['GET pages'] = [200, { pages: [PAGE], may: { write: false, moderate: false } }];
    replies['GET tasks'] = [200, { tasks: [TASK], may: { write: false, moderate: false } }];
    await open();
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    await press(/^Rules/); await screen.findByRole('heading', { name: 'Rules' });
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Nothing yet' }) as HTMLButtonElement).disabled).toBe(true);
    await press('Tasks');
    expect((await screen.findByRole('checkbox', { name: 'sweep' }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });

  it('a change of somebody else shows by itself, but not in another channel and not over what I write', async () => {
    await open(); await press(/^Rules/); await screen.findByRole('heading', { name: 'Rules' });
    const before = sent.length;
    heard['channel:pages']!({ channelId: 'another', kind: 'page', id: 'p1' });
    expect(sent.length).toBe(before);
    replies['GET pages/p1'] = [200, { ...PAGE, body: 'news', version: 3 }];
    heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'p1' });
    expect(await screen.findByText('news')).toBeTruthy();
    await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'mine' } });
    heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'p1' });
    await tick();
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('mine');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('what is being written survives the window, on this device only and for this person only', async () => {
    await open(); await press(/^Rules/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'half a thought' } });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(async () => expect((await readPageDraft('me', 'c/1'))?.body).toBe('half a thought'));
    expect(sent.some((s) => JSON.stringify(s).includes('half a thought'))).toBe(false);
    expect(JSON.stringify({ ...localStorage })).not.toContain('half a thought');
    cleanup();
    BridgeRegistry.register('getMe', () => ({ _id: 'somebody else' }));
    await open(); await tick();
    expect(await readPageDraft('somebody else', 'c/1')).toBeNull();
    expect(screen.queryByLabelText('Text')).toBeNull();
    cleanup();
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    await open();
    expect((await screen.findByLabelText('Text') as HTMLTextAreaElement).value).toBe('half a thought');
    // Made from the version it began with.
    replies['PUT pages/p1'] = (body) => [200, { ...PAGE, ...body, version: 3 }];
    await press('Save');
    await waitFor(() => expect(sent.find((s) => s.what === 'PUT pages/p1')?.body).toEqual({ title: 'Rules', body: 'half a thought', version: 2 }));
    await waitFor(async () => expect(await readPageDraft('me', 'c/1')).toBeNull());
  });

  it('without a connection the words wait and are sent once it is back; what others did meanwhile is asked for', async () => {
    // What `apiFetch` answers without a connection.
    replies['PUT pages/p1'] = [503, { error: 'offline' }];
    await open(); await press(/^Rules/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'written on a train' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('when the connection returns');
    // The first try had arrived; only its answer was lost.
    replies['PUT pages/p1'] = (body) => [409, { code: 'CHANGED', current: { ...PAGE, ...body, version: 3 } }];
    heard.connect!(undefined);
    expect(await screen.findByText('written on a train')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText('Text')).toBeNull();
    replies['GET pages/p1'] = [200, { ...PAGE, body: 'news', version: 4 }];
    heard.connect!(undefined);
    expect(await screen.findByText('news')).toBeTruthy();
  });

  it('what is typed while a page is being saved goes on from there', async () => {
    await open(); await press(/^Rules/); await press('Edit');
    const text = screen.getByLabelText('Text');
    await fireEvent.input(text, { target: { value: 'one' } });
    let answer: (() => void) | undefined;
    const real = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch')!;
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => { if (init?.method === 'PUT') await new Promise<void>((go) => { answer = go; }); return real(url, init); }) as never);
    replies['PUT pages/p1'] = (body) => [200, { ...PAGE, ...body, version: Number(body.version) + 1 }];
    await press('Save');
    await fireEvent.input(text, { target: { value: 'one, two' } });
    answer!();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('one, two');
    await press('Save'); await tick(); answer!();
    await waitFor(() => expect(sent.filter((s) => s.what === 'PUT pages/p1').map((s) => (s.body as { version: number }).version)).toEqual([2, 3]));
  });

  it('who may no longer see the channel sees nothing of it, but keeps their own words', async () => {
    await open(); await press(/^Rules/); await screen.findByRole('heading', { name: 'Be kind' });
    replies['GET pages'] = [403, {}]; replies['GET pages/p1'] = [403, {}];
    heard['permissions:updated']!({ serverId: 's1', channelId: 'another' });
    await tick(); await tick();
    expect(screen.getByRole('heading', { name: 'Be kind' })).toBeTruthy();
    heard['permissions:updated']!({ serverId: 's1', channelId: 'c/1' });
    await waitFor(() => expect(screen.queryByText('Be kind')).toBeNull());
    expect(screen.queryByRole('button', { name: /^Rules/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('an answer that comes late does not replace a newer one', async () => {
    await open();
    let late: (() => void) | undefined;
    const real = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch')!;
    let first = true;
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      if (first && url.endsWith('/pages')) { first = false; await new Promise<void>((go) => { late = go; }); return { ok: true, status: 200, json: async () => ({ pages: [], may: MAY }) } as Response; }
      return real(url, init);
    }) as never);
    heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'x' });
    heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'y' });
    await screen.findByRole('button', { name: /^Rules/ });
    late!(); await tick(); await tick();
    expect(screen.getByRole('button', { name: /^Rules/ })).toBeTruthy();
  });

  it('does not promise that a task is sent later, because it is not', async () => {
    replies['POST tasks'] = [503, { error: 'offline' }];
    await open(); await press('Tasks');
    await fireEvent.input(await screen.findByPlaceholderText('What is to be done?'), { target: { value: 'sweep' } });
    await press('Add');
    expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again in a moment.');
    expect((screen.getByPlaceholderText('What is to be done?') as HTMLTextAreaElement).value).toBe('sweep');
  });

  it('another language changes the words around, not what is being written', async () => {
    try {
      await open(); await press(/^Rules/); await press('Edit');
      await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'half a thought' } });
      await setLocale('de'); await tick();
      expect(screen.getByRole('button', { name: 'Speichern' })).toBeTruthy();
      expect(screen.getByDisplayValue('half a thought')).toBeTruthy();
      await press('Aufgaben');
      const field = await screen.findByDisplayValue('sweep', undefined, { timeout: 5000 });
      await fireEvent.input(field, { target: { value: 'sweep the yard' } });
      await setLocale('en'); await tick();
      expect(screen.getByDisplayValue('sweep the yard')).toBeTruthy();
    } finally { await setLocale('en'); }
  });

  it('a task that is half typed outlives a look at the settings, not another channel and not another person', async () => {
    await open(); await press('Tasks');
    const field = async () => await screen.findByPlaceholderText('What is to be done?') as HTMLInputElement;
    const again = async (as: string, channel: string) => {
      BridgeRegistry.call('closeChannelPages'); await tick();
      BridgeRegistry.register('getMe', () => ({ _id: as }));
      BridgeRegistry.register('getCurrentChannel', () => ({ _id: channel, name: 'general' }));
      replies[`GET /api/channels/${channel}/tasks`] = replies['GET tasks']!;
      BridgeRegistry.call('openChannelPages'); await tick();
    };
    await fireEvent.input(await field(), { target: { value: 'half' } });
    await again('me', 'c/1');
    expect((await field()).value).toBe('half');
    await again('me', 'c2');
    expect((await field()).value).toBe('');
    await fireEvent.input(await field(), { target: { value: 'half' } });
    await again('you', 'c2');
    expect((await field()).value).toBe('');
  });

  it('is gone when the person signs out', async () => {
    await open();
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
