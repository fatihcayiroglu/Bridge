// Directive 28 part 1: the accounts of this browser in the settings. What it asks of accounts.ts, when, and what it says about it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const api = vi.hoisted(() => ({ addAccount: vi.fn(), forgetAccount: vi.fn(), listAccounts: vi.fn(), useAccount: vi.fn() }));
vi.mock('../js/core/accounts.ts', async (real) => ({ ...await real<object>(), ...api }));
import AccountsPart from '../js/core/settings/tabs/AccountsPart.svelte';
import { t } from '../js/core/i18n/index.ts';

let part: ReturnType<typeof mount> | null = null;
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const press = async (id: string) => { el(id)!.click(); await settle(); };
const mine = { id: 'u1', username: 'ayse', displayName: 'Ayşe Yılmaz', avatarColor: '#3355aa', active: true };
const other = { id: 'u2', username: 'mehmet', displayName: null, avatarColor: null, active: false };
const show = async () => { part = mount(AccountsPart, { target: document.body, props: {} }); await settle(); };
beforeEach(() => { vi.resetAllMocks(); api.listAccounts.mockResolvedValue({ accounts: [mine, other], most: 5 }); });
afterEach(() => { if (part) unmount(part); part = null; document.body.replaceChildren(); });

it('shows who is in use and offers changing and leaving only for the one that waits', async () => {
  await show();
  const [first, second] = [...document.querySelectorAll<HTMLElement>('[data-testid="sec-account"]')];
  expect(first!.textContent).toContain('Ayşe Yılmaz');
  expect(first!.querySelector('small')!.textContent).toBe('ayse');
  expect(first!.textContent).toContain(t('acc_in_use'));
  expect(first!.querySelector('button')).toBeNull();
  expect(first!.querySelector<HTMLElement>('.picture')!.style.background).not.toBe('');
  // The name is the username already: not said twice.
  expect(second!.querySelector('small')).toBeNull();
  expect(second!.querySelectorAll('button')).toHaveLength(2);
});

it('changes once, however often it is pressed, and says why when it was refused', async () => {
  let done: (value: string | null) => void = () => undefined;
  api.useAccount.mockReturnValue(new Promise((r) => { done = r; }));
  await show();
  const button = el<HTMLButtonElement>('sec-account-use')!;
  button.click(); button.click(); flushSync();
  expect(api.useAccount).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(el<HTMLButtonElement>('sec-account-add')!.disabled).toBe(true);
  done('Yeniden giriş yap'); await settle();
  expect([el('sec-accounts-said')!.textContent, el('sec-accounts-said')!.getAttribute('role')]).toEqual(['Yeniden giriş yap', 'alert']);
  expect(api.listAccounts).toHaveBeenCalledTimes(2);
});

it('signs one out only after it was asked twice; a cancelled question asks nothing of the server', async () => {
  api.forgetAccount.mockResolvedValue(null);
  await show();
  await press('sec-account-forget');
  expect(api.forgetAccount).not.toHaveBeenCalled();
  expect(el('sec-account-forget')!.textContent).toBe(t('acc_forget_confirm'));
  expect(el('sec-account-use')).toBeNull();
  (el('sec-account-forget')!.nextElementSibling as HTMLElement).click(); await settle();
  expect(el('sec-account-forget')!.textContent).toBe(t('acc_forget'));
  api.listAccounts.mockResolvedValue({ accounts: [mine], most: 5 });
  await press('sec-account-forget'); await press('sec-account-forget');
  expect(api.forgetAccount).toHaveBeenCalledWith(expect.objectContaining({ id: 'u2' }));
  expect([el('sec-accounts-said')!.textContent, el('sec-accounts-said')!.getAttribute('role')]).toEqual([t('acc_forgotten', undefined, { name: 'mehmet' }), 'status']);
  expect(document.querySelectorAll('[data-testid="sec-account"]')).toHaveLength(1);
});

it('adds one with the limit of the server; a page that is left says nothing', async () => {
  api.addAccount.mockResolvedValue(null);
  await show();
  await press('sec-account-add');
  expect(api.addAccount).toHaveBeenCalledWith(5);
  expect(el('sec-accounts-said')).toBeNull();
  expect(api.listAccounts).toHaveBeenCalledTimes(1);
});

it('a server that does not answer is said, and asked again', async () => {
  api.listAccounts.mockResolvedValueOnce(null);
  await show();
  expect(document.querySelector('[role="alert"]')!.textContent).toBe(t('ui_sunucuya_ulasilamadi'));
  expect(el<HTMLButtonElement>('sec-account-add')!.disabled).toBe(true);
  [...document.querySelectorAll('button')].find((b) => b.textContent === t('retry'))!.click(); await settle();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelectorAll('[data-testid="sec-account"]')).toHaveLength(2);
});
