// @vitest-environment jsdom
// What surrounds the sign-in forms, on the markup of the real index.html.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HTML = readFileSync(resolve(__dirname, '../index.html'), 'utf8');
const SCREEN = HTML.slice(HTML.indexOf('<div id="auth-screen"'), HTML.indexOf('<!-- MAIN APP -->'));
const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const online = (value: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
const key = (target: HTMLElement, type: string, init: KeyboardEventInit) =>
  target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }));
let fetchMock: ReturnType<typeof vi.fn>;
// Every test loads the modules anew: what the ones before it listen to must not answer.
const added: Array<[EventTarget, Parameters<Document['addEventListener']>]> = [];

async function screen() {
  vi.resetModules();
  const i18n = await import('../js/core/i18n/index.ts');
  await i18n.localeReady;
  const auth = await import('../js/core/auth-compat.ts');
  const { initI18nDom } = await import('../js/core/i18n-dom.ts');
  initI18nDom();
  return { ...i18n, ...auth, ...(await import('../js/core/auth-screen.ts')) };
}

beforeEach(() => {
  for (const target of [document, window] as EventTarget[]) {
    const native = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => {
      added.push([target, args as Parameters<Document['addEventListener']>]);
      native(...args);
    });
  }
  localStorage.clear();
  localStorage.setItem('bridge_locale', 'en');
  document.body.innerHTML = `${SCREEN}<div id="app" style="display:none"></div>`;
  fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  for (const [target, args] of added.splice(0)) target.removeEventListener(...args);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('passwords', () => {
  it('every one can be shown and hidden, and says so to a screen reader', async () => {
    await screen();
    const fields = [...document.querySelectorAll<HTMLInputElement>('#auth-screen input[type="password"]')];
    expect(fields.map((f) => f.id)).toEqual(['l-password', 'rp-password', 'r-password']);
    for (const field of fields) {
      const button = $(`[data-auth-action="reveal"][aria-controls="${field.id}"]`);
      expect([field.type, button.getAttribute('aria-label')]).toEqual(['password', 'Show password']);
      button.click();
      expect([field.type, button.getAttribute('aria-pressed'), button.getAttribute('aria-label')]).toEqual(['text', 'true', 'Hide password']);
      button.click();
      expect(field.type).toBe('password');
    }
  });

  it('none stays readable once it is sent or another form comes', async () => {
    await screen();
    for (const next of ['[data-auth-action="login"]', '[data-auth-tab="register"]', '[data-auth-action="forgot"]']) {
      $('[aria-controls="l-password"]').click();
      expect($<HTMLInputElement>('#l-password').type).toBe('text');
      $(next).click();
      expect($<HTMLInputElement>('#l-password').type).toBe('password');
    }
  });

  it('Caps Lock is told while it is on, and only where a password is written', async () => {
    await screen();
    const [field, note] = [$('#l-password'), $('#l-password-caps')];
    key(field, 'keydown', { key: 'A', modifierCapsLock: true });
    expect(note.hidden).toBe(false);
    expect(field.getAttribute('aria-describedby')).toContain(note.id);
    key(field, 'keyup', { key: 'CapsLock' });
    expect(note.hidden).toBe(true);
    key(field, 'keydown', { key: 'A', modifierCapsLock: true });
    field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(note.hidden).toBe(true);
    key($('#l-username'), 'keydown', { key: 'A', modifierCapsLock: true });
    expect(document.querySelectorAll('.auth-caps:not([hidden])')).toHaveLength(0);
  });
});

describe('before signing in', () => {
  /** What the page itself does before, and without, the app: the script beside the two lists. */
  const boot = () => { const script = [...document.querySelectorAll('#auth-screen script')].map((s) => s.textContent).join('\n'); expect(script).toContain('auth-theme'); new Function(script)(); };
  const chosen = () => ['#auth-language', '#auth-theme'].map((id) => { const s = $<HTMLSelectElement>(id); return s.options[s.selectedIndex]?.text; });

  it('both lists say what is chosen before the app has loaded', () => {
    boot();
    expect(chosen()).toEqual(['English', 'Same as system']);
    localStorage.setItem('bridge_locale', 'ja');
    localStorage.setItem('bridge:theme:v1', 'aurora');
    boot();
    expect(chosen()).toEqual(['日本語', 'Aurora']);
    // Something that is no language and no theme any more: the browser and the system decide, as in the app.
    localStorage.setItem('bridge_locale', 'xx');
    localStorage.setItem('bridge:theme:v1', 'gone');
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-AT');
    boot();
    expect(chosen()).toEqual(['Deutsch', 'Same as system']);
    localStorage.setItem('bridge_theme', 'light');
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('nl');
    boot();
    expect(chosen()).toEqual(['Türkçe', 'Light']);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('closed'); });
    boot();
    expect(chosen()).toEqual(['Türkçe', 'Same as system']);
  });

  it('the page and the app know the same languages and themes, in the same order and words', async () => {
    const lists = () => ['#auth-language', '#auth-theme'].map((id) => [...$<HTMLSelectElement>(id).options].map((o) => [o.value, o.text]));
    const page = lists();
    expect(page.map((l) => l.length)).toEqual([10, 6]);
    await screen();
    expect(lists()).toEqual(page);
  });

  it('the language is changed for the whole screen and kept', async () => {
    const { SUPPORTED_LOCALES, locale } = await screen();
    const select = $<HTMLSelectElement>('#auth-language');
    expect([...select.options].map((o) => o.value)).toEqual(Object.keys(SUPPORTED_LOCALES));
    expect(select.value).toBe('en');
    select.value = 'tr';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(locale.current).toBe('tr'));
    expect(localStorage.getItem('bridge_locale')).toBe('tr');
    expect($('label[for="l-password"]').textContent).toBe('Şifre');
    expect($('[data-auth-action="reveal"]').getAttribute('aria-label')).toBe('Şifreyi göster');
    expect($<HTMLSelectElement>('#auth-theme').options[0]?.text).not.toBe('Dark');
  });

  it('the theme is changed at once and kept', async () => {
    await screen();
    const select = $<HTMLSelectElement>('#auth-theme');
    for (const theme of ['light', 'amoled', 'aurora', 'midnight', 'dark']) {
      select.value = theme;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.documentElement.dataset.theme).toBe(theme);
      expect(localStorage.getItem('bridge:theme:v1')).toBe(theme);
    }
  });
});

