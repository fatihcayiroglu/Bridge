// client/js/core/auth-captcha.ts
// What this Bridge server asks of somebody who signs in or registers: an email address, its rules to read, and the bot
// check when whoever runs it has switched one on. Asked for when it is needed, not with every start.
// The scripts of the two providers are the only ones from elsewhere; the content policy lets them in only with the
// check switched on (server/app/createApp.ts).

import { getAPI } from './globals.ts';
import { locale } from './i18n/index.ts';
import { createLogger } from './logger.ts';

const log = createLogger('AuthCaptcha');

export interface SignUpRules {
  enabled: boolean;
  provider: 'none' | 'hcaptcha' | 'turnstile';
  sitekey: string;
  emailRequired: boolean;
  termsUrl: string | null;
  privacyUrl: string | null;
}

interface Widget {
  render(place: HTMLElement, options: Record<string, unknown>): string | undefined;
  getResponse(id?: string): string | undefined;
  remove(id?: string): void;
}

const SCRIPTS = {
  hcaptcha: 'https://js.hcaptcha.com/1/api.js?render=explicit&recaptchacompat=off',
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
} as const;

const webAddress = (value: unknown): string | null =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;

let rules: Promise<SignUpRules | null> | null = null;
let known: SignUpRules | null = null;

/** What the server has already said; asking takes a moment that a pressed button does not have. */
export const knownSignUpRules = (): SignUpRules | null => known;

async function ask(): Promise<SignUpRules | null> {
  try {
    const answer = await fetch(`${getAPI()}/api/captcha-config`, { headers: { Accept: 'application/json' }, credentials: 'omit' });
    if (!answer.ok) return null;
    const body = await answer.json() as Record<string, unknown>;
    const provider = body.provider === 'hcaptcha' || body.provider === 'turnstile' ? body.provider : 'none';
    return {
      enabled: body.enabled === true && provider !== 'none',
      provider,
      sitekey: typeof body.sitekey === 'string' ? body.sitekey : '',
      emailRequired: body.emailRequired === true,
      termsUrl: webAddress(body.termsUrl),
      privacyUrl: webAddress(body.privacyUrl),
    };
  } catch {
    return null;
  }
}

/** Null when the server could not be asked; the next call asks again. */
export function signUpRules(): Promise<SignUpRules | null> {
  rules ??= ask().then((found) => { known = found; if (!found) rules = null; return found; });
  return rules;
}

const loading = new Map<string, Promise<void>>();
function load(source: string): Promise<void> {
  const known = loading.get(source);
  if (known) return known;
  const wait = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = source;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => { loading.delete(source); script.remove(); reject(new Error('bot check script')); };
    document.head.append(script);
  });
  loading.set(source, wait);
  return wait;
}

let shown: { widget: Widget; id: string | undefined } | null = null;

/** Draws the check in front of this button, a new one each time: an answer counts once. False when it cannot be drawn. */
export async function showCaptcha(button: Element | null | undefined): Promise<boolean> {
  const wrap = document.getElementById('captcha-widget-wrap');
  const found = await signUpRules();
  if (!wrap || !button || !found?.enabled || found.provider === 'none') return false;
  hideCaptcha();
  try {
    await load(SCRIPTS[found.provider]);
    const widget = (globalThis as unknown as Record<string, Widget | undefined>)[found.provider];
    if (!widget) return false;
    button.before(wrap);
    wrap.hidden = false;
    const place = document.createElement('div');
    document.getElementById('captcha-widget')?.replaceChildren(place);
    const language = locale.current;
    shown = {
      widget,
      id: widget.render(place, {
        sitekey: found.sitekey, hl: language, language,
        theme: document.documentElement.style.colorScheme === 'light' ? 'light' : 'dark',
      }),
    };
    return true;
  } catch (error) {
    log.warn('The bot check could not be loaded', error);
    hideCaptcha();
    return false;
  }
}

export function hideCaptcha(): void {
  try { shown?.widget.remove(shown.id); } catch { /* already gone */ }
  shown = null;
  const wrap = document.getElementById('captcha-widget-wrap');
  if (wrap) wrap.hidden = true;
}

/** What the person has solved, for the next request. */
export function captchaToken(): string {
  try { return shown?.widget.getResponse(shown.id) ?? ''; } catch { return ''; }
}
