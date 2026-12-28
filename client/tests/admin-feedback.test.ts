// client/tests/admin-feedback.test.ts — the support inbox (server/routes/feedback.ts, directive 44).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';
import AdminFeedback from '../js/admin/AdminFeedback.svelte';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async () => { for (let i = 0; i < 6; i++) { await Promise.resolve(); await tick(); } flushSync(); };
let instance: ReturnType<typeof mount> | null = null;
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

const ITEMS = [
  { _id: 'a', kind: 'problem', area: 'voice', body: 'voice drops', diagnostics: { platform: 'web' }, createdAt: 1, closedAt: null, mayAnswer: true },
  { _id: 'b', kind: 'idea', area: null, body: 'anon idea', diagnostics: null, createdAt: 2, closedAt: null, mayAnswer: false },
];

async function open(request: ReturnType<typeof vi.fn>) {
  instance = mount(AdminFeedback, { target: document.body, props: { request, notify: vi.fn(), guard: async (run: () => Promise<void>) => { await run(); } } });
  await settle();
}

describe('AdminFeedback', () => {
  it('lists open feedback, answers the one that may be answered, and closes it', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/feedback?')) return json(200, { items: ITEMS });
      if (path === '/feedback/a') return json(200, { replies: [] });
      if (path === '/feedback/a/replies') return json(201, { id: 'r1' });
      if (path === '/feedback/a/close') return json(200, { ok: true });
      return json(404, { init });
    });
    await open(request);
    const buttons = document.querySelectorAll<HTMLButtonElement>('.feedback-item');
    expect(buttons).toHaveLength(2);
    buttons[0].click();
    await settle();
    expect(document.querySelector('.feedback-diag')?.textContent).toMatch(/platform\s*web/);
    const box = document.querySelector<HTMLTextAreaElement>('#adm-feedback-a')!;
    box.value = 'Which network?';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    document.querySelector<HTMLFormElement>('.feedback-reply')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    const sent = request.mock.calls.find((c) => c[0] === '/feedback/a/replies');
    expect(JSON.parse(String(sent![1]!.body))).toEqual({ text: 'Which network?' });
    await settle();
    document.querySelector<HTMLButtonElement>('.btn-secondary')!.click();
    await settle();
    expect(request.mock.calls.some((c) => c[0] === '/feedback/a/close')).toBe(true);
  });

  it('offers no answer box for feedback sent without an answer allowed', async () => {
    const request = vi.fn(async (path: string) => (path.startsWith('/feedback?') ? json(200, { items: ITEMS }) : json(200, { replies: [] })));
    await open(request);
    document.querySelectorAll<HTMLButtonElement>('.feedback-item')[1].click();
    await settle();
    expect(document.querySelector('.feedback-reply')).toBeNull();
    expect(document.body.textContent).toMatch(/yanıt istemedi/);
  });

  it('shows closed ones when asked, names every kind, and says when nothing is open', async () => {
    const closedItems = [
      { _id: 'c', kind: 'praise', area: 'games', body: 'great', diagnostics: null, createdAt: 3, closedAt: 9, mayAnswer: true },
    ];
    const request = vi.fn(async (path: string) => {
      if (path === '/feedback?limit=100') return json(200, { items: [] });
      if (path === '/feedback?limit=100&closed=true') return json(200, { items: closedItems });
      if (path === '/feedback/c') return json(200, { replies: [{ _id: 'r', fromSupport: true, body: 'thanks' }, { _id: 's', fromSupport: false, body: 'ok' }] });
      return json(404, {});
    });
    await open(request);
    expect(document.body.textContent).toMatch(/Açık geri bildirim yok/);
    const box = document.querySelector<HTMLInputElement>('.feedback-closed input')!;
    box.click();
    await settle();
    expect(request.mock.calls.some((c) => c[0] === '/feedback?limit=100&closed=true')).toBe(true);
    const item = document.querySelector<HTMLButtonElement>('.feedback-item')!;
    expect(item.textContent).toMatch(/games/);
    item.click();
    await settle();
    expect(document.querySelector('.feedback-thread')!.textContent).toMatch(/Destek\s*thanks.*Kişi\s*ok/s);
    item.click();
    await settle();
    expect(document.querySelector('.feedback-thread')).toBeNull();
  });

  it('a refusal of the server is left to the guard, and an empty answer is not sent', async () => {
    const guarded: unknown[] = [];
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/feedback?')) return json(200, { items: ITEMS });
      if (path === '/feedback/a') return json(500, {});
      if (path === '/feedback/a/replies') return json(500, {});
      if (path === '/feedback/a/close') return json(404, {});
      return json(500, {});
    });
    instance = mount(AdminFeedback, { target: document.body, props: { request, notify: vi.fn(), guard: async (run: () => Promise<void>) => { try { await run(); } catch (err) { guarded.push(err); } } } });
    await settle();
    document.querySelectorAll<HTMLButtonElement>('.feedback-item')[0]!.click();
    await settle();
    document.querySelector<HTMLFormElement>('.feedback-reply')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(request.mock.calls.some((c) => c[0] === '/feedback/a/replies')).toBe(false);
    const box = document.querySelector<HTMLTextAreaElement>('#adm-feedback-a')!;
    box.value = 'hello'; box.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    document.querySelector<HTMLFormElement>('.feedback-reply')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    document.querySelector<HTMLButtonElement>('.btn-secondary')!.click();
    await settle();
    expect(guarded.map((e) => (e as Error).message)).toEqual(['500', '500']);
    // A 404 on closing means someone else closed it: the list is read again.
    expect(request.mock.calls.filter((c) => String(c[0]).startsWith('/feedback?')).length).toBe(2);
  });
});