describe('keys and forms', () => {
  it('arrows go between the tabs, of which one is in the order of Tab', async () => {
    await screen();
    const [login, register] = [$('#auth-tab-login'), $('#auth-tab-register')];
    login.focus();
    key(login, 'keydown', { key: 'ArrowRight' });
    expect(document.activeElement).toBe(register);
    expect([login, register].map((t) => [t.getAttribute('aria-selected'), t.tabIndex])).toEqual([['false', -1], ['true', 0]]);
    expect($('#register-form').style.display).toBe('');
    key(register, 'keydown', { key: 'ArrowRight' });
    expect(document.activeElement).toBe(login);
  });

  it('a form never leaves the page, and has what a password manager looks for', async () => {
    await screen();
    for (const form of document.querySelectorAll('#auth-screen form')) {
      const event = new Event('submit', { bubbles: true, cancelable: true });
      form.dispatchEvent(event);
      expect(event.defaultPrevented, form.id).toBe(true);
      expect(form.querySelector('button:not([type="button"])'), form.id).toBeNull();
    }
    const fill = (id: string) => $(id).getAttribute('autocomplete');
    expect(['#l-username', '#l-password', '#r-username', '#r-password', '#rp-password', '#l-2fa-code', '#f-email'].map(fill))
      .toEqual(['username webauthn', 'current-password', 'username', 'new-password', 'new-password', 'one-time-code', 'email']);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('what went wrong', () => {
  it('a refused sign-in marks both fields alike, so that it tells nothing about the account', async () => {
    await screen();
    $<HTMLInputElement>('#l-username').value = 'alice';
    $<HTMLInputElement>('#l-password').value = 'wrong';
    fetchMock.mockResolvedValueOnce(new Response('{"error":"no such user"}', { status: 401 }));
    $('[data-auth-action="login"]').click();
    await vi.waitFor(() => expect($('#auth-msg').style.display).toBe(''));
    expect($('#auth-msg').textContent).not.toContain('no such user');
    expect(['#l-username', '#l-password'].map((id) => $(id).getAttribute('aria-invalid'))).toEqual(['true', 'true']);
    $('#l-password').dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector('[aria-invalid]')).toBeNull();
  });

  it('no network, no server and an ill server are told apart, and go when it works again', async () => {
    const { checkConnection } = await screen();
    const line = () => ($('#auth-connection').hidden ? '' : $('#auth-connection-text').textContent);
    online(false);
    window.dispatchEvent(new Event('offline'));
    expect(line()).toContain('offline');
    online(true);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await checkConnection();
    expect(line()).toContain('cannot be reached');
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    $('[data-auth-action="retry-connection"]').click();
    await vi.waitFor(() => expect(line()).toContain('unavailable'));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(line()).toBe(''));
  });
});

describe('having to wait', () => {
  const refuse = (seconds: number, more: object = {}, status = 429) =>
    fetchMock.mockImplementation(async (url: string) => String(url).includes('/api/login') || String(url).includes('/2fa/')
      ? new Response(JSON.stringify({ error: 'no', retryAfter: seconds, ...more }), { status, headers: { 'Retry-After': String(seconds) } })
      : new Response('{}', { status: 200 }));
  const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/login')).length;
  const button = () => $('#login-form [data-auth-action="login"]');
  const timer = () => document.getElementById('auth-wait');
  const fill = (name = 'ayse') => { $<HTMLInputElement>('#l-username').value = name; $<HTMLInputElement>('#l-password').value = 'a password'; };
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('counts down the time of the server, holds the button, and lets go by itself', async () => {
    const { login } = await screen();
    refuse(125); fill();
    await login();
    expect(timer()?.textContent).toBe('Time left: 2:05');
    expect(timer()?.getAttribute('role')).toBe('timer');
    expect($('#auth-msg').textContent).toBe('Too many attempts. Try again in 3 minutes.');
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect($<HTMLButtonElement>('#login-form [data-auth-action="login"]').disabled).toBe(false);
    vi.advanceTimersByTime(65_010);
    expect(timer()?.textContent).toBe('Time left: 1:00');
    await login();
    button().click();
    key($('#l-password'), 'keydown', { key: 'Enter' });
    expect(asked()).toBe(1);
    expect($<HTMLInputElement>('#l-username').value).toBe('ayse');
    vi.advanceTimersByTime(60_100);
    expect(timer()).toBeNull();
    expect(button().hasAttribute('aria-disabled')).toBe(false);
    expect($('#auth-msg').textContent).toBe('You can try again now.');
    await login();
    expect(asked()).toBe(2);
  });

  it('leaves passkeys open, which cannot be guessed', async () => {
    const { login } = await screen();
    refuse(60); fill();
    await login();
    expect($('[data-auth-action="passkey-login"]').hasAttribute('aria-disabled')).toBe(false);
  });

  it('holds only the name when only the name is slowed', async () => {
    const { login } = await screen();
    refuse(60, { code: 'LOGIN_SLOWED' }); fill();
    await login();
    const name = $<HTMLInputElement>('#l-username');
    name.value = 'mehmet'; name.dispatchEvent(new Event('input', { bubbles: true }));
    expect([button().hasAttribute('aria-disabled'), timer()]).toEqual([false, null]);
    name.value = 'Ayse '; name.dispatchEvent(new Event('input', { bubbles: true }));
    expect([button().hasAttribute('aria-disabled'), timer()?.textContent]).toEqual([true, 'Time left: 1:00']);
  });

  it('holds everything for an address that is shut out, and nothing without a time', async () => {
    const { login } = await screen();
    refuse(0, { remainingSeconds: 3725 }, 403); fill();
    await login();
    expect(timer()?.textContent).toBe('Time left: 1:02:05');
    expect($('[data-auth-action="passkey-login"]').getAttribute('aria-disabled')).toBe('true');
    const again = await screen();
    document.getElementById('auth-wait')?.remove();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 429 })); fill();
    await again.login();
    expect(timer()).toBeNull();
  });

  it('a clock that is set back makes it no longer, and going over the end while asleep ends it', async () => {
    const { login } = await screen();
    refuse(30); fill();
    await login();
    vi.setSystemTime(Date.now() - 3_600_000);
    vi.advanceTimersByTime(1000);
    expect(timer()?.textContent).toBe('Time left: 0:30');
    vi.setSystemTime(Date.now() + 7_200_000);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(timer()).toBeNull();
  });
});
