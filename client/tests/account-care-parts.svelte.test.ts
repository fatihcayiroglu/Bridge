// Directive 23: changing the password, the pages of the security history, and the words beside them.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount, type Component } from 'svelte';

const net = vi.hoisted(() => ({ apiFetch: vi.fn(), saveToken: vi.fn() }));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: net.apiFetch }));
vi.mock('../js/core/auth-compat.ts', () => ({ saveToken: net.saveToken, logout: vi.fn() }));
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => '' }));
import PasswordPart from '../js/core/settings/tabs/PasswordPart.svelte';
import HistoryPart from '../js/core/settings/tabs/HistoryPart.svelte';
import { agoOf, clientIcon, clientKind, clientName } from '../js/core/settings/session-names.ts';
import { noteLeaked, passwordStrength, strengthText } from '../js/core/registration-rules.ts';
import { t } from '../js/core/i18n/index.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import ApiErrorToast from '../js/core/ApiErrorToast.svelte';
import '../js/core/account-notice.ts';

let part: ReturnType<typeof mount> | null = null;
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
function show<P extends Record<string, unknown>>(what: Component<P>, props: P): void { part = mount(what, { target: document.body, props }); flushSync(); }
function type(id: string, text: string): void { const input = el<HTMLInputElement>(id)!; input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); flushSync(); }
beforeEach(() => vi.clearAllMocks());
afterEach(() => { if (part) unmount(part); part = null; document.body.replaceChildren(); });

const ondone = vi.fn();
const openForm = (current: string, next: string) => {
  show(PasswordPart as never, { username: 'ayse', has: true, ondone });
  el('sec-password-open')!.click(); flushSync();
  type('sec-password-current', current); type('sec-password-next', next);
};

it('a new password is sent once, the new token is kept and nothing typed stays', async () => {
  let done: (value: unknown) => void = () => undefined;
  net.apiFetch.mockReturnValue(new Promise((r) => { done = r; }));
  openForm('the old one', 'kestane vapur 7');
  el('sec-password-save')!.click(); flushSync();
  el('sec-password-save')!.closest('form')!.requestSubmit(); flushSync();
  expect(net.apiFetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(net.apiFetch.mock.calls[0]![1].body)).toEqual({ currentPassword: 'the old one', newPassword: 'kestane vapur 7' });
  done(answer(200, { token: 'new' })); await settle();
  expect(net.saveToken).toHaveBeenCalledWith('new');
  expect(ondone).toHaveBeenCalled();
  expect(el('sec-password-said')!.textContent).toBe(t('sec_password_done'));
  el('sec-password-open')!.click(); flushSync();
  expect(el<HTMLInputElement>('sec-password-current')!.value).toBe('');
});

it.each([
  [400, {}, 'sec_password_wrong', 'sec-password-current'], [429, {}, 'auth_too_many_attempts', null], [500, { error: 'internal detail' }, 'sec_password_failed', null],
])('a refusal (%s) is said in the language of the reader and keeps what was typed', async (status, body, key, field) => {
  net.apiFetch.mockResolvedValue(answer(status as number, body));
  openForm('the old one', 'kestane vapur 7');
  el('sec-password-save')!.click(); await settle();
  expect(el('sec-password-said')!.textContent).toBe(t(key as string));
  expect(el<HTMLInputElement>('sec-password-next')!.value).toBe('kestane vapur 7');
  expect(net.saveToken).not.toHaveBeenCalled();
  if (field) expect(el(field as string)!.getAttribute('aria-invalid')).toBe('true');
});

it('what the server would refuse is not sent, and why is said', async () => {
  openForm('the old one', 'password1');
  el('sec-password-save')!.click(); await settle();
  expect(net.apiFetch).not.toHaveBeenCalled();
  expect(el('sec-password-said')!.textContent).toBe(t('auth_err_password_common'));
  expect(el('sec-password-strength')!.dataset.level).toBe('weak');
});

it('a password can be looked at, and Caps Lock is told', () => {
  openForm('secret', '');
  const input = el<HTMLInputElement>('sec-password-current')!;
  input.parentElement!.querySelector('button')!.click(); flushSync();
  expect(input.type).toBe('text');
  input.dispatchEvent(new KeyboardEvent('keyup', { key: 'A', modifierCapsLock: true, bubbles: true })); flushSync();
  expect(document.getElementById('sec-current-caps')!.textContent).toBe(t('auth_caps_lock'));
});

it('says what a password still needs', () => {
  expect(strengthText('abc')).toContain(t('auth_strength_missing', undefined, { count: 5 }));
  expect(strengthText('ayse_yilmaz', 'ayse_yilmaz')).toContain(t('auth_err_password_is_name'));
  expect(strengthText('mavi kapı yağmur 42')).toBe(t('auth_strength', undefined, { level: t('auth_strength_strong') }));
});

