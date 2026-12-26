// Directive 22 §5: which passkeys open an account, a new one, another name and taking one away.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const api = vi.hoisted(() => ({
  isSupported: vi.fn(() => true), readPasskeys: vi.fn(), registerPasskey: vi.fn(), renamePasskey: vi.fn(), deletePasskey: vi.fn(),
}));
vi.mock('../js/core/webauthn-svelte.ts', () => api);
import PasskeysPart from '../js/core/settings/tabs/PasskeysPart.svelte';
import { t } from '../js/core/i18n/index.ts';

let part: ReturnType<typeof mount> | null = null;
const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
async function show(): Promise<void> {
  part = mount(PasskeysPart, { target: document.body, props: {} });
  await settle();
}
beforeEach(() => { vi.clearAllMocks(); api.isSupported.mockReturnValue(true); });
afterEach(() => { if (part) unmount(part); part = null; document.body.replaceChildren(); });

const mac = { id: 'k1', name: 'MacBook', kind: 'device', product: null, createdAt: 5, lastUsedAt: null };
const said = () => [el('sec-passkey-said')?.textContent, el('sec-passkey-said')?.getAttribute('role')];

it('lists them and removes one only after it was asked twice', async () => {
  api.readPasskeys.mockResolvedValueOnce([mac]).mockResolvedValue([]);
  api.deletePasskey.mockResolvedValue('removed');
  await show();
  expect(el('sec-passkey-list')!.textContent).toContain('MacBook');
  expect(el('sec-passkey-list')!.textContent).toContain(t('sec_passkeys_never'));
  expect(el('sec-passkey-kind')!.textContent).toBe(t('sec_passkeys_kind_device'));
  el('sec-passkey-remove')!.click(); await settle();
  expect(api.deletePasskey).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(el('sec-passkey-remove-confirm'));
  el('sec-passkey-remove-confirm')!.click(); await settle();
  expect(api.deletePasskey).toHaveBeenCalledWith('k1');
  expect(el('sec-passkey-none')).toBeTruthy();
  expect(said()).toEqual([t('sec_passkeys_removed'), 'status']);
});

it('names what one lives in, and never says the same twice', async () => {
  api.readPasskeys.mockResolvedValue([
    { ...mac, id: 'a', name: 'Apple Passwords', kind: 'password_manager', product: 'Apple Passwords' },
    { ...mac, id: 'b', name: '', kind: 'phone' }, { ...mac, id: 'c', name: '', kind: 'from a newer server' },
  ]);
  await show();
  const [apple, phone, unknown] = [...document.querySelectorAll('[data-testid="sec-passkey-list"] li')];
  expect(apple!.querySelector('[data-testid="sec-passkey-kind"]')!.textContent).toBe(t('sec_passkeys_kind_manager'));
  expect(phone!.querySelector('strong')!.textContent).toBe(t('sec_passkeys_kind_phone'));
  expect(phone!.querySelector('[data-testid="sec-passkey-kind"]')).toBeNull();
  expect(unknown!.querySelector('strong')!.textContent).toBe(t('sec_passkeys_kind_unknown'));
});

it('the last way in stays, and why is said', async () => {
  api.readPasskeys.mockResolvedValue([mac]);
  api.deletePasskey.mockResolvedValue('last');
  await show();
  el('sec-passkey-remove')!.click(); flushSync(); el('sec-passkey-remove-confirm')!.click(); await settle();
  expect(said()).toEqual([t('sec_passkeys_last'), 'alert']);
  expect(el('sec-passkey-list')!.textContent).toContain('MacBook');
});

it('a new one is named at once, and a name is saved with Enter', async () => {
  api.readPasskeys.mockResolvedValueOnce([mac]).mockResolvedValue([mac, { ...mac, id: 'k2', name: '' }]);
  api.registerPasskey.mockImplementation(async (_name: unknown, say: (text: string, type?: string) => void) => { say('saved', 'success'); return true; });
  api.renamePasskey.mockResolvedValue(true);
  await show();
  el('sec-passkey-add')!.click(); await settle();
  const input = el('sec-passkey-name') as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  input.value = '  Work key '; input.dispatchEvent(new Event('input', { bubbles: true })); flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await settle();
  expect(api.renamePasskey).toHaveBeenCalledWith('k2', 'Work key');
  expect(el('sec-passkey-name')).toBeNull();
  expect(said()).toEqual([t('sec_passkeys_renamed'), 'status']);
});

it('a name that was not saved stays in the field', async () => {
  api.readPasskeys.mockResolvedValue([mac]);
  api.renamePasskey.mockResolvedValue(false);
  await show();
  el('sec-passkey-rename')!.click(); await settle();
  el('sec-passkey-name-save')!.click(); await settle();
  expect(el('sec-passkey-name')).toBeTruthy();
  expect(said()).toEqual([t('sec_passkeys_failed'), 'alert']);
});

it('says what came of a new one, also when it was cancelled, and nothing is listed that the server does not list', async () => {
  api.readPasskeys.mockResolvedValue([]);
  api.registerPasskey.mockImplementation(async (_name: unknown, say: (text: string, type?: string) => void) => { say('cancelled'); return false; });
  await show();
  el('sec-passkey-add')!.click(); await settle();
  expect(el('sec-passkey-said')!.textContent).toBe('cancelled');
  expect(el('sec-passkey-said')!.getAttribute('role')).toBe('alert');
  expect(el('sec-passkey-none')).toBeTruthy();
});

it('a refused removal is said and the passkey stays', async () => {
  api.readPasskeys.mockResolvedValue([{ id: 'k1', name: 'MacBook', createdAt: 5, lastUsedAt: 6 }]);
  api.deletePasskey.mockResolvedValue('failed');
  await show();
  el('sec-passkey-remove')!.click(); flushSync(); el('sec-passkey-remove-confirm')!.click(); await settle();
  expect(el('sec-passkey-said')!.textContent).toBe(t('sec_passkeys_failed'));
  expect(el('sec-passkey-list')!.textContent).toContain('MacBook');
});

it('offers no button where the browser knows no passkeys', async () => {
  api.isSupported.mockReturnValue(false);
  api.readPasskeys.mockResolvedValue([]);
  await show();
  expect(el('sec-passkey-add')).toBeNull();
  expect(el('sec-passkeys')!.textContent).toContain(t('passkey_unsupported'));
});

it('a list that could not be read is not shown as empty, and what is known stays', async () => {
  api.readPasskeys.mockResolvedValueOnce(null);
  await show();
  expect(el('sec-passkey-none')).toBeNull();
  expect(el('sec-passkey-unread')!.getAttribute('role')).toBe('alert');
});
