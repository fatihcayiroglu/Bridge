// client/tests/parental-controls.test.ts — the parental controls card (server/lib/guardians.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import ParentalControls from '../js/core/settings/ParentalControls.svelte';

function answer(status: number, body: unknown) {
  const res = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as Response & { typed: () => Promise<unknown> };
  res.typed = async () => body;
  return res;
}
const settle = async () => { for (let i = 0; i < 5; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const card = () => document.querySelector('[data-testid="parental-controls"]');
const PAT = { id: 'parent', username: 'pat', displayName: 'Pat' };
const TESS = { id: 'teen', username: 'tess', displayName: 'Tess' };
const link = (over: Record<string, unknown> = {}) => ({
  id: 'L1', role: 'teen', state: 'active', teen: TESS, guardian: PAT, locks: { dmFriends: true, suggestionsOff: true }, teenIsAdult: false, ...over,
});

let instance: ReturnType<typeof mount> | null = null;
async function open(props: Record<string, unknown>) {
  instance = mount(ParentalControls, { target: document.body, props });
  await settle();
}

beforeEach(() => apiFetch.mockReset());
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

describe('ParentalControls', () => {
  it('is not shown to an adult without links', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { links: [] }));
    await open({ ageBand: 'adult' });
    expect(card()).toBeNull();
  });

  it('a teen sees the guardian and the locks that hold, and the privacy page hears of the lock', async () => {
    const onLocks = vi.fn();
    apiFetch.mockResolvedValueOnce(answer(200, { links: [link()] }));
    await open({ ageBand: 'teen', onLocks });
    expect(card()?.textContent).toContain('Pat');
    expect(onLocks).toHaveBeenLastCalledWith({ dmFriends: true, suggestionsOff: true });
  });

  it('locks stop counting at 18 and for a link that has ended', async () => {
    const onLocks = vi.fn();
    apiFetch.mockResolvedValueOnce(answer(200, { links: [link({ teenIsAdult: true }), link({ id: 'L2', state: 'ended' })] }));
    await open({ ageBand: 'teen', onLocks });
    expect(onLocks).toHaveBeenLastCalledWith({ dmFriends: false, suggestionsOff: false });
  });

  it('a teen asks an adult by username and the list is read again', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { links: [] }));
    await open({ ageBand: 'teen' });
    const input = document.querySelector<HTMLInputElement>('#guardian-username')!;
    input.value = '  pat ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    apiFetch.mockResolvedValueOnce(answer(201, { link: link({ state: 'invited' }) }))
      .mockResolvedValueOnce(answer(200, { links: [link({ state: 'invited' })] }));
    document.querySelector<HTMLFormElement>('.guardian-invite')!.requestSubmit();
    await settle();
    expect(apiFetch).toHaveBeenCalledWith('/api/guardian/invite', expect.objectContaining({ method: 'POST', body: JSON.stringify({ username: 'pat' }) }));
    expect(card()?.textContent).toContain('Pat');
  });

  it('says in words why an ask is refused', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { links: [] }));
    await open({ ageBand: 'teen' });
    const input = document.querySelector<HTMLInputElement>('#guardian-username')!;
    input.value = 'theo';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    apiFetch.mockResolvedValueOnce(answer(403, { error: 'GUARDIAN_NOT_ADULT' }));
    document.querySelector<HTMLFormElement>('.guardian-invite')!.requestSubmit();
    await settle();
    const said = document.querySelector('[role="alert"]')?.textContent ?? '';
    expect(said.length).toBeGreaterThan(0);
    expect(said).not.toContain('GUARDIAN_NOT_ADULT');
  });

  it('a guardian accepts an ask, sees the two covered settings and turns a lock off', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { links: [link({ role: 'guardian', state: 'invited' })] }));
    await open({ ageBand: 'adult' });
    apiFetch.mockResolvedValueOnce(answer(200, {}))
      .mockResolvedValueOnce(answer(200, { links: [link({ role: 'guardian', settings: { dmPrivacy: 'friends', friendSuggestions: false } })] }));
    document.querySelector<HTMLButtonElement>('.guardian-actions .btn-primary')!.click();
    await settle();
    expect(apiFetch).toHaveBeenCalledWith('/api/guardian/L1/accept', expect.objectContaining({ method: 'POST' }));
    const switches = [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches).toHaveLength(2);
    expect(switches.every((s) => s.getAttribute('aria-checked') === 'true')).toBe(true);
    apiFetch.mockResolvedValueOnce(answer(200, {})).mockResolvedValueOnce(answer(200, { links: [link({ role: 'guardian', locks: { dmFriends: true, suggestionsOff: false } })] }));
    switches[1].click();
    await settle();
    expect(apiFetch).toHaveBeenCalledWith('/api/guardian/L1/locks', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ dmFriends: true, suggestionsOff: false }) }));
  });

  it('says each state of a link in words, for the teen and for the guardian', async () => {
    const links = [
      link({ id: 'a', state: 'invited', guardian: { id: 'x', username: 'quinn', displayName: '' } }),
      link({ id: 'b', state: 'ended' }),
      link({ id: 'c', role: 'guardian', state: 'ended' }),
      link({ id: 'd', role: 'guardian', state: 'active', teenIsAdult: true }),
      link({ id: 'e', role: 'guardian', state: 'active', settings: { dmPrivacy: 'none', friendSuggestions: true } }),
      link({ id: 'f', role: 'guardian', state: 'active', settings: { dmPrivacy: 'everyone', friendSuggestions: true }, teen: null }),
    ];
    apiFetch.mockResolvedValueOnce(answer(200, { links }));
    await open({ ageBand: 'teen' });
    const parts = [...document.querySelectorAll('.guardian-link')].map((el) => el.textContent ?? '');
    expect(parts[0]).toContain('quinn');
    expect(parts[1]).toContain('Pat');
    expect(parts[1]).not.toMatch(/Bağı sonlandır|Geri çek/);
    expect(parts[2]).toContain('Tess');
    expect(parts[3]).toContain('18');
    expect(document.querySelectorAll('.guardian-link')[0]!.querySelector('button')!.textContent).toMatch(/Geri çek/);
    expect(parts.join(' ')).toMatch(/kimse/);
    expect(parts.join(' ')).toMatch(/herkes/);
  });

  it('says when it cannot be reached, and every refusal of an ask in its own words', async () => {
    apiFetch.mockResolvedValueOnce(answer(500, {}));
    await open({ ageBand: 'teen' });
    expect(document.querySelector('[role="status"]')).not.toBeNull();
    if (instance) void unmount(instance);
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    await open({ ageBand: 'teen' });
    expect(document.querySelector('[role="status"]')).not.toBeNull();
    if (instance) void unmount(instance);
    apiFetch.mockResolvedValueOnce(answer(401, {}));
    await open({ ageBand: 'teen' });
    expect(document.querySelector('[role="status"]')).toBeNull();
    const ask = async (name: string) => {
      const input = document.querySelector<HTMLInputElement>('#guardian-username')!;
      input.value = name; input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector<HTMLFormElement>('.guardian-invite')!.requestSubmit();
      await settle();
      return document.querySelector('[role="alert"]')?.textContent ?? '';
    };
    expect(await ask('   ')).toMatch(/kullanıcı adını gir/);
    const said: string[] = [];
    for (const error of ['USER_NOT_FOUND', 'SELF', 'GUARDIAN_ASKED_OR_FULL', 'SOMETHING_ELSE']) {
      apiFetch.mockResolvedValueOnce(answer(409, { error }));
      said.push(await ask('pat'));
    }
    expect(new Set(said).size).toBe(4);
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await ask('pat')).toBe(said[3]);
  });
});
