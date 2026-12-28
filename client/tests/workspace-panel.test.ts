// Workspace and Knowledge in a channel (D10-11, D10-12): tags, the pages that link here, search here and in the whole
// community, the link map, the task board and the files of the community.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import ChannelPagesPanel from '../js/core/ChannelPagesPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { dropPageDraft } from '../js/core/local-first/page-drafts.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { parseTags, showTags } from '../js/core/workspace/tags.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));
vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply)>;
let sent: Array<{ what: string; body: unknown }>;
let server: string | undefined;
const PAGE = { id: 'p1', title: 'Rules', body: 'see [[Plan]]', version: 2, updatedAt: 5, createdBy: 'me', tags: ['guide'] };
const PLAN = { id: 'p2', title: 'Plan', body: 'first this', version: 1, updatedAt: 4, createdBy: 'me', tags: [] };
const MAY = { write: true, moderate: false };

const open = async () => { render(ChannelPagesPanel); await tick(); BridgeRegistry.call('openChannelPages'); await waitFor(() => expect(sent.length).toBeGreaterThan(0)); await tick(); };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);

describe('tags', () => {
  it('are kept as the server keeps them, and what cannot be one is said', () => {
    expect(parseTags('#Guide, rules  guide')).toEqual({ tags: ['guide', 'rules'], dropped: false });
    expect(parseTags('ok, no!, ' + 'x'.repeat(33)).dropped).toBe(true);
    expect(parseTags(Array.from({ length: 12 }, (_, i) => `t${i}`).join(',')).tags).toHaveLength(10);
    expect(parseTags('   ')).toEqual({ tags: [], dropped: false });
    expect(showTags(['a', 'b'])).toBe('a, b');
    expect(showTags(undefined)).toBe('');
  });
});

