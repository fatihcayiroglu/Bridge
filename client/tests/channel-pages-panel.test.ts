// Notes, wiki and tasks of a channel: what is offered, what is sent, and what happens when somebody else was faster.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ChannelPagesPanel from '../js/core/ChannelPagesPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { dropPageDraft, readPageDraft } from '../js/core/local-first/page-drafts.ts';
import { dropChannelPages, readCachedPage } from '../js/core/local-first/page-cache.ts';
import { dropChannelTasks, readWaitingTasks } from '../js/core/local-first/task-wait.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { applyOp, docFromText, encodeDoc, localInsert, textOf, type CrdtOp } from '../js/core/workspace/page-crdt.ts';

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
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply | Promise<Reply>)>;
let sent: Array<{ what: string; body: unknown }>;
let heard: Record<string, (payload: unknown) => void>;
const PAGE = { id: 'p1', title: 'Rules', body: '# Be kind\nsee [[Plan]] and [[Nothing yet]] **always**', version: 2, updatedAt: 5, createdBy: 'me' };
const TASK = { id: 't1', title: 'sweep', done: false, assigneeId: null, dueAt: null, version: 1, createdBy: 'other' };
const MAY = { write: true, moderate: false };

const open = async () => { render(ChannelPagesPanel); await tick(); BridgeRegistry.call('openChannelPages'); await waitFor(() => expect(sent.length).toBeGreaterThan(0)); await tick(); };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
// Typing together sends a moment after the last key; meanwhile a module that loads late must not put the real
// `apiFetch` in place of the one of these tests.
const keepFakeFetch = () => {
  const register = BridgeRegistry.register.bind(BridgeRegistry);
  return vi.spyOn(BridgeRegistry, 'register').mockImplementation(((key: string, value: unknown) => (key === 'apiFetch' ? undefined : register(key as never, value as never))) as never);
};

