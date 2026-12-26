// The rules of a server for signing in and up, and its bot check (js/core/auth-captcha.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Module = typeof import('../js/core/auth-captcha.ts');
const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let fetcher: ReturnType<typeof vi.fn>;

async function fresh(): Promise<Module> {
  vi.resetModules();
  return import('../js/core/auth-captcha.ts');
}
function page(): HTMLButtonElement {
  document.body.innerHTML = '<div id="captcha-widget-wrap" hidden><div id="captcha-widget"></div></div><form><button id="go">Go</button></form>';
  return document.getElementById('go') as HTMLButtonElement;
}
/** The provider's script: loads at once and leaves its widget on window. */
function scripts(widget: Record<string, unknown> | null, fail = false): void {
  vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
    const script = nodes[0] as HTMLScriptElement;
    queueMicrotask(() => {
      if (fail) { script.onerror?.(new Event('error')); return; }
      if (widget) Object.assign(globalThis, { hcaptcha: widget, turnstile: widget });
      script.onload?.(new Event('load'));
    });
  });
}

beforeEach(() => {
  fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).hcaptcha;
  delete (globalThis as Record<string, unknown>).turnstile;
  document.body.innerHTML = '';
  document.documentElement.style.colorScheme = '';
});

describe('the rules', () => {
  it('are read once, as far as they make sense', async () => {
    const m = await fresh();
    expect(m.knownSignUpRules()).toBeNull();
    fetcher.mockResolvedValue(answer({ enabled: true, provider: 'turnstile', sitekey: 'k', emailRequired: true, termsUrl: 'https://x/terms', privacyUrl: 'javascript:alert(1)' }));
    const rules = await m.signUpRules();
    expect(rules).toEqual({ enabled: true, provider: 'turnstile', sitekey: 'k', emailRequired: true, termsUrl: 'https://x/terms', privacyUrl: null });
    await m.signUpRules();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(m.knownSignUpRules()).toEqual(rules);
  });

  it('turn a check that names no provider off', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(answer({ enabled: true, provider: 'recaptcha', sitekey: 5 }));
    expect(await m.signUpRules()).toEqual({ enabled: false, provider: 'none', sitekey: '', emailRequired: false, termsUrl: null, privacyUrl: null });
  });

  it('are asked again when the server could not be asked', async () => {
    const m = await fresh();
    fetcher.mockResolvedValueOnce(answer({}, 503)).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(answer({ provider: 'hcaptcha' }));
    expect(await m.signUpRules()).toBeNull();
    expect(await m.signUpRules()).toBeNull();
    expect((await m.signUpRules())?.provider).toBe('hcaptcha');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe('the bot check', () => {
  const on = (provider = 'hcaptcha') => answer({ enabled: true, provider, sitekey: 'site' });

  it('is not drawn when it is off, or there is nowhere to draw it', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(answer({ enabled: false }));
    expect(await m.showCaptcha(page())).toBe(false);
    const n = await fresh();
    fetcher.mockResolvedValue(on());
    expect(await n.showCaptcha(null)).toBe(false);
    document.body.innerHTML = '';
    expect(await n.showCaptcha(document.createElement('button'))).toBe(false);
  });

  it('is drawn before the button, new each time, in the theme of the page', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(on());
    const widget = { render: vi.fn(() => 'w1'), getResponse: vi.fn(() => 'token'), remove: vi.fn() };
    scripts(widget);
    const go = page();
    document.documentElement.style.colorScheme = 'light';
    expect(await m.showCaptcha(go)).toBe(true);
    const wrap = document.getElementById('captcha-widget-wrap')!;
    expect(wrap.hidden).toBe(false);
    expect(wrap.nextElementSibling).toBe(go);
    expect(widget.render).toHaveBeenCalledWith(expect.any(HTMLDivElement), expect.objectContaining({ sitekey: 'site', theme: 'light' }));
    expect(m.captchaToken()).toBe('token');
    document.documentElement.style.colorScheme = 'dark';
    expect(await m.showCaptcha(go)).toBe(true);
    expect(widget.remove).toHaveBeenCalledWith('w1');
    expect(widget.render).toHaveBeenLastCalledWith(expect.any(HTMLDivElement), expect.objectContaining({ theme: 'dark' }));
    // The script is fetched once.
    expect(document.head.append).toHaveBeenCalledTimes(1);
    m.hideCaptcha();
    expect(wrap.hidden).toBe(true);
    expect(m.captchaToken()).toBe('');
  });

  it('gives nothing when the widget breaks, and is hidden without one', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(on('turnstile'));
    const widget = { render: vi.fn(() => undefined), getResponse: vi.fn(() => { throw new Error('gone'); }), remove: vi.fn(() => { throw new Error('gone'); }) };
    scripts(widget);
    expect(await m.showCaptcha(page())).toBe(true);
    expect(m.captchaToken()).toBe('');
    m.hideCaptcha();
    document.body.innerHTML = '';
    m.hideCaptcha();
  });

  it('is not shown when its script does not load or leaves nothing behind, and loads again the next time', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(on());
    scripts(null, true);
    expect(await m.showCaptcha(page())).toBe(false);
    expect(document.getElementById('captcha-widget-wrap')!.hidden).toBe(true);
    vi.restoreAllMocks();
    scripts(null);
    expect(await m.showCaptcha(page())).toBe(false);
    expect(document.head.append).toHaveBeenCalledTimes(1);
  });

  it('draws in a page without a place for the widget itself', async () => {
    const m = await fresh();
    fetcher.mockResolvedValue(on());
    const widget = { render: vi.fn(() => 'w'), getResponse: vi.fn(() => undefined), remove: vi.fn() };
    scripts(widget);
    document.body.innerHTML = '<div id="captcha-widget-wrap" hidden></div><button id="go">Go</button>';
    expect(await m.showCaptcha(document.getElementById('go'))).toBe(true);
    expect(m.captchaToken()).toBe('');
  });
});
