// client/tests/feedback-card.test.ts — the feedback card (server/routes/feedback.ts, directive 43).
// The test setup runs in Turkish, the default language, so the texts below are the Turkish ones.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import FeedbackCard from '../js/core/settings/FeedbackCard.svelte';

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async () => { for (let i = 0; i < 5; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const $ = <T extends Element>(sel: string) => document.querySelector(sel) as T;

let instance: ReturnType<typeof mount> | null = null;
let mine: unknown[] = [];
beforeEach(async () => {
  apiFetch.mockReset();
  mine = [];
  apiFetch.mockImplementation(async (url: string) => (url === '/api/feedback/mine' ? answer(200, { items: mine }) : answer(500, {})));
  instance = mount(FeedbackCard, { target: document.body });
  await settle();
});
const sent = () => apiFetch.mock.calls.filter((c) => c[0] === '/api/feedback');
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

function respond(res: Response) {
  const base = apiFetch.getMockImplementation()!;
  apiFetch.mockImplementationOnce(async (url: string, init?: RequestInit) => (url === '/api/feedback' ? res : base(url, init)));
}
async function write(text: string) {
  const area = $<HTMLTextAreaElement>('#feedback-text');
  area.value = text;
  area.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}
async function send() {
  $<HTMLFormElement>('.feedback-form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await settle();
}
const sentBody = () => JSON.parse(sent()[0][1].body as string);

describe('FeedbackCard', () => {
  it('shows the diagnostics before they are sent, and they hold no identifier', () => {
    const diag = $('[data-testid="feedback-diagnostics"]');
    expect(diag.textContent).toMatch(/web|desktop/);
    expect(diag.textContent).not.toMatch(/Mozilla|@|\d{6,}/);
  });

  it('sends kind, text and the shown diagnostics, with no account unless answering is allowed', async () => {
    respond(answer(201, { id: 'f1', removed: {} }));
    await write('the call drops');
    await send();
    const body = sentBody();
    expect(body).toMatchObject({ kind: 'problem', area: null, text: 'the call drops', mayAnswer: false });
    expect(Object.keys(body.diagnostics).sort()).toEqual(expect.arrayContaining(['connection', 'locale', 'platform', 'screen', 'theme']));
    expect($('[data-testid="feedback-card"]').textContent).toMatch(/Teşekkürler, gönderildi\./);
    expect($<HTMLTextAreaElement>('#feedback-text').value).toBe('');
  });

  it('leaves the diagnostics out when the person unticks them', async () => {
    respond(answer(201, { id: 'f1', removed: {} }));
    const box = document.querySelectorAll<HTMLInputElement>('.feedback-check input')[0];
    box.click();
    await settle();
    expect(document.querySelector('[data-testid="feedback-diagnostics"]')).toBeNull();
    await write('x');
    await send();
    expect(sentBody().diagnostics).toBeNull();
  });

  it('says how many personal details were taken out, and what went wrong when it fails', async () => {
    respond(answer(201, { id: 'f1', removed: { email: 1, token: 1 } }));
    await write('ada@example.com');
    await send();
    expect($('[data-testid="feedback-card"]').textContent).toMatch(/Önce 2 kişisel bilgi çıkarıldı/);
    respond(answer(429, {}));
    await write('again');
    await send();
    expect($('[data-testid="feedback-card"]').textContent).toMatch(/çok geri bildirim gönderdiniz/);
  });

  it('sends nothing without text', async () => {
    await send();
    expect(sent()).toHaveLength(0);
    expect($('[data-testid="feedback-card"]').textContent).toMatch(/Önce birkaç kelime yazın/);
  });

  it('shows the person their requests with support answers, marks a new answer seen, and sends an answer back', async () => {
    if (instance) void unmount(instance);
    document.body.innerHTML = '';
    mine = [{ id: 't1', kind: 'problem', body: 'voice drops', createdAt: 1, closedAt: null, unread: true,
      replies: [{ id: 'r1', fromSupport: true, body: 'Which network?', createdAt: 2 }] }];
    instance = mount(FeedbackCard, { target: document.body });
    await settle();
    const list = $('[data-testid="feedback-tickets"]');
    expect(list.textContent).toMatch(/voice drops/);
    expect(list.textContent).toMatch(/Yeni yanıt/);
    $<HTMLButtonElement>('.feedback-ticket').click();
    await settle();
    expect(apiFetch.mock.calls.some((c) => c[0] === '/api/feedback/t1/seen')).toBe(true);
    expect(list.textContent).toMatch(/Destek Which network\?/);
    const box = $<HTMLTextAreaElement>('#feedback-answer-t1');
    box.value = 'home wifi';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    $<HTMLFormElement>('.feedback-answer').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    const call = apiFetch.mock.calls.find((c) => c[0] === '/api/feedback/t1/replies');
    expect(JSON.parse(call![1].body)).toEqual({ text: 'home wifi' });
  });
});
