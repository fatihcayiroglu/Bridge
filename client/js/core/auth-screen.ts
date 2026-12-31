// client/js/core/auth-screen.ts
// What surrounds the forms of the sign-in screen: language and theme before signing in, showing a
// password, the Caps Lock note, keys on the tabs, and what is wrong with the connection. The
// sign-in itself belongs to `auth-compat.ts`, passkeys to `webauthn-svelte.ts`.

import { BridgeRegistry } from './bridge-registry.ts';
import { getAPI } from './globals.ts';
import { SUPPORTED_LOCALES, locale, setLocale, t, type Locale } from './i18n/index.ts';
import { passwordStrength, strengthText } from './registration-rules.ts';
import { THEMES, THEME_LABEL_KEYS, applyTheme, currentTheme, followsSystem, forgetStoredTheme, isTheme, systemTheme, writeStoredTheme } from './theme-store.ts';

const byId = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

function themeName(id: (typeof THEMES)[number]): string {
  switch (THEME_LABEL_KEYS[id]) {
    case 'theme_light': return t('theme_light');
    case 'theme_amoled': return t('theme_amoled');
    case 'theme_aurora': return t('theme_aurora');
    case 'theme_midnight': return t('theme_midnight');
    case 'theme_contrast': return t('theme_contrast');
    default: return t('theme_dark');
  }
}

function options(select: HTMLSelectElement, all: ReadonlyArray<[string, string]>, chosen: string): void {
  select.replaceChildren(...all.map(([value, label]) => new Option(label, value, false, value === chosen)));
}

function drawPreferences(): void {
  const language = byId<HTMLSelectElement>('auth-language');
  if (language) options(language, Object.entries(SUPPORTED_LOCALES), locale.current);
  const theme = byId<HTMLSelectElement>('auth-theme');
  if (theme) options(theme, [['system', t('theme_system')], ...THEMES.map((id): [string, string] => [id, themeName(id)])], followsSystem() ? 'system' : currentTheme());
}

function chooseTheme(value: string): void {
  if (value !== 'system' && !isTheme(value)) return;
  if (BridgeRegistry.has('setTheme')) { BridgeRegistry.call('setTheme', value); return; }
  if (value === 'system') { forgetStoredTheme(); applyTheme(systemTheme()); return; }
  applyTheme(value);
  writeStoredTheme(value);
}

// ── Showing a password ──────────────────────────────────────────────────────

function show(button: HTMLElement, visible: boolean): void {
  const input = byId<HTMLInputElement>(button.getAttribute('aria-controls') ?? '');
  if (!input) return;
  input.type = visible ? 'text' : 'password';
  button.setAttribute('aria-pressed', String(visible));
  const label = visible ? t('auth_hide_password') : t('auth_show_password');
  button.setAttribute('aria-label', label);
  button.title = label;
}

/** Shows the password beside this button, or hides it again. */
export function toggleReveal(button: HTMLElement): void {
  show(button, button.getAttribute('aria-pressed') !== 'true');
}

/** No password stays readable once it was sent, or when another form comes. */
export function hidePasswords(): void {
  document.querySelectorAll<HTMLElement>('#auth-screen [data-auth-action="reveal"]').forEach((button) => show(button, false));
}

// ── Caps Lock ───────────────────────────────────────────────────────────────

function capsLock(event: KeyboardEvent | MouseEvent): void {
  const input = event.target instanceof HTMLInputElement ? event.target : null;
  const note = input && byId<HTMLElement>(`${input.id}-caps`);
  if (!note || typeof event.getModifierState !== 'function') return;
  note.hidden = !event.getModifierState('CapsLock');
}

// ── Where things go ─────────────────────────────────────────────────────────

/** The button of the form that shows. Messages and the bot check stand in front of it, so the fields above never move. */
export function atButton(): HTMLElement | null {
  const shows = (id: string): boolean => { const form = byId(id); return !!form && form.style.display !== 'none'; };
  const form = ['pair-form', 'reset-form', 'verify-form', 'forgot-form', 'register-form', 'twofactor-login-form'].find(shows) ?? 'login-credentials';
  return byId(form)?.querySelector<HTMLElement>('.btn-primary') ?? null;
}

/** Links to the rules of whoever runs this server; nothing when they have set none. */
export function drawTerms(rules: { termsUrl: string | null; privacyUrl: string | null }): void {
  const line = byId<HTMLElement>('auth-terms');
  if (!line) return;
  const link = (address: string, name: string): HTMLAnchorElement => {
    const a = document.createElement('a');
    a.href = address; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = name;
    return a;
  };
  const links = [
    ...(rules.termsUrl ? [link(rules.termsUrl, t('auth_terms'))] : []),
    ...(rules.privacyUrl ? [link(rules.privacyUrl, t('auth_privacy'))] : []),
  ];
  line.hidden = links.length === 0;
  line.replaceChildren(t('auth_terms_note'), ...links.flatMap((a) => [' ', a]));
}