describe('ChannelPagesPanel: workspace', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    confirm.mockClear(); confirm.mockResolvedValue(true);
    sent = []; server = 's1';
    replies = {
      'GET pages': [200, { pages: [PAGE, PLAN], may: MAY }],
      'GET tasks': [200, { tasks: [
        { id: 't1', title: 'sweep', done: false, status: 'todo', assigneeId: null, dueAt: null, version: 1, createdBy: 'me' },
        { id: 't2', title: 'paint', done: false, status: 'doing', assigneeId: null, dueAt: null, version: 1, createdBy: 'me' },
        { id: 't3', title: 'old', done: true, assigneeId: null, dueAt: null, version: 1, createdBy: 'me' },
        { id: 't4', title: 'plain', done: false, assigneeId: null, dueAt: null, version: 1, createdBy: 'me' },
      ], may: MAY }],
      'GET pages/p1': [200, PAGE],
      'GET pages/p2': [200, PLAN],
      'GET pages/p1/backlinks': [200, { pages: [] }],
      'GET pages/p2/backlinks': [200, { pages: [{ id: 'p1', title: 'Rules', version: 2, updatedAt: 5 }] }],
    };
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c/1', name: 'general', serverId: server }));
    BridgeRegistry.register('getCurrentServerMembers', () => []);
    BridgeRegistry.register('toast', vi.fn());
    BridgeRegistry.register('socket', { on: vi.fn(), off: vi.fn() } as never);
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url.replace('/api/channels/c%2F1/', '').replace('/api/', '/')}`;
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

  it('shows the tags of a page and the pages that link to it; a tag finds the others', async () => {
    replies['GET pages/search?tag=guide'] = [200, { pages: [{ ...PAGE, snippet: 'see', channelId: 'c/1' }] }];
    await open();
    expect(await screen.findByText(/#guide/)).toBeTruthy();
    await press(/^Plan/);
    const back = await screen.findByRole('region', { name: 'Pages that link here' });
    await fireEvent.click(within(back).getByRole('button', { name: 'Rules' }));
    await press('#guide');
    await waitFor(() => expect(asked('GET pages/search?tag=guide')).toHaveLength(1));
    expect(await screen.findByRole('list', { name: 'Results' })).toBeTruthy();
  });

  it('searches this channel, or every channel of the community that may be read', async () => {
    replies['GET pages/search?q=kind'] = [200, { pages: [] }];
    replies['GET /servers/s1/workspace/search?q=kind'] = [200, { pages: [{ id: 'x', title: 'Elsewhere', version: 1, updatedAt: 1, snippet: 'be kind', channelId: 'c2', channelName: 'rules' }] }];
    await open();
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'kind' } });
    await press('Search');
    expect(await screen.findByText('Nothing found.')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('In all channels'));
    expect(await screen.findByText(/#rules · be kind/)).toBeTruthy();
    // A page of another channel is shown, not opened here.
    expect(screen.queryByRole('button', { name: /Elsewhere/ })).toBeNull();
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: '' } });
    expect(screen.queryByRole('list', { name: 'Results' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Rules/ })).toBeTruthy();
  });

  it('a search that fails says so, and an empty one asks nothing', async () => {
    await open();
    await press('Search');
    expect(asked('GET pages/search?q=')).toHaveLength(0);
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'x' } });
    await press('Search');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('draws the link map, and a page opens from it', async () => {
    replies['GET pages/graph'] = [200, { nodes: [{ id: 'p1', title: 'Rules', tags: [] }, { id: 'p2', title: 'Plan', tags: [] }, { id: 'p3', title: 'Alone', tags: [] }], edges: [{ from: 'p1', to: 'p2' }], missing: [{ from: 'p1', title: 'Later' }] }];
    await open();
    await press('Link map');
    expect(await screen.findByText('Rules → Plan')).toBeTruthy();
    expect(screen.getByText(/Later \(not written yet\)/)).toBeTruthy();
    const group = document.querySelector('svg') as unknown as HTMLElement;
    await fireEvent.keyDown(within(group).getByRole('button', { name: 'Plan' }), { key: 'Enter' });
    expect(await screen.findByText('first this')).toBeTruthy();
    await press('← Pages');
    await press('Link map');
    await fireEvent.click(within(await waitFor(() => { const svg = document.querySelector('svg'); expect(svg).toBeTruthy(); return svg as unknown as HTMLElement; })).getByRole('button', { name: 'Alone' }));
    await waitFor(() => expect(asked('GET pages/p3')).toHaveLength(1));
  });

  it('an empty map says how to link, and a map that fails says so', async () => {
    replies['GET pages/graph'] = [200, { nodes: [], edges: [], missing: [] }];
    await open();
    await press('Link map');
    expect(await screen.findByText(/No links yet/)).toBeTruthy();
    await press('Link map');
    replies['GET pages/graph'] = [500, {}];
    await press('Link map');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('a tag change is saved, and nothing is sent of the tags when they were left alone', async () => {
    replies['PUT pages/p1'] = (body) => [200, { ...PAGE, ...body, version: 3 }];
    replies['POST pages'] = (body) => [201, { ...PLAN, id: 'p9', ...body }];
    await open(); await press(/^Rules/); await press('Edit');
    expect((screen.getByLabelText('Tags') as HTMLInputElement).value).toBe('guide');
    await fireEvent.input(screen.getByLabelText('Tags'), { target: { value: 'guide, Rules, no!' } });
    expect(screen.getByText(/Up to 10 tags/)).toBeTruthy();
    await press('Save');
    await waitFor(() => expect(asked('PUT pages/p1').map((s) => s.body)).toEqual([{ title: 'Rules', body: 'see [[Plan]]', tags: ['guide', 'rules'], version: 2 }]));
    await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'changed' } });
    await press('Save');
    await waitFor(() => expect(asked('PUT pages/p1')[1]?.body).toEqual({ title: 'Rules', body: 'changed', version: 3 }));
  });

  it('a change of the tags alone is not thrown away without a question', async () => {
    await open(); await press(/^Rules/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Tags'), { target: { value: 'other' } });
    confirm.mockResolvedValue(false);
    await press('Close');
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('moves tasks across the board, and keeps the list as it was', async () => {
    // The server keeps what was moved: the list asked again after a move shows it where it went.
    const list = (replies['GET tasks'] as Reply)[1] as { tasks: Array<Record<string, unknown>> };
    const move = (id: string) => (body: Record<string, unknown>): Reply => {
      const one = list.tasks.find((x) => x.id === id)!;
      Object.assign(one, { status: body.status, done: body.status === 'done', version: (one.version as number) + 1 });
      return [200, { ...one }];
    };
    replies['PATCH tasks/t1'] = move('t1');
    replies['PATCH tasks/t2'] = move('t2');
    await open(); await press('Tasks');
    await press('Board');
    const todo = await screen.findByRole('region', { name: 'To do' });
    const doing = screen.getByRole('region', { name: 'In progress' });
    const done = screen.getByRole('region', { name: 'Done' });
    expect(within(done).getByText('old')).toBeTruthy();
    // A task from before the board had a column of its own: open is to do, finished is done.
    expect(within(todo).getByText('plain')).toBeTruthy();
    expect((within(todo).getByRole('button', { name: 'sweep' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(done).getByRole('button', { name: 'old' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(within(todo).getByRole('button', { name: 'sweep: In progress' }));
    await waitFor(() => expect(asked('PATCH tasks/t1').map((s) => s.body)).toEqual([{ status: 'doing', version: 1 }]));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'In progress' })).getByText('sweep')).toBeTruthy());
    await fireEvent.click(within(doing).getByRole('button', { name: 'paint: Done' }));
    await waitFor(() => expect(asked('PATCH tasks/t2')[0]?.body).toEqual({ status: 'done', version: 1 }));
    await fireEvent.click(within(screen.getByRole('region', { name: 'In progress' })).getByRole('button', { name: 'sweep: To do' }));
    await waitFor(() => expect(asked('PATCH tasks/t1')).toHaveLength(2));
    await press('Board');
    expect(screen.queryByRole('region', { name: 'To do' })).toBeNull();
  });

  it('lists the files of the community, newest first as they came', async () => {
    replies['GET /servers/s1/workspace/files'] = [200, { files: [{ messageId: 'm1', channelName: 'general', url: 'https://cdn.example/a.png', name: 'a.png', type: 'image/png', from: 'Ben', at: 10 }] }];
    await open();
    await press('Files');
    const link = await screen.findByRole('link', { name: /a\.png/ });
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toContain('#general · Ben');
  });

  it('says when no file was shared, and when the files could not be read', async () => {
    replies['GET /servers/s1/workspace/files'] = [200, { files: [] }];
    await open(); await press('Files');
    expect(await screen.findByText(/No files have been shared/)).toBeTruthy();
    await press('Pages'); replies['GET /servers/s1/workspace/files'] = [0, {}];
    await press('Files');
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('turning to all channels asks nothing while nothing is searched', async () => {
    await open();
    await fireEvent.click(screen.getByLabelText('In all channels'));
    expect(sent.filter((x) => x.what.includes('search'))).toHaveLength(0);
  });

  it('a draft kept from before tags is saved without touching them', async () => {
    const { keepPageDraft } = await import('../js/core/local-first/page-drafts.ts');
    await keepPageDraft('me', 's1', 'c/1', { id: 'p1', title: 'Rules', body: 'kept', version: 2, was: 'Rules\nsee [[Plan]]' });
    replies['PUT pages/p1'] = (body) => [200, { ...PAGE, ...body, version: 3 }];
    await open();
    expect((await screen.findByLabelText('Text') as HTMLTextAreaElement).value).toBe('kept');
    await press('Save');
    await waitFor(() => expect(asked('PUT pages/p1')[0]?.body).toEqual({ title: 'Rules', body: 'kept', version: 2 }));
  });

  it('files that come after the panel was closed are not shown', async () => {
    let let_go: (r: Reply) => void = () => undefined;
    replies['GET /servers/s1/workspace/files'] = () => [200, { files: [] }];
    const fetcher = BridgeRegistry.get<(u: string, i?: RequestInit) => Promise<Response>>('apiFetch')!;
    BridgeRegistry.register('apiFetch', ((url: string, init?: RequestInit) => url.endsWith('/workspace/files')
      ? new Promise<Response>((resolve) => { let_go = ([status, body]) => resolve({ ok: true, status, json: async () => body } as Response); })
      : fetcher(url, init)) as never);
    await open(); await press('Files');
    BridgeRegistry.call('closeChannelPages');
    let_go([200, { files: [{ messageId: 'm1', channelName: 'g', url: 'https://x/a', name: 'late.png', type: 'image/png', from: 'B', at: 1 }] }]);
    await tick();
    BridgeRegistry.call('openChannelPages');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.queryByText(/late\.png/)).toBeNull();
  });

  it('has no files tab outside a community', async () => {
    server = undefined;
    await open();
    expect(screen.queryByRole('button', { name: 'Files' })).toBeNull();
  });
});
