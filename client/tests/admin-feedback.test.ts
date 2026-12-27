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
});