const events = (from: number, count: number, kind = 'sign_in') => Array.from({ length: count }, (_, i) => ({ kind, client: null, createdAt: from - i }));
const rows = () => document.querySelectorAll('[data-testid="sec-activity"] li').length;

it('the history shows ten, then more, and asks the server only for what it has not', async () => {
  show(HistoryPart as never, { first: events(1000, 30) });
  expect(rows()).toBe(10);
  el('sec-activity-more')!.click(); await settle(); el('sec-activity-more')!.click(); await settle();
  expect([rows(), net.apiFetch.mock.calls.length]).toEqual([30, 0]);
  net.apiFetch.mockResolvedValue(answer(200, { activity: events(970, 4), more: false }));
  el('sec-activity-more')!.click(); await settle();
  expect(net.apiFetch).toHaveBeenCalledWith('/api/me/activity?before=971');
  expect(rows()).toBe(34);
  expect(el('sec-activity-more')).toBeNull();
});

it('a short history offers nothing more; one that cannot be read on says so and stays', async () => {
  show(HistoryPart as never, { first: events(1000, 3) });
  expect(el('sec-activity-more')).toBeNull();
  unmount(part!); part = null; document.body.replaceChildren();
  show(HistoryPart as never, { first: [...events(1000, 29, 'of a newer server'), ...events(900, 1)] });
  expect(rows()).toBe(1);
  net.apiFetch.mockResolvedValue(answer(503, {}));
  el('sec-activity-more')!.click(); await settle();
  expect(document.querySelector('[role="alert"]')!.textContent).toBe(t('ui_sunucuya_ulasilamadi'));
  expect(rows()).toBe(1);
});

it('times are said as people say them', () => {
  const now = Date.UTC(2026, 11, 26, 12);
  const words = new Intl.RelativeTimeFormat(document.documentElement.lang || 'tr', { numeric: 'auto' });
  expect(agoOf(now - 3 * 3_600_000, now)).toBe(words.format(-3, 'hour'));
  expect(agoOf(now - 25 * 3_600_000, now)).toBe(words.format(-1, 'day'));
  expect(agoOf(now - 30 * 86_400_000, now)).toContain('2026');
});

it('says what a session runs on, and nothing it does not know', () => {
  expect([clientName('safari/ios/tablet'), clientKind('safari/ios/tablet')]).toEqual(['Safari · iOS', `${t('sec_client_browser')} · ${t('sec_client_tablet')}`]);
  expect([clientName('mobile/android'), clientKind('mobile/android')]).toEqual([`${t('sec_session_mobile')} · Android`, t('sec_client_app')]);
  expect([clientName(null), clientKind(null)]).toEqual([t('sec_session_unknown'), '']);
  const icons = ['safari/ios/tablet', 'mobile/android', 'desktop/linux', 'firefox/linux', null].map(clientIcon);
  expect(new Set(icons).size).toBe(5);
});

it('a warning about the account stays until it is seen to, and leads to the security page', () => {
  vi.useFakeTimers();
  const open = vi.fn();
  BridgeRegistry.register('openSettingsModal', open);
  const box = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'toast-container' }));
  part = mount(ApiErrorToast as never, { target: box }); flushSync();
  const tell = (detail: unknown) => { document.dispatchEvent(new CustomEvent('bridge:account-notice', { detail })); flushSync(); };
  tell({ kind: 'known only to a newer server', client: null }); tell(null);
  expect(document.querySelector('.toast')).toBeNull();
  tell({ kind: 'sign_in_new', client: 'firefox/linux' });
  vi.advanceTimersByTime(60_000); flushSync();
  expect(document.querySelector('.toast')!.textContent).toContain(`${t('sec_activity_sign_in_new')}: Firefox · Linux`);
  // While it is there, dialogs leave its place free.
  const room = () => document.documentElement.style.getPropertyValue('--toast-room');
  expect(room()).not.toBe('');
  el('toast-action')!.click();
  expect(open).toHaveBeenCalledWith('security');
  vi.advanceTimersByTime(1_000); flushSync();
  expect(document.querySelector('.toast')).toBeNull();
  expect(room()).toBe('');
  // An open security page says it itself.
  document.body.insertAdjacentHTML('beforeend', '<button id="tab-security" aria-selected="true"></button>');
  tell({ kind: 'token_reuse', client: null });
  expect(document.querySelector('.toast')).toBeNull();
  BridgeRegistry.unregister('openSettingsModal');
  vi.useRealTimers();
});

