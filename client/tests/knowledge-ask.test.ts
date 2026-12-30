// A question to the pages of a community (D10-13-12): the answer with the pages it names, the pages alone when there is
// no answer and why, a page of this channel opens, one of another channel is only shown, and refusals are said.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ChannelPagesPanel from '../js/core/ChannelPagesPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
// The real fetch helper registers itself when it is first loaded. A part loaded lazily during a test could load it then
// and replace the test's own; loading it here first keeps the test's in place.
import '../js/core/api-fetch.ts';
import { dropPageDraft } from '../js/core/local-first/page-drafts.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { answerParts, askNote, askRefusal } from '../js/core/workspace/ask.ts';

vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: vi.fn(async () => true) }));
vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

const PAGE = { id: 'p1', title: 'Rules', body: 'be kind', version: 1, updatedAt: 5, createdBy: 'me', tags: [] };
const HERE = { n: 1, pageId: 'p1', channelId: 'c/1', channelName: 'general', title: 'Rules', snippet: 'be kind', sent: true };
const THERE = { n: 2, pageId: 'p9', channelId: 'c2', channelName: 'events', title: 'Game night', snippet: 'on Fridays', sent: true };
let replies: Record<string, [number, unknown]>;
let sent: Array<{ what: string; body: unknown }>;
let server: string | undefined;

const open = async () => { render(ChannelPagesPanel); await tick(); BridgeRegistry.call('openChannelPages'); await waitFor(() => expect(sent.length).toBeGreaterThan(0)); await tick(); };
const askIt = async (question: string) => {
  await fireEvent.click(await screen.findByRole('button', { name: 'Ask the pages' }));
  await fireEvent.input(await screen.findByLabelText('Your question'), { target: { value: question } });
  await fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
};

describe('the parts of an answer', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  it('page numbers are cut out of the text, a number for a page not given stays text', () => {
    expect(answerParts('Read [1], then [2]. Not [3].', 2)).toEqual([{ text: 'Read ' }, { n: 1 }, { text: ', then ' }, { n: 2 }, { text: '. Not [3].' }]);
    expect(answerParts('[1]', 1)).toEqual([{ n: 1 }]);
    expect(answerParts('none', 0)).toEqual([{ text: 'none' }]);
  });
  it('without an answer the note says why', () => {
    const one = [HERE];
    expect(askNote({ answer: null, sources: [] })).toBe('No page fits your question.');
    expect(askNote({ answer: null, aiDisabledForServer: true, sources: one })).toMatch(/off in this community/);
    expect(askNote({ answer: null, degraded: true, sources: one })).toMatch(/No answer could be had/);
    expect(askNote({ answer: null, aiOff: true, sources: one })).toMatch(/^AI is off;/);
    expect(askRefusal(400)).toBe('A question is 3 to 300 characters long.');
    expect(askRefusal(403)).toMatch(/could not be asked/);
  });
});

