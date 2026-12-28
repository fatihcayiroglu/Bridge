// client/tests/wellbeing-part.test.ts — Settings > Notifications > Wellbeing (D10-23).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import WellbeingPart from '../js/core/settings/tabs/WellbeingPart.svelte';
import { addMinute, dayKey, loadPriority, loadWellbeing, readUsage, saveWellbeing, DEFAULT_WELLBEING } from '../js/core/wellbeing/wellbeing-store.ts';

function answer(status: number, body: unknown) {
  const res = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as Response & { typed: () => Promise<unknown> };
  res.typed = async () => body;
  return res;
}
const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const NOW = new Date(2026, 11, 28, 12).getTime();
const sw = (label: RegExp) => [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find((b) => label.test(b.getAttribute('aria-label') ?? ''))!;

let instance: ReturnType<typeof mount> | null = null;
async function open() {
  instance = mount(WellbeingPart, { target: document.body, props: { now: () => NOW } });
  await settle();
}

beforeEach(() => { localStorage.clear(); apiFetch.mockReset(); });
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

describe('WellbeingPart', () => {
  it('chooses priority contacts among friends, fifty at most', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, [{ _id: 'ada', displayName: 'Ada' }, { id: 'ben', username: 'ben' }, { _id: '', username: 'x' }]));
    await open();
    expect(apiFetch).toHaveBeenCalledWith('/api/friends');
    const boxes = [...document.querySelectorAll<HTMLInputElement>('[data-testid="wellbeing-card"] input[type="checkbox"]')];
    expect(boxes.map((b) => b.parentElement!.textContent!.trim())).toEqual(['Ada', 'ben']);
    boxes[0].click();
    await settle();
    expect(loadPriority()).toEqual(['ada']);
    boxes[0].click();
    await settle();
    expect(loadPriority()).toEqual([]);
    localStorage.setItem('bridge_priority_contacts_v1', JSON.stringify(Array.from({ length: 50 }, (_, i) => `u${i}`)));
    void unmount(instance!);
    apiFetch.mockResolvedValueOnce(answer(200, [{ _id: 'ada', displayName: 'Ada' }]));
    await open();
    document.querySelector<HTMLInputElement>('[data-testid="wellbeing-card"] input[type="checkbox"]')!.click();
    await settle();
    expect(document.body.textContent).toMatch(/En fazla 50/);
  });

  it('says why there is no one to choose', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, []));
    await open();
    expect(document.body.textContent).toMatch(/önce arkadaş ekle/);
    void unmount(instance!);
    apiFetch.mockResolvedValueOnce(answer(500, {}));
    await open();
    expect(document.body.textContent).toMatch(/şu anda ulaşılamıyor/);
    void unmount(instance!);
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    await open();
    expect(document.body.textContent).toMatch(/şu anda ulaşılamıyor/);
    void unmount(instance!);
    apiFetch.mockResolvedValueOnce(answer(200, { not: 'a list' }));
    await open();
    expect(document.body.textContent).toMatch(/önce arkadaş ekle/);
  });

  it('turns the summary, usage figures and break reminders on and off, and deletes the figures', async () => {
    apiFetch.mockResolvedValue(answer(200, []));
    await open();
    sw(/Sessiz zaman bitince/).click();
    await settle();
    expect(loadWellbeing().summaries).toBe(false);
    sw(/Kullanım bilgilerim/).click();
    await settle();
    expect(loadWellbeing().usage).toBe(true);
    addMinute(NOW); addMinute(NOW);
    sw(/Ara hatırlatması/).click();
    await settle();
    const select = document.querySelector<HTMLSelectElement>('[data-testid="wellbeing-card"] select')!;
    select.value = '90';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(loadWellbeing()).toMatchObject({ breaks: true, breakMinutes: 90 });
    expect(document.querySelectorAll('.usage-days li')).toHaveLength(7);
    expect(document.querySelector('.usage-days li:last-child')!.textContent).toMatch(/0 sa 2 dk/);
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => /Kullanım bilgilerini sil/.test(b.textContent ?? ''))!.click();
    await settle();
    expect(readUsage()).toEqual({});
    expect(document.body.textContent).toMatch(/bu cihazdan silindi/);
    addMinute(NOW);
    sw(/Kullanım bilgilerim/).click();
    await settle();
    expect(readUsage()[dayKey(NOW)]).toBeUndefined();
    expect(document.querySelector('.usage-days')).toBeNull();
    saveWellbeing(DEFAULT_WELLBEING);
  });
});