describe('ChannelPagesPanel', () => {
  // The other language is read from disk once here: how long that takes is not what a test below is about.
  beforeAll(async () => { await localeReady; await setLocale('de'); await setLocale('en'); }, 60_000);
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
      const [status, answer] = typeof reply === 'function' ? await reply(body) : reply;
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(async () => {
    cleanup();
    await dropPageDraft('me', 'c/1');
    await dropChannelPages('me', 'c/1');
    await dropChannelTasks('me', 'c/1');
    await dropChannelPages('you', 'c/1');
    await dropChannelTasks('you', 'c/1');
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

  it('D10-19-07: a Markdown file opens as an unsaved page, and a page downloads as Markdown', async () => {
    replies['POST pages'] = (body) => [201, { ...PAGE, id: 'p9', ...body, version: 1 }];
    await open();
    await screen.findByRole('button', { name: 'Page from a file' });
    const input = document.querySelector<HTMLInputElement>('[data-testid="page-file"]')!;
    const clicked = vi.spyOn(input, 'click');
    await press('Page from a file');
    expect(clicked).toHaveBeenCalled();
    const choose = async (file: File) => { Object.defineProperty(input, 'files', { configurable: true, value: [file] }); await fireEvent.change(input); };
    await choose(new File(['x'], 'slides.pdf'));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Only Markdown (.md) or text (.txt) files can become a page.');
    await choose(new File(['---\ntags: [guide]\n---\n# Welcome\n\nHello **all**'], 'welcome.md'));
    expect((await screen.findByLabelText('Title') as HTMLInputElement).value).toBe('Welcome');
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('Hello **all**');
    expect(sent.some((x) => x.what.startsWith('POST'))).toBe(false);
    await press('Save');
    await waitFor(() => expect(sent.find((x) => x.what === 'POST pages')?.body).toEqual({ title: 'Welcome', body: 'Hello **all**', tags: ['guide'] }));

    cleanup(); await open(); await press(/^Rules/);
    const made: Blob[] = [];
    const url = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { made.push(b as Blob); return 'blob:x'; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { expect(this.download).toBe('rules.md'); });
    await press('Download as Markdown');
    expect(anchorClick).toHaveBeenCalled();
    expect(await made[0]!.text()).toBe(`# Rules\n\n${PAGE.body}\n`);
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:x'));
    url.mockRestore(); revoke.mockRestore(); anchorClick.mockRestore();
  });

  it('D10-19-07: a file too large, too long, empty or unreadable is refused with why', async () => {
    await open();
    await screen.findByRole('button', { name: 'Page from a file' });
    const input = document.querySelector<HTMLInputElement>('[data-testid="page-file"]')!;
    const choose = async (file: File) => { Object.defineProperty(input, 'files', { configurable: true, value: [file] }); await fireEvent.change(input); };
    await choose(new File(['x'.repeat(257 * 1024)], 'big.md'));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'The file can be at most 256 KB.');
    await choose(new File([`# T\n${'x'.repeat(50_001)}`], 'long.md'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The text of this file does not fit in a page (at most 50,000 characters).'));
    await choose(new File(['  '], '.md'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The file is empty.'));
    const broken = new File(['x'], 'a.md'); Object.defineProperty(broken, 'text', { value: () => Promise.reject(new Error('gone')) });
    await choose(broken);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The file could not be read.'));
    expect(screen.queryByLabelText('Title')).toBeNull();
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

  it('D10-11-11: a page that is there is typed together: what I type goes as I type, and what others type comes in', async () => {
    const kept = keepFakeFetch();
    // A small server with the shared text of the page.
    const shared = docFromText(PAGE.body, 'bridge-server');
    let seq = 0;
    const log: Array<{ seq: number; replica: string; ops: CrdtOp[] }> = [];
    replies['GET pages/p1/live'] = () => [200, { seq, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
    replies['POST pages/p1/changes'] = (body) => {
      for (const op of body.ops as CrdtOp[]) applyOp(shared, op);
      seq += 1; log.push({ seq, replica: String(body.replica), ops: body.ops as CrdtOp[] });
      return [200, { seq, version: 2 + seq, title: body.title ?? 'Rules', tags: [], missed: log.filter((c) => c.seq > Number(body.since) && c.seq < seq) }];
    };
    await open(); await press(/^Rules/); await press('Edit');
    expect(await screen.findByRole('button', { name: 'Done' })).toBeTruthy();
    expect(screen.getByTestId('page-live').textContent).toContain('Everything is saved');
    const area = screen.getByLabelText('Text') as HTMLTextAreaElement;
    await fireEvent.input(area, { target: { value: `${PAGE.body}!` } });
    await waitFor(() => expect(sent.filter((s) => s.what === 'POST pages/p1/changes')).toHaveLength(1));
    const first = sent.find((s) => s.what === 'POST pages/p1/changes')!.body as { replica: string; since: number };
    expect(first.since).toBe(0);
    expect(first.replica).toMatch(/^[A-Za-z0-9_-]{4,32}$/);
    expect(textOf(shared)).toBe(`${PAGE.body}!`);
    // Somebody else types at the start; the room says only that the page changed.
    const theirs = localInsert(shared, 'other1', 0, '>> ')!;
    seq += 1; log.push({ seq, replica: 'other1', ops: [theirs] });
    replies['GET pages/p1/changes?since=1'] = [200, { seq, changes: log.filter((c) => c.seq > 1), version: 4, title: 'Rules', tags: [] }];
    heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'p1', seq });
    await waitFor(() => expect(area.value).toBe(`>> ${PAGE.body}!`));
    // A new title goes with the text, and Done shows the page as it is now.
    replies['GET pages/p1'] = () => [200, { ...PAGE, title: 'House rules', body: textOf(shared), version: 2 + seq }];
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'House rules' } });
    await press('Done');
    await waitFor(() => expect(sent.filter((s) => s.what === 'POST pages/p1/changes').at(-1)!.body).toMatchObject({ title: 'House rules', ops: [] }));
    expect(await screen.findByRole('heading', { name: 'House rules' })).toBeTruthy();
    expect(sent.some((s) => s.what === 'PUT pages/p1')).toBe(false);
    kept.mockRestore();
  });

  it('D10-04-05: shows where the others are writing by line and tells them where my caret is', async () => {
    const kept = keepFakeFetch();
    const shared = docFromText('first line\nsecond line', 'bridge-server');
    replies['GET pages/p1/live'] = () => [200, { seq: 0, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
    replies['POST pages/p1/caret'] = [204, {}];
    await open(); await press(/^Rules/); await press('Edit');
    const area = await screen.findByLabelText('Text') as HTMLTextAreaElement;
    await waitFor(() => expect(area.value).toBe('first line\nsecond line'));
    // Bob's caret is after "sec"; a caret of another page or channel, and one of no one, is not shown.
    heard['channel:page-caret']!({ channelId: 'c/1', id: 'p1', userId: 'u2', name: 'Bob', replica: 'bobbob', at: ['bridge-server', 14] });
    heard['channel:page-caret']!({ channelId: 'c/1', id: 'p2', userId: 'u3', name: 'Cem', replica: 'cemcem', at: null });
    heard['channel:page-caret']!({ channelId: 'c/2', id: 'p1', userId: 'u3', name: 'Cem', replica: 'cemcem', at: null });
    const list = await screen.findByTestId('page-others');
    expect(list.getAttribute('aria-label')).toBe('Also writing here');
    expect(list.textContent).toBe('Bob: line 2, column 4');
    // My caret, moved to the end of the first line, is told once it rests.
    area.focus();
    area.setSelectionRange(10, 10);
    await fireEvent.click(area);
    await waitFor(() => expect(sent.filter((s) => s.what === 'POST pages/p1/caret')).toHaveLength(1), { timeout: 2000 });
    expect(sent.find((s) => s.what === 'POST pages/p1/caret')!.body).toMatchObject({ at: ['bridge-server', 10] });
    heard['channel:page-caret']!({ channelId: 'c/1', id: 'p1', userId: 'u2', name: 'Bob', replica: 'bobbob', gone: true });
    await waitFor(() => expect(screen.queryByTestId('page-others')).toBeNull());
    // Leaving the page says so.
    await press('Done');
    await waitFor(() => expect(sent.filter((s) => s.what === 'POST pages/p1/caret').at(-1)!.body).toMatchObject({ gone: true }));
    kept.mockRestore();
  });

  it('D10-11-11: what is typed while the shared text is still on its way is kept and sent on top of it', async () => {
    const kept = keepFakeFetch();
    const shared = docFromText(PAGE.body, 'bridge-server');
    let arrive: () => void = () => undefined;
    const later = new Promise<void>((done) => { arrive = done; });
    replies['GET pages/p1/live'] = async () => { await later; return [200, { seq: 0, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }]; };
    replies['POST pages/p1/changes'] = (body) => {
      for (const op of body.ops as CrdtOp[]) applyOp(shared, op);
      return [200, { seq: 1, version: 3, title: 'Rules', tags: [], missed: [] }];
    };
    await open(); await press(/^Rules/); await press('Edit');
    const area = screen.getByLabelText('Text') as HTMLTextAreaElement;
    await fireEvent.input(area, { target: { value: 'half a thought' } });
    arrive();
    await waitFor(() => expect(textOf(shared)).toBe('half a thought'));
    expect(area.value).toBe('half a thought');
    kept.mockRestore();
  });

  it('D10-11-11: Done says the words wait when the server gives no answer, and ends once they are taken', async () => {
    const kept = keepFakeFetch();
    const shared = docFromText(PAGE.body, 'bridge-server');
    replies['GET pages/p1/live'] = () => [200, { seq: 0, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
    let answer: () => void = () => undefined;
    const later = new Promise<void>((done) => { answer = done; });
    replies['POST pages/p1/changes'] = async (body) => {
      await later;
      for (const op of body.ops as CrdtOp[]) applyOp(shared, op);
      return [200, { seq: 1, version: 3, title: 'Rules', tags: [], missed: [] }];
    };
    await open(); await press(/^Rules/); await press('Edit');
    expect(await screen.findByRole('button', { name: 'Done' })).toBeTruthy();
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'on a slow train' } });
    await press('Done');
    expect((await screen.findByRole('alert', {}, { timeout: 6000 })).textContent).toBe('No internet connection. We’ll continue when the connection returns.');
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('on a slow train');
    replies['GET pages/p1'] = () => [200, { ...PAGE, body: 'on a slow train', version: 3 }];
    answer();
    await waitFor(() => expect(screen.queryByLabelText('Text')).toBeNull(), { timeout: 3000 });
    expect(textOf(shared)).toBe('on a slow train');
    kept.mockRestore();
  }, 15_000);

  it('D10-11-11: words the rules refuse go away while typing together, and the person is told', async () => {
    const kept = keepFakeFetch();
    const shared = docFromText(PAGE.body, 'bridge-server');
    replies['GET pages/p1/live'] = () => [200, { seq: 0, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
    replies['POST pages/p1/changes'] = [422, { code: 'AUTOMOD_BLOCKED' }];
    await open(); await press(/^Rules/); await press('Edit');
    await screen.findByRole('button', { name: 'Done' });
    const area = screen.getByLabelText('Text') as HTMLTextAreaElement;
    await fireEvent.input(area, { target: { value: 'something bad' } });
    expect((await screen.findByRole('alert')).textContent).toBeTruthy();
    await waitFor(() => expect(area.value).toBe(PAGE.body));
    kept.mockRestore();
  });

  it('D10-11-11: typing together says when the text is too long, there is no connection, the title is taken or the page is gone', async () => {
    const kept = keepFakeFetch();
    try {
      const shared = docFromText(PAGE.body, 'bridge-server');
      replies['GET pages/p1/live'] = () => [200, { seq: 0, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
      await open(); await press(/^Rules/); await press('Edit');
      await screen.findByRole('button', { name: 'Done' });
      const area = screen.getByLabelText('Text') as HTMLTextAreaElement;
      replies['POST pages/p1/changes'] = [413, { code: 'TOO_LONG' }];
      await fireEvent.input(area, { target: { value: `${PAGE.body} more` } });
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The page cannot be this long; the last words were not saved'));
      replies['POST pages/p1/changes'] = [503, {}];
      await fireEvent.input(area, { target: { value: `${PAGE.body} again` } });
      await waitFor(() => expect(screen.getByTestId('page-live').textContent).toContain('No connection; what you type is sent once it is back'));
      replies['POST pages/p1/changes'] = [409, { code: 'TITLE_TAKEN' }];
      await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'Taken' } });
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('There is already a page with this title.'));
      replies['POST pages/p1/changes'] = [404, {}];
      await fireEvent.input(area, { target: { value: `${PAGE.body} once more` } });
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This does not exist any more.'));
    } finally { kept.mockRestore(); }
  });

  it('D10-11-11: Done without a connection says the words wait and ends once it is back; a reload goes on writing, closing ends it', async () => {
    const kept = keepFakeFetch();
    try {
      const shared = docFromText(PAGE.body, 'bridge-server');
      let seq = 0;
      replies['GET pages/p1/live'] = () => [200, { seq, version: 2, title: 'Rules', tags: [], state: encodeDoc(shared), may: MAY }];
      const answer = (body: Record<string, unknown>): Reply => {
        for (const op of body.ops as CrdtOp[]) applyOp(shared, op);
        seq += 1;
        return [200, { seq, version: 2 + seq, title: 'Rules', tags: [], missed: [] }];
      };
      await open(); await press(/^Rules/); await press('Edit');
      await screen.findByRole('button', { name: 'Done' });
      let area = screen.getByLabelText('Text') as HTMLTextAreaElement;
      // Sent as it is typed, and kept here as a page being written: a reload goes on writing it.
      replies['POST pages/p1/changes'] = answer;
      await fireEvent.input(area, { target: { value: 'half a thought' } });
      await waitFor(() => expect(textOf(shared)).toBe('half a thought'));
      await waitFor(async () => expect((await readPageDraft('me', 'c/1'))?.body).toBe('half a thought'));
      cleanup();
      // Somebody else went on meanwhile: what is kept here has nothing of its own and takes their text.
      applyOp(shared, localInsert(shared, 'other1', textOf(shared).length, ', and more')!);
      seq += 1;
      await open();
      area = await screen.findByLabelText('Text') as HTMLTextAreaElement;
      await waitFor(() => expect(area.value).toBe('half a thought, and more'));
      expect(textOf(shared)).toBe('half a thought, and more');
      // No connection: Done says so, and the page closes by itself once there is one.
      replies['POST pages/p1/changes'] = [0, {}];
      await fireEvent.input(area, { target: { value: 'written on a train' } });
      await press('Done');
      expect((await screen.findByRole('alert')).textContent).toContain('when the connection returns');
      expect(area.value).toBe('written on a train');
      replies['POST pages/p1/changes'] = answer;
      replies['GET pages/p1'] = () => [200, { ...PAGE, body: textOf(shared), version: 2 + seq }];
      heard.connect!(undefined);
      expect(await screen.findByText('written on a train')).toBeTruthy();
      expect(screen.queryByLabelText('Text')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await waitFor(async () => expect(await readPageDraft('me', 'c/1')).toBeNull());
      // Closed for a look at the settings: opened again as being written, at the shared text; Cancel ends it.
      await press('Edit');
      await screen.findByRole('button', { name: 'Done' });
      await waitFor(() => expect(screen.getByTestId('page-live').textContent).toContain('Everything is saved'));
      await waitFor(async () => expect(await readPageDraft('me', 'c/1')).not.toBeNull());
      BridgeRegistry.call('closeChannelPages');
      await tick();
      BridgeRegistry.call('openChannelPages');
      area = await screen.findByLabelText('Text') as HTMLTextAreaElement;
      await waitFor(() => expect(area.value).toBe('written on a train'));
      await press('Cancel');
      await waitFor(async () => expect(await readPageDraft('me', 'c/1')).toBeNull());
    } finally { kept.mockRestore(); }
  });

  it('D10-11-10: without a connection the list and the pages read here before are shown as they were, and say so', async () => {
    await open(); await press(/^Rules/);
    expect(await screen.findByRole('heading', { name: 'Be kind' })).toBeTruthy();
    // The connection is gone: what the server says is that there is none.
    for (const key of Object.keys(replies)) replies[key] = [503, {}];
    cleanup();
    await open();
    expect((await screen.findByTestId('pages-kept')).textContent).toContain('No connection');
    await press(/^Rules/);
    expect(await screen.findByRole('heading', { name: 'Be kind' })).toBeTruthy();
    expect(screen.getByTestId('page-kept').textContent).toContain('No connection');
    await press('← Pages');
    // Never opened here: not there.
    await press(/^Plan/);
    expect(screen.queryByText('first this')).toBeNull();
    // Refused: nothing of the channel stays on this device.
    for (const key of Object.keys(replies)) replies[key] = [403, {}];
    cleanup(); await open();
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    for (const key of Object.keys(replies)) replies[key] = [503, {}];
    cleanup(); await open();
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByTestId('pages-kept')).toBeNull();
    expect(screen.queryByText('Rules')).toBeNull();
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

  it('a task added without a connection waits here and goes once there is one, once', async () => {
    replies['POST tasks'] = [503, { error: 'offline' }];
    await open(); await press('Tasks');
    await fireEvent.input(await screen.findByPlaceholderText('What is to be done?'), { target: { value: 'mop' } });
    await press('Add');
    expect((await screen.findByRole('alert')).textContent).toBe('No internet connection. We’ll continue when the connection returns.');
    expect((screen.getByPlaceholderText('What is to be done?') as HTMLTextAreaElement).value).toBe('');
    const waitingList = () => screen.queryByRole('list', { name: 'No internet connection. We’ll continue when the connection returns.' });
    await waitFor(() => expect(waitingList()?.textContent).toContain('mop'));
    const made = { id: 't2', title: 'mop', done: false, assigneeId: null, dueAt: null, version: 1, createdBy: 'me' };
    replies['POST tasks'] = [201, made];
    sent = [];
    heard['connect']!();
    await waitFor(() => expect(waitingList()).toBeNull());
    expect(sent.filter((s) => s.what === 'POST tasks')).toEqual([{ what: 'POST tasks', body: { title: 'mop' } }]);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    sent = [];
    heard['connect']!();
    await tick(); await tick();
    expect(sent.some((s) => s.what === 'POST tasks')).toBe(false);
  });

  it('a task an answer that never arrived already made is not made again', async () => {
    replies['POST tasks'] = [503, { error: 'offline' }];
    await open(); await press('Tasks');
    await fireEvent.input(await screen.findByPlaceholderText('What is to be done?'), { target: { value: 'mop' } });
    await press('Add');
    await screen.findByRole('alert');
    replies['GET tasks'] = [200, { tasks: [TASK, { ...TASK, id: 't9', title: 'mop', createdBy: 'me' }], may: MAY }];
    replies['POST tasks'] = [201, { ...TASK, id: 't10', title: 'mop', createdBy: 'me' }];
    sent = [];
    heard['connect']!();
    await waitFor(() => expect(sent.some((s) => s.what === 'GET tasks')).toBe(true));
    await tick(); await tick(); await tick();
    expect(sent.some((s) => s.what === 'POST tasks')).toBe(false);
  });

  it('a change made without a connection shows at once, and never overwrites a task changed meanwhile', async () => {
    replies['PATCH tasks/t1'] = [503, { error: 'offline' }];
    await open(); await press('Tasks');
    const box = await screen.findByRole('checkbox', { name: 'sweep' }) as HTMLInputElement;
    await fireEvent.click(box);
    expect((await screen.findByRole('alert')).textContent).toBe('No internet connection. We’ll continue when the connection returns.');
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'sweep' }) as HTMLInputElement).checked).toBe(true));
    replies['PATCH tasks/t1'] = [409, { code: 'CHANGED', current: { ...TASK, title: 'sweep', version: 2, done: false } }];
    sent = [];
    heard['connect']!();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This task was changed in the meantime. You see how it is now.'));
    expect(sent.filter((s) => s.what === 'PATCH tasks/t1')).toEqual([{ what: 'PATCH tasks/t1', body: { done: true, version: 1 } }]);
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

  it('does not show or cache a page from an earlier login on the same channel', async () => {
    let answer!: (reply: Reply) => void;
    replies['GET pages/p1'] = () => new Promise<Reply>((resolve) => { answer = resolve; });
    await open(); await press(/^Rules/);
    await waitFor(() => expect(answer).toBeDefined());
    document.dispatchEvent(new Event('bridge:auth-logout'));
    BridgeRegistry.register('getMe', () => ({ _id: 'you' }));
    BridgeRegistry.call('openChannelPages');
    await screen.findByRole('button', { name: /^Rules/ });
    answer([200, { ...PAGE, body: 'private former session' }]);
    await tick(); await tick(); await tick();
    expect(screen.queryByText('private former session')).toBeNull();
    expect(await readCachedPage('you', 'c/1', 'p1')).toBeNull();
    expect(screen.getByRole('button', { name: /^Rules/ })).toBeTruthy();
    await dropChannelPages('you', 'c/1');
  });

  it('does not enqueue an old login’s failed task in the next login', async () => {
    let answer!: (reply: Reply) => void;
    replies['POST tasks'] = () => new Promise<Reply>((resolve) => { answer = resolve; });
    await open(); await press('Tasks');
    await fireEvent.input(await screen.findByPlaceholderText('What is to be done?'), { target: { value: 'private old task' } });
    await press('Add');
    await waitFor(() => expect(answer).toBeDefined());
    document.dispatchEvent(new Event('bridge:auth-logout'));
    BridgeRegistry.register('getMe', () => ({ _id: 'you' }));
    BridgeRegistry.call('openChannelPages');
    await screen.findByRole('checkbox', { name: 'sweep' });
    answer([503, {}]);
    await tick(); await tick(); await tick();
    expect(await readWaitingTasks('you', 'c/1')).toEqual([]);
    expect(screen.queryByText('private old task')).toBeNull();
    await dropChannelTasks('you', 'c/1');
  });

  it('does not use a previous login’s delete confirmation in the next login', async () => {
    let answer!: (yes: boolean) => void;
    confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await open(); await press(/^Rules/); await press('Delete');
    await waitFor(() => expect(answer).toBeDefined());
    document.dispatchEvent(new Event('bridge:auth-logout'));
    BridgeRegistry.register('getMe', () => ({ _id: 'you' }));
    BridgeRegistry.call('openChannelPages');
    await screen.findByRole('button', { name: /^Rules/ });
    answer(true);
    await tick(); await tick(); await tick();
    expect(sent.some((x) => x.what.startsWith('DELETE'))).toBe(false);
  });

  it('is gone when the person signs out', async () => {
    await open();
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('writes every kind of formatting a message has, and leaves headings inside of code alone', async () => {
    replies['GET pages/p1'] = [200, { ...PAGE, body: '*slanted* __under__ ~~gone~~ `x = 1`\n> said\n\n```\n# no heading\n```\nhttps://example.org/a' }];
    await open(); await press(/^Rules/);
    expect((await screen.findByText('slanted')).tagName).toBe('EM');
    expect(screen.getByText('under').tagName).toBe('U');
    expect(screen.getByText('gone').tagName).toBe('S');
    expect(screen.getByText('x = 1').tagName).toBe('CODE');
    expect(screen.getByText('said').closest('blockquote')).toBeTruthy();
    expect(screen.getByText(/# no heading/).closest('pre')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'no heading' })).toBeNull();
    const link = screen.getByRole('link', { name: 'https://example.org/a' });
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('a page is deleted only after a yes, and stays on the screen when the server refuses', async () => {
    replies['DELETE pages/p1'] = [403, {}];
    await open(); await press(/^Rules/);
    confirm.mockResolvedValueOnce(false);
    await press('Delete');
    expect(sent.some((s) => s.what.startsWith('DELETE'))).toBe(false);
    await press('Delete');
    expect((await screen.findByRole('alert')).textContent).toContain('do not have permission');
    expect(screen.getByRole('heading', { name: 'Rules' })).toBeTruthy();
    replies['DELETE pages/p1'] = [200, {}];
    await press('Delete');
    expect(await screen.findByRole('button', { name: 'New page' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('who moderates deletes the task of somebody else; its keeper is named even when they are gone', async () => {
    replies['GET tasks'] = [200, { tasks: [{ ...TASK, assigneeId: 'gone', dueAt: 86_400_000 }], may: { write: true, moderate: true } }];
    replies['DELETE tasks/t1'] = [200, {}];
    replies['PATCH tasks/t1'] = (body) => [200, { ...TASK, ...body }];
    await open(); await press('Tasks');
    const who = await screen.findByLabelText('Who does it') as HTMLSelectElement;
    expect(who.selectedOptions[0]!.textContent).toBe('Somebody who is not here any more');
    const due = screen.getByLabelText('Due date') as HTMLInputElement;
    expect(due.classList.contains('late')).toBe(true);
    await fireEvent.change(who, { target: { value: '' } });
    await fireEvent.change(due, { target: { value: '' } });
    await waitFor(() => expect(sent.filter((s) => s.what === 'PATCH tasks/t1').map((s) => s.body)).toEqual([
      { assigneeId: null, version: 1 }, { dueAt: null, version: 1 }]));
    await press('Delete: sweep');
    await waitFor(() => expect(sent.some((s) => s.what === 'DELETE tasks/t1')).toBe(true));
  });

  it('a refused date, keeper or empty title goes back to what is true', async () => {
    replies['GET tasks'] = [200, { tasks: [{ ...TASK, assigneeId: 'u2', dueAt: new Date('2027-01-02T23:59:00').getTime() }], may: MAY }];
    replies['PATCH tasks/t1'] = [429, {}];
    await open(); await press('Tasks');
    const who = await screen.findByLabelText('Who does it') as HTMLSelectElement;
    await fireEvent.change(who, { target: { value: '' } });
    expect((await screen.findByRole('alert')).textContent).toContain('too quickly');
    expect(who.value).toBe('u2');
    const due = screen.getByLabelText('Due date') as HTMLInputElement;
    await fireEvent.change(due, { target: { value: '' } });
    await waitFor(() => expect(due.value).toBe('2027-01-02'));
    const before = sent.length;
    const title = screen.getByDisplayValue('sweep') as HTMLTextAreaElement;
    await fireEvent.input(title, { target: { value: '  ' } });
    await fireEvent.change(title);
    expect([title.value, sent.length]).toEqual(['sweep', before]);
  });

  it('a page that is gone says so and the list is read again; versions say why they do not come', async () => {
    replies['GET pages/p2'] = [404, {}];
    await open(); await press(/^Plan/);
    await waitFor(() => expect(sent.filter((s) => s.what === 'GET pages')).toHaveLength(2));
    await press(/^Rules/); await press('Earlier versions');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
    replies['GET pages/p1/versions'] = [200, { versions: [{ version: 1, title: 'Old', savedAt: 1 }] }];
    replies['GET pages/p1/versions/1'] = [404, {}];
    await press('Earlier versions'); await press('Edit this version');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('does not exist any more'));
    expect(screen.queryByLabelText('Text')).toBeNull();
    await press('Earlier versions');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit this version' })).toBeNull());
  });

  it('when what somebody may do here changes the server is asked again, not for another channel or community', async () => {
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c/1', name: 'general', serverId: 's1' }));
    await open(); await screen.findByRole('button', { name: 'New page' });
    const asked = () => sent.filter((s) => s.what === 'GET pages').length;
    const before = asked();
    heard['permissions:updated']!({ serverId: 's2' });
    heard['channel:access-revoked']!({ serverId: 's1', channelId: 'other' });
    expect(asked()).toBe(before);
    replies['GET pages'] = [200, { pages: [PAGE], may: { write: false, moderate: false } }];
    heard['role:revoked']!({ serverId: 's1' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'New page' })).toBeNull());
    heard['channel:access-revoked']!({ serverId: 's1', channelId: 'c/1' });
    heard['membership:revoked']!(null);
    expect(asked()).toBe(before + 3);
  });

  it('an open page is read again when the connection is back, and a closed window asks for nothing', async () => {
    await open(); await press(/^Rules/); await screen.findByRole('heading', { name: 'Rules' });
    replies['GET pages/p1'] = [200, { ...PAGE, body: 'written meanwhile', version: 3 }];
    window.dispatchEvent(new Event('online'));
    expect(await screen.findByText('written meanwhile')).toBeTruthy();
    // It went away again: what is on the screen stays.
    replies['GET pages/p1'] = [503, {}];
    heard.connect!(undefined);
    await waitFor(() => expect(sent.filter((s) => s.what === 'GET pages/p1')).toHaveLength(3));
    expect(screen.getByText('written meanwhile')).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const before = sent.length;
    heard.connect!(undefined); heard['channel:pages']!({ channelId: 'c/1', kind: 'page', id: 'p1' }); heard['role:granted']!(null);
    expect(sent.length).toBe(before);
  });

  it('without a channel it says so and stays closed; a click beside the window closes it', async () => {
    BridgeRegistry.register('getCurrentChannel', () => null);
    const toast = vi.fn();
    BridgeRegistry.register('toast', toast);
    render(ChannelPagesPanel); await tick();
    BridgeRegistry.call('openChannelPages'); await tick();
    expect(toast).toHaveBeenCalledWith('Choose a channel first.', 'error');
    expect(screen.queryByRole('dialog')).toBeNull();
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c/1' }));
    BridgeRegistry.call('openChannelPages');
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(dialog);
    expect(screen.queryByRole('dialog')).toBeTruthy();
    await fireEvent.click(dialog.parentElement!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('people are offered under the name they have here, and not without one', async () => {
    BridgeRegistry.register('getCurrentServerMembers', () => [
      { _id: 'a', nickname: 'Nick', displayName: 'Shown' }, { userId: 'b', username: 'plain' }, { userId: 'c' }, { displayName: 'nobody' }]);
    await open(); await press('Tasks');
    const who = await screen.findByLabelText('Who does it') as HTMLSelectElement;
    expect([...who.options].map((o) => [o.value, o.textContent])).toEqual([['', 'Nobody'], ['a', 'Nick'], ['b', 'plain']]);
  });
});
