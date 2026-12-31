// A person's own notes (D10-11-02, D10-12-01/03): only theirs, linked by [[title]], tagged, with versions, and never
// written over unseen from another of their devices.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import NotesPanel from '../js/core/workspace/NotesPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { dropPageDraft, keepPageDraft, readPageDraft } from '../js/core/local-first/page-drafts.ts';
import { dropCachedNote, readCachedNote, readNoteList } from '../js/core/local-first/note-cache.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';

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
const IDEAS = { id: 'n1', title: 'Ideas', body: 'go to [[Trip]] and [[Later]]', tags: ['plans'], version: 2, updatedAt: 5 };
const TRIP = { id: 'n2', title: 'Trip', body: 'pack', tags: [], version: 1, updatedAt: 4 };

const open = async () => { render(NotesPanel); await tick(); BridgeRegistry.call('openNotes'); await waitFor(() => expect(sent.length).toBeGreaterThan(0)); await tick(); };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);

describe('NotesPanel', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    confirm.mockClear(); confirm.mockResolvedValue(true);
    sent = [];
    replies = {
      'GET ': [200, { notes: [IDEAS, TRIP] }],
      'GET /n1': [200, IDEAS],
      'GET /n2': [200, TRIP],
      'GET /n1/backlinks': [200, { notes: [] }],
      'GET /n2/backlinks': [200, { notes: [{ id: 'n1', title: 'Ideas', tags: [], version: 2, updatedAt: 5 }] }],
    };
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url.replace('/api/notes', '')}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ what, body });
      const reply = replies[what] ?? [500, {}];
      const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(async () => {
    cleanup();
    await dropPageDraft('me', 'personal-notes');
    for (const id of ['n1', 'n2']) await dropCachedNote('me', id);
    for (const key of ['getMe', 'apiFetch']) BridgeRegistry.unregister(key);
  });

  it('lists the notes, opens one with its links, and a link to one not written yet starts it', async () => {
    await open();
    expect(screen.getByText('only you can see these')).toBeTruthy();
    expect(await screen.findByText(/#plans/)).toBeTruthy();
    await press(/^Ideas/);
    await press('Trip');
    const back = await screen.findByRole('heading', { name: 'Pages that link here' });
    expect(back).toBeTruthy();
    await press('Ideas');
    await press('Later');
    expect((await screen.findByLabelText('Title') as HTMLInputElement).value).toBe('Later');
  });

  it('a tag shows the notes that carry it, and words search them', async () => {
    replies['GET ?tag=plans'] = [200, { notes: [IDEAS] }];
    replies['GET ?q=pack'] = [200, { notes: [] }];
    await open(); await press(/^Ideas/);
    await press('#plans');
    await waitFor(() => expect(asked('GET ?tag=plans')).toHaveLength(1));
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'pack' } });
    await press('Search');
    expect(await screen.findByText('Nothing found.')).toBeTruthy();
  });

  it('writes a new note with its tags', async () => {
    replies['POST '] = (body) => [201, { id: 'n3', version: 1, updatedAt: 9, ...body }];
    await open(); await press('New note');
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('title');
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'Books' } });
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'read [[Trip]]' } });
    await fireEvent.input(screen.getByLabelText('Tags'), { target: { value: 'Reading, #later' } });
    await press('Save');
    await waitFor(() => expect(asked('POST ').map((s) => s.body)).toEqual([{ title: 'Books', body: 'read [[Trip]]', tags: ['reading', 'later'] }]));
    expect(await screen.findByRole('heading', { name: 'Books' })).toBeTruthy();
  });

  it('when another device was faster nothing is lost: theirs is shown, and mine goes over it only when I say so', async () => {
    replies['PUT /n1'] = (body) => (body.version === 2 ? [409, { code: 'CHANGED', current: { ...IDEAS, body: 'theirs', version: 3 } }] : [200, { ...IDEAS, ...body, version: 4 }]);
    await open(); await press(/^Ideas/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'mine' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('another of your devices');
    expect(screen.getByText('theirs')).toBeTruthy();
    await press('Save mine');
    await waitFor(() => expect(asked('PUT /n1').map((s) => s.body)).toEqual([
      { title: 'Ideas', body: 'mine', version: 2 }, { title: 'Ideas', body: 'mine', version: 3 }]));
  });

  it('can take theirs instead', async () => {
    replies['PUT /n1'] = [409, { code: 'CHANGED', current: { ...IDEAS, body: 'theirs', version: 3 } }];
    await open(); await press(/^Ideas/); await press('Edit');
    await fireEvent.input(screen.getByLabelText('Text'), { target: { value: 'mine' } });
    await press('Save');
    await press('Drop mine');
    expect(await screen.findByText('theirs')).toBeTruthy();
    expect(screen.queryByLabelText('Text')).toBeNull();
  });

  it.each([['TITLE_TAKEN', 409, 'already have a note'], ['FULL', 409, 'no room'], ['', 404, 'gone'], ['', 429, ''], ['', 0, ''], ['', 500, 'did not work']])(
    'says why a note was not saved: %s %s', async (code, status, words) => {
      replies['POST '] = [status, { code }];
      await open(); await press('New note');
      await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'X' } });
      await press('Save');
      expect((await screen.findByRole('alert')).textContent).toContain(words);
    });

  it('what is being written is kept on this device, and comes back', async () => {
    await open(); await press('New note');
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'Half' } });
    await waitFor(async () => expect((await readPageDraft('me', 'personal-notes'))?.title).toBe('Half'));
    cleanup();
    await open();
    expect((await screen.findByLabelText('Title') as HTMLInputElement).value).toBe('Half');
  });

  it('a draft written back to how it was is not kept', async () => {
    await keepPageDraft('me', '', 'personal-notes', { id: null, title: 'x', body: '', version: 0, was: 'x\n' });
    await open();
    await fireEvent.input(await screen.findByLabelText('Title'), { target: { value: 'x' } });
    await waitFor(async () => expect(await readPageDraft('me', 'personal-notes')).toBeNull(), { timeout: 2000 });
  });

  it('nothing written is thrown away without a question', async () => {
    await open(); await press('New note');
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'Half' } });
    confirm.mockResolvedValue(false);
    await press('Close');
    expect(screen.getByRole('dialog')).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(2);
    confirm.mockResolvedValue(true);
    await press('Cancel');
    expect(await screen.findByRole('button', { name: 'New note' })).toBeTruthy();
    await press('Close');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('brings back an earlier version into the editor, and deletes only after a question', async () => {
    replies['GET /n1/versions'] = [200, { versions: [{ version: 1, title: 'Ideas', savedAt: 3 }] }];
    replies['GET /n1/versions/1'] = [200, { version: 1, title: 'Old ideas', body: 'old body' }];
    replies['DELETE /n1'] = [204, {}];
    await open(); await press(/^Ideas/);
    await press('Earlier versions');
    await press('Earlier versions');
    expect(screen.queryByRole('button', { name: 'Edit this version' })).toBeNull();
    await press('Earlier versions');
    await press('Edit this version');
    expect((await screen.findByLabelText('Text') as HTMLTextAreaElement).value).toBe('old body');
    await press('Cancel');
    expect(await screen.findByRole('heading', { name: 'Ideas' })).toBeTruthy();
    confirm.mockResolvedValueOnce(false);
    await press('Delete');
    expect(asked('DELETE /n1')).toHaveLength(0);
    await press('Delete');
    await waitFor(() => expect(asked('DELETE /n1')).toHaveLength(1));
    expect(await screen.findByRole('button', { name: 'New note' })).toBeTruthy();
  });

  it('a note that is gone, versions or a delete that fail say so', async () => {
    replies['GET /n1'] = [404, {}];
    await open(); await press(/^Ideas/);
    expect((await screen.findByRole('alert')).textContent).toContain('gone');
    replies['GET /n1'] = [200, IDEAS];
    replies['GET /n1/versions'] = [500, {}];
    await press(/^Ideas/);
    await press('Earlier versions');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
    replies['GET /n1/versions'] = [200, { versions: [{ version: 1, title: 'Ideas', savedAt: 3 }] }];
    await press('Earlier versions');
    await press('Edit this version');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
    await press('Delete');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('draws the map of notes and opens one from it; a map that fails says so', async () => {
    replies['GET /graph'] = [200, { nodes: [{ id: 'n1', title: 'Ideas', tags: [] }, { id: 'n2', title: 'Trip', tags: [] }], edges: [{ from: 'n1', to: 'n2' }], missing: [] }];
    await open();
    await press('Link map');
    const svg = await waitFor(() => { const e = document.querySelector('svg'); expect(e).toBeTruthy(); return e as unknown as HTMLElement; });
    await fireEvent.keyDown(within(svg).getByRole('button', { name: 'Trip' }), { key: ' ' });
    expect(await screen.findByText('pack')).toBeTruthy();
    await press('← My notes');
    await press('Link map');
    await press('Link map');
    replies['GET /graph'] = [500, {}];
    await press('Link map');
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('says when there are no notes, and hears nothing for someone else', async () => {
    replies['GET '] = [200, { notes: [] }];
    await open();
    expect(await screen.findByText('No notes yet.')).toBeTruthy();
    replies['GET '] = [500, {}];
    await fireEvent.submit(screen.getByRole('search'));
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
    // The person changed: what is asked now goes nowhere.
    BridgeRegistry.register('getMe', () => ({ _id: 'other' }));
    const before = sent.length;
    await fireEvent.submit(screen.getByRole('search'));
    expect(sent.length).toBe(before);
  });

  it('closes when the session ends, and gives focus back otherwise', async () => {
    const opener = document.createElement('button'); document.body.append(opener); opener.focus();
    await open();
    BridgeRegistry.call('closeNotes');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
    BridgeRegistry.call('openNotes');
    expect(await screen.findByRole('dialog')).toBeTruthy();
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await fireEvent.click(document.body);
    opener.remove();
  });

  it('a server that is away reads as offline, an unreadable answer as a failure, and one save goes at a time', async () => {
    let let_go: (r: Response) => void = () => undefined;
    replies['POST '] = [503, {}];
    await open(); await press('New note');
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'X' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).not.toContain('did not work');
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      sent.push({ what: `${init?.method ?? 'GET'} ${url.replace('/api/notes', '')}`, body: init?.body });
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { let_go = resolve; });
      return { ok: false, status: 500, json: async () => { throw new Error('not json'); } } as unknown as Response;
    }) as never);
    await press('Save');
    await press('Saving…').catch(() => undefined);
    expect(asked('POST ')).toHaveLength(2);
    // Written away while it was being saved: what comes back is not put anywhere.
    await press('Cancel');
    let_go({ ok: true, status: 201, json: async () => ({ id: 'n9', title: 'X', body: '', tags: [], version: 1, updatedAt: 1 }) } as Response);
    await tick();
    expect(screen.queryByRole('heading', { name: 'X' })).toBeNull();
    await fireEvent.submit(screen.getByRole('search'));
    expect((await screen.findByRole('alert')).textContent).toContain('did not work');
  });

  it('a draft kept without tags is saved with none, and an empty title is still asked about', async () => {
    replies['POST '] = (body) => [201, { id: 'n3', version: 1, updatedAt: 9, title: 'K', body: '', tags: [], ...body }];
    await keepPageDraft('me', '', 'personal-notes', { id: null, title: '', body: 'kept text', version: 0, was: '\n' });
    await open();
    expect((await screen.findByLabelText('Text') as HTMLTextAreaElement).value).toBe('kept text');
    confirm.mockResolvedValue(false);
    await press('Close');
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'New note' }));
    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'K' } });
    await press('Save');
    await waitFor(() => expect(asked('POST ')[0]?.body).toEqual({ title: 'K', body: 'kept text', tags: [] }));
  });

  it('knows the person by either id, and closing what is closed does nothing', async () => {
    BridgeRegistry.register('getMe', () => ({ id: 'me' }));
    await open();
    expect(await screen.findByText(/#plans/)).toBeTruthy();
    BridgeRegistry.call('closeNotes'); BridgeRegistry.call('closeNotes');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    BridgeRegistry.unregister('getMe');
    const before = sent.length;
    BridgeRegistry.call('openNotes');
    await tick();
    expect(sent.length).toBe(before);
  });

  it('shortens a long title on the map and answers only Enter and Space', async () => {
    replies['GET /graph'] = [200, { nodes: [{ id: 'n1', title: 'A very long title for a note', tags: [] }, { id: 'n2', title: 'Trip', tags: [] }], edges: [{ from: 'n1', to: 'n2' }], missing: [{ from: 'n2', title: 'Soon' }] }];
    await open();
    await press('Link map');
    const svg = await waitFor(() => { const e = document.querySelector('svg'); expect(e).toBeTruthy(); return e as unknown as HTMLElement; });
    expect(svg.textContent).toContain('A very long title…');
    await fireEvent.keyDown(within(svg).getByRole('button', { name: 'Trip' }), { key: 'a' });
    expect(asked('GET /n2')).toHaveLength(0);
    expect(screen.getByText(/Trip → Soon/)).toBeTruthy();
  });

  it('a click outside the panel closes it', async () => {
    await open();
    const overlay = screen.getByRole('presentation');
    await fireEvent.click(overlay);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('without a connection shows the list and a note as they were last read here, and says when (D10-12-10)', async () => {
    await open();
    await press(/^Ideas/);
    await screen.findByRole('heading', { name: 'Ideas' });
    await waitFor(async () => expect((await readCachedNote('me', 'n1'))?.note.body).toBe(IDEAS.body));
    expect((await readNoteList('me'))!.list.map((n) => n.id)).toEqual(['n1', 'n2']);
    cleanup();
    // No connection now: every question goes unanswered.
    for (const key of Object.keys(replies)) replies[key] = [503, {}];
    await open();
    expect(await screen.findByTestId('notes-kept')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await press(/^Ideas/);
    expect(await screen.findByRole('heading', { name: 'Ideas' })).toBeTruthy();
    expect(screen.getByTestId('note-kept').textContent).toMatch(/No connection: as it was read on/);
  });

  it('a note the server says is gone, or that was deleted, is not kept', async () => {
    await open();
    await press(/^Trip/);
    await screen.findByRole('heading', { name: 'Trip' });
    await waitFor(async () => expect(await readCachedNote('me', 'n2')).not.toBeNull());
    replies['DELETE /n2'] = [200, { ok: true }];
    replies['GET '] = [200, { notes: [IDEAS] }];
    await press('Delete');
    await waitFor(async () => expect(await readCachedNote('me', 'n2')).toBeNull());
    expect((await readNoteList('me'))!.list.map((n) => n.id)).not.toContain('n2');
  });
});