describe('ChannelPagesPanel: asking the pages', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; server = 's1';
    replies = { 'GET pages': [200, { pages: [PAGE], may: { write: true, moderate: false } }], 'GET pages/p1': [200, PAGE], 'GET pages/p1/backlinks': [200, { pages: [] }] };
    BridgeRegistry.register('getMe', () => ({ _id: 'me' }));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c/1', name: 'general', serverId: server }));
    BridgeRegistry.register('getCurrentServerMembers', () => []);
    BridgeRegistry.register('toast', vi.fn());
    BridgeRegistry.register('socket', { on: vi.fn(), off: vi.fn() } as never);
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url.replace('/api/channels/c%2F1/', '').replace('/api/', '/')}`;
      sent.push({ what, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const [status, answer] = replies[what] ?? [500, {}];
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(async () => {
    cleanup();
    await dropPageDraft('me', 'c/1');
    for (const key of ['getMe', 'getCurrentChannel', 'getCurrentServerMembers', 'toast', 'socket', 'apiFetch']) BridgeRegistry.unregister(key);
  });

  it('shows the answer and the pages it rests on; a page here opens, one elsewhere is only shown', async () => {
    replies['POST /servers/s1/workspace/ask'] = [200, { answer: 'Be kind [1] and come on Fridays [2].', provider: 'openai', cited: [1, 2], sources: [HERE, THERE] }];
    await open();
    await askIt('  What are the rules?  ');
    const answer = await screen.findByTestId('ka-answer');
    expect(answer.textContent).toBe('Be kind [1] and come on Fridays [2].');
    expect(answer.querySelectorAll('sup')).toHaveLength(2);
    expect(sent.find((s) => s.what === 'POST /servers/s1/workspace/ask')!.body).toEqual({ question: 'What are the rules?' });
    expect(screen.getByText('These pages were sent to the AI provider for the answer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Game night/ })).toBeNull();
    expect(screen.getByText(/#events · on Fridays/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /^Rules#general/ }));
    await waitFor(() => expect(sent.some((s) => s.what === 'GET pages/p1')).toBe(true));
  });

  it('without AI: the pages and why there is no answer, and nothing said to be sent', async () => {
    replies['POST /servers/s1/workspace/ask'] = [200, { answer: null, provider: null, aiOff: true, sources: [{ ...HERE, sent: false }] }];
    await open();
    await askIt('rules');
    expect((await screen.findByTestId('ka-note')).textContent).toMatch(/^AI is off;/);
    expect(screen.queryByText(/were sent to the AI provider/)).toBeNull();
  });

  const PREVIEW = { purpose: 'pages-question', provider: 'openai', chars: 40, digest: 'a'.repeat(32),
    parts: [{ label: 'pages', text: '[1] Rules (#general) be kind' }, { label: 'question', text: 'Question: What are the rules?' }] };

  it('shows what would be sent and sends nothing until the person says yes to it (D10-13-05, D10-13-07)', async () => {
    BridgeRegistry.register('getAiAssistanceEnabled', () => true);
    replies['POST /servers/s1/workspace/ask'] = [200, { answer: null, provider: null, sources: [{ ...HERE, sent: false }], preview: PREVIEW }];
    await open();
    await askIt('What are the rules?');
    const preview = await screen.findByTestId('ai-preview');
    expect(preview.textContent).toContain('For an answer, 40 characters would be sent to openai.');
    expect(screen.getAllByTestId('ai-preview-part').map((p) => p.textContent)).toEqual(['[1] Rules (#general) be kind', 'Question: What are the rules?']);
    expect([...preview.querySelectorAll('h5')].map((h) => h.textContent)).toEqual(['Pages', 'Question']);
    expect(screen.queryByText(/were sent to the AI provider/)).toBeNull();
    const asks = () => sent.filter((s) => s.what === 'POST /servers/s1/workspace/ask');
    expect(asks()).toHaveLength(1);
    expect(asks()[0]!.body).toEqual({ question: 'What are the rules?' });

    replies['POST /servers/s1/workspace/ask'] = [200, { answer: 'Be kind [1].', provider: 'openai', cited: [1], sources: [HERE] }];
    await fireEvent.click(screen.getByTestId('ai-preview-send'));
    expect((await screen.findByTestId('ka-answer')).textContent).toBe('Be kind [1].');
    expect(asks()[1]!.body).toEqual({ question: 'What are the rules?', consent: 'a'.repeat(32) });
    expect(screen.queryByTestId('ai-preview')).toBeNull();
    BridgeRegistry.unregister('getAiAssistanceEnabled');
  });

  it('a yes that comes back with a new preview says nothing was sent; "Don\'t send" sends nothing', async () => {
    BridgeRegistry.register('getAiAssistanceEnabled', () => true);
    replies['POST /servers/s1/workspace/ask'] = [200, { answer: null, provider: null, sources: [{ ...HERE, sent: false }], preview: PREVIEW }];
    await open();
    await askIt('What are the rules?');
    await fireEvent.click(await screen.findByTestId('ai-preview-send'));
    expect(await screen.findByText(/Something changed in the meantime, so nothing was sent/)).toBeTruthy();
    await fireEvent.click(screen.getByTestId('ai-preview-cancel'));
    expect(screen.queryByTestId('ai-preview')).toBeNull();
    expect(sent.filter((s) => s.what === 'POST /servers/s1/workspace/ask')).toHaveLength(2);
    BridgeRegistry.unregister('getAiAssistanceEnabled');
  });

  it('with the person\'s own AI switch off, no preview is offered and the pages are shown', async () => {
    BridgeRegistry.register('getAiAssistanceEnabled', () => false);
    replies['POST /servers/s1/workspace/ask'] = [200, { answer: null, provider: null, sources: [{ ...HERE, sent: false }], preview: PREVIEW }];
    await open();
    await askIt('What are the rules?');
    expect((await screen.findByTestId('ka-note')).textContent).toMatch(/turned AI assistance off/);
    expect(screen.queryByTestId('ai-preview')).toBeNull();
    expect(screen.getByText(/#general · be kind/)).toBeTruthy();
    BridgeRegistry.unregister('getAiAssistanceEnabled');
  });

  it('a preview that is not well formed is not shown', async () => {
    const { previewIn } = await import('../js/core/ai/ai-preview.ts');
    expect(previewIn({ preview: PREVIEW })).toMatchObject({ digest: 'a'.repeat(32), chars: 40 });
    expect(previewIn({ preview: { ...PREVIEW, digest: 'x' } })).toBeNull();
    expect(previewIn({ preview: { ...PREVIEW, parts: [{ label: 'secret', text: 'x' }] } })).toBeNull();
    expect(previewIn({ preview: { ...PREVIEW, parts: 'x' } })).toBeNull();
    expect(previewIn({})).toBeNull();
    expect(previewIn(null)).toBeNull();
  });

  it('a question too short is not sent, and a refusal is said', async () => {
    replies['POST /servers/s1/workspace/ask'] = [403, { error: 'no' }];
    await open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Ask the pages' }));
    await fireEvent.input(await screen.findByLabelText('Your question'), { target: { value: 'ab' } });
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Your question'), { target: { value: 'the rules' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be asked/);
  });

  it('a broken line is said, and an answer that cannot be read is said the same way and shows nothing', async () => {
    const real = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch')!;
    let mode: 'down' | 'garbled' = 'down';
    BridgeRegistry.unregister('apiFetch');
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/workspace/ask')) return real(url, init);
      if (mode === 'down') throw new TypeError('offline');
      return { ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } } as unknown as Response;
    }) as never);
    await open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Ask the pages' }));
    await fireEvent.input(await screen.findByLabelText('Your question'), { target: { value: 'the rules' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect((await screen.findByRole('alert')).textContent).toBe(askRefusal(0));
    mode = 'garbled';
    await fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await tick();
    expect((await screen.findByRole('alert')).textContent).toBe(askRefusal(0));
    expect(screen.queryByRole('button', { name: /send/i })).toBeNull();
    expect(screen.queryByText('Sources')).toBeNull();
  });

  it('is not offered outside a community', async () => {
    server = undefined;
    await open();
    expect(screen.queryByRole('button', { name: 'Ask the pages' })).toBeNull();
  });
});