it('taking the password away is asked twice, says what is missing, and is done with an empty request', async () => {
  show(PasswordPart as never, { username: 'ayse', has: true, ondone });
  el('sec-password-remove')!.click(); flushSync();
  expect(net.apiFetch).not.toHaveBeenCalled();
  expect(el('sec-password-remove')!.textContent).toBe(t('sec_password_remove_confirm'));
  for (const [code, key] of [['PASSKEY_NEEDED', 'sec_password_need_passkey'], ['SECOND_WAY_NEEDED', 'sec_password_need_second']] as const) {
    net.apiFetch.mockResolvedValueOnce(answer(409, { code }));
    if (el('sec-password-remove')!.textContent === t('sec_password_remove')) { el('sec-password-remove')!.click(); flushSync(); }
    el('sec-password-remove')!.click(); await settle();
    expect(el('sec-password-said')!.textContent).toBe(t(key));
  }
  net.apiFetch.mockResolvedValueOnce(answer(200, { token: 'new' }));
  el('sec-password-remove')!.click(); flushSync(); el('sec-password-remove')!.click(); await settle();
  expect(net.apiFetch).toHaveBeenLastCalledWith('/api/password/remove', expect.objectContaining({ method: 'POST', body: '{}' }));
  expect(net.saveToken).toHaveBeenCalledWith('new');
  expect(el('sec-password-said')!.textContent).toBe(t('sec_password_removed'));
});

it('an account without a password sets one without being asked for the old', async () => {
  show(PasswordPart as never, { username: 'ayse', has: false, ondone });
  expect(el('sec-password-remove')).toBeNull();
  el('sec-password-open')!.click(); flushSync();
  expect(el('sec-password-current')).toBeNull();
  type('sec-password-next', 'kestane vapur 7');
  net.apiFetch.mockResolvedValueOnce(answer(200, { token: 'new' }));
  el('sec-password-save')!.click(); await settle();
  expect(net.apiFetch).toHaveBeenCalledWith('/api/password/set', expect.objectContaining({ body: JSON.stringify({ newPassword: 'kestane vapur 7' }) }));
  expect(el('sec-password-said')!.textContent).toBe(t('sec_password_set_done'));
});

it('a leaked password is weak from the moment the server said so, in the bar and in the words, and another one is not', async () => {
  openForm('the old one', 'mavi kapı yağmur 42');
  expect(el('sec-password-strength')!.dataset.level).toBe('strong');
  net.apiFetch.mockResolvedValueOnce(answer(400, { code: 'PASSWORD_LEAKED' }));
  el('sec-password-save')!.click(); await settle();
  expect(el('sec-password-strength')!.dataset.level).toBe('weak');
  expect(el('sec-password-strength')!.textContent).toContain(t('auth_strength_weak'));
  expect(el('sec-password-strength')!.textContent).toContain(t('auth_err_password_leaked'));
  // What was wrong is being corrected: neither the error nor the assessment of the one before stays.
  type('sec-password-next', 'mavi kapı yağmur 43');
  expect(el('sec-password-said')).toBeNull();
  expect(el('sec-password-strength')!.dataset.level).toBe('strong');
  expect(passwordStrength('mavi kapı yağmur 42')).toBe('weak');
  noteLeaked('');
});

it('what was said goes when something else about the account changed, and stays when it is about this change', async () => {
  net.apiFetch.mockResolvedValue(answer(409, { code: 'PASSKEY_NEEDED' }));
  const props = $state({ username: 'ayse', has: true, change: null as null | { by: string; at: number }, ondone });
  show(PasswordPart as never, props);
  el('sec-password-remove')!.click(); flushSync(); el('sec-password-remove')!.click(); await settle();
  expect(el('sec-password-said')).toBeTruthy();
  props.change = { by: 'password', at: 1 }; flushSync();
  expect(el('sec-password-said')).toBeTruthy();
  props.change = { by: 'passkeys', at: 2 }; flushSync();
  expect(el('sec-password-said')).toBeNull();
});

it('says what the server refused a change for, and asks for the present password first', async () => {
  openForm('', 'mavi kapı yağmur 42');
  el('sec-password-save')!.click(); await settle();
  expect(net.apiFetch).not.toHaveBeenCalled();
  expect(el('sec-password-said')!.textContent).toBe(t('ui_parolanizi_girin'));
  expect(el('sec-password-current')!.getAttribute('aria-invalid')).toBe('true');
  type('sec-password-current', 'the old one');
  for (const [status, words] of [[429, t('auth_too_many_attempts')], [500, t('sec_password_failed')]] as const) {
    net.apiFetch.mockResolvedValueOnce(answer(status, {}));
    el('sec-password-save')!.click(); await settle();
    expect(el('sec-password-said')!.textContent).toBe(words);
    expect(net.saveToken).not.toHaveBeenCalled();
  }
});

it('each event says when as people say it, with the full date and time on hover and for machines (D24-01-06)', async () => {
  const { timeOf } = await import('../js/core/settings/session-names.ts');
  const at = Date.now() - 3 * 3_600_000;
  show(HistoryPart as never, { first: [{ kind: 'sign_in', client: 'firefox/linux', createdAt: at }] });
  const time = document.querySelector('time')!;
  expect(time.textContent).toBe(agoOf(at));
  expect(time.getAttribute('title')).toBe(timeOf(at));
  expect(time.getAttribute('datetime')).toBe(new Date(at).toISOString());
});