// ── How good a new password is ──────────────────────────────────────────────

export function drawStrength(): void {
  document.querySelectorAll<HTMLElement>('#auth-screen [data-strength-for]').forEach((line) => {
    const password = byId<HTMLInputElement>(line.dataset.strengthFor ?? '')?.value ?? '';
    const name = byId<HTMLInputElement>(line.dataset.strengthName ?? '')?.value ?? '';
    const words = line.querySelector<HTMLElement>('.auth-strength-text');
    const level = password ? passwordStrength(password, name) : null;
    if (level) line.dataset.level = level; else delete line.dataset.level;
    const said = strengthText(password, name);
    // From here on these words are ours: a translation of what the page came with would take the assessment away.
    words?.removeAttribute('data-i18n');
    if (words && words.textContent !== said) words.textContent = said;
  });
}

// ── Connection ──────────────────────────────────────────────────────────────

/** What to say when no answer came: this device has no network, or the server is not reached. */
export function unreachableText(): string {
  return navigator.onLine === false ? t('auth_offline') : t('auth_server_unreachable');
}

function showConnection(problem: string): void {
  const line = byId<HTMLElement>('auth-connection');
  if (!line) return;
  const text = byId<HTMLElement>('auth-connection-text');
  if (text) text.textContent = problem;
  line.hidden = !problem;
}

let asking = false;
/** Asks the server whether it is there; only while the sign-in screen shows. */
export async function checkConnection(): Promise<boolean> {
  const screen = byId<HTMLElement>('auth-screen');
  if (!screen || screen.style.display === 'none') return true;
  if (navigator.onLine === false) { showConnection(t('auth_offline')); return false; }
  if (asking) return true;
  asking = true;
  try {
    const answer = await fetch(`${getAPI()}/api/health`, { cache: 'no-store', credentials: 'omit' });
    const there = answer.status < 500;
    showConnection(there ? '' : t('auth_service_unavailable'));
    return there;
  } catch {
    showConnection(unreachableText());
    return false;
  } finally {
    asking = false;
  }
}

// ── Binding ─────────────────────────────────────────────────────────────────

function tabKeys(event: KeyboardEvent): void {
  const tab = event.target instanceof Element ? event.target.closest<HTMLElement>('.auth-tab') : null;
  if (!tab) return;
  const tabs = [...document.querySelectorAll<HTMLElement>('.auth-tab')];
  const at = tabs.indexOf(tab);
  const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const to = tabs[(next + tabs.length) % tabs.length];
  to?.click();
  to?.focus();
}

function bind(): void {
  const screen = byId<HTMLElement>('auth-screen');
  if (!screen) return;
  // The forms are forms for password managers; what they do is decided by `auth-compat.ts`.
  screen.addEventListener('submit', (event) => event.preventDefault());
  screen.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-auth-action],[data-auth-tab]') : null;
    if (!target) return;
    if (target.dataset.authAction !== 'reveal') hidePasswords();
  });
  screen.addEventListener('change', (event) => {
    const select = event.target instanceof HTMLSelectElement ? event.target : null;
    if (select?.id === 'auth-language') void setLocale(select.value as Locale);
    if (select?.id === 'auth-theme') chooseTheme(select.value);
  });
  screen.addEventListener('keydown', (event) => { capsLock(event); tabKeys(event); });
  screen.addEventListener('keyup', capsLock);
  screen.addEventListener('mousedown', capsLock);
  screen.addEventListener('focusout', (event) => {
    const note = event.target instanceof HTMLInputElement ? byId<HTMLElement>(`${event.target.id}-caps`) : null;
    if (note) note.hidden = true;
  });
  // What was wrong is being corrected.
  screen.addEventListener('input', () => {
    screen.querySelectorAll('[aria-invalid]').forEach((input) => input.removeAttribute('aria-invalid'));
    drawStrength();
  });
  window.addEventListener('offline', () => void checkConnection());
  window.addEventListener('online', () => void checkConnection());
  document.addEventListener('bridge:auth-success', () => { showConnection(''); hidePasswords(); drawStrength(); });
  // Also draws them the first time.
  locale.subscribe(() => { drawPreferences(); hidePasswords(); drawStrength(); });
  document.addEventListener('bridge:theme-changed', drawPreferences);
  if (navigator.onLine === false) void checkConnection();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
else bind();
