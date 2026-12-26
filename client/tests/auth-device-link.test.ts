// client/tests/auth-device-link.test.ts
//
// Signing in with a QR code, from the new device's side (directive 28), on the REAL sign-in screen of
// index.html: a code and its picture are shown, the server is asked every two seconds, an approval
// opens the app with the session the server made for this device, and a code that ends or is refused
// says so in words, stops asking and can be renewed. Leaving the panel gives the code up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../js/core/i18n/index.ts';
import { formatLinkCode, hasPendingLinkCode, linkRefusalText, parseLinkCode, readLinkAddress, takePendingLinkCode } from '../js/core/device-link.ts';

vi.mock('../js/core/logger.ts', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../js/core/globals.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../js/core/globals.ts')>(),
  getAPI: () => 'http://test.local',
}));

const SHELL = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');
const AUTH_SCREEN = SHELL.slice(SHELL.indexOf('<div id="auth-screen"'), SHELL.indexOf('<!-- MAIN APP -->'));
const PANEL = '<div id="app" style="display:none"></div><div id="my-avatar"></div><div id="my-username"></div><div id="my-status-dot"></div><div id="my-tag"></div>';
const added: Array<[string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined]> = [];
const nativeAdd = document.addEventListener.bind(document);
const fetchMock = vi.fn();

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers(headers) } as unknown as Response;
}
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const shown = (id: string) => $(`#${id}`).style.display !== 'none';
const status = () => $('#device-link-status').textContent ?? '';
const calls = () => fetchMock.mock.calls.map(([url, init]) => [String(url).replace('http://test.local', ''), init?.body ? JSON.parse(String(init.body)) : undefined]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
const started = (code = 'ABCDE-12345', ttlSeconds = 120) => reply(201, { code, pollToken: 'p'.repeat(43), expiresAt: Date.now() + ttlSeconds * 1000, ttlSeconds, link: `https://x/link-device#${code}`, qrSvg: SVG });

async function freshModule(url = '/'): Promise<typeof import('../js/core/auth-compat.ts')> {
  window.history.replaceState(null, '', url);
  vi.resetModules();
  const mod = await import('../js/core/auth-compat.ts');
  await vi.advanceTimersByTimeAsync(0);
  return mod;
}
async function openPanel(): Promise<void> {
  $('[data-auth-action="qr-login"]').click();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  localStorage.clear();
  document.body.innerHTML = AUTH_SCREEN + PANEL;
  fetchMock.mockReset();
  // Session restore and its friends are not what this suite counts.
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    String(url).includes('/api/device-link/') ? fetchMock(url, init) : Promise.resolve(reply(401, {})));
  vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
    added.push([type, listener, options]);
    nativeAdd(type, listener, options);
  });
});
afterEach(() => {
  for (const [type, listener, options] of added.splice(0)) document.removeEventListener(type, listener, options);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

describe('codes', () => {
  it('are read the way the server reads them and written in two groups', () => {
    expect(parseLinkCode(' abcde-1234o ')).toBe('ABCDE12340');
    expect(parseLinkCode('https://bridge.example/link-device#ABCDE-L2345')).toBe('ABCDE12345');
    expect(parseLinkCode('ABCDE-1234U')).toBeNull();
    expect(parseLinkCode('ABCD')).toBeNull();
    expect(formatLinkCode('abcde12345')).toBe('ABCDE-12345');
  });

  it('every refusal of the server has words of its own, and an unknown one does not show the raw code', () => {
    const codes = ['LINK_EXPIRED', 'LINK_DENIED', 'LINK_TAKEN', 'LINK_DECIDED', 'LINK_NOT_OPENED', 'LINK_REVOKED', 'LINK_CODE_INVALID', 'LINK_NOT_FOUND', 'SIGN_IN_AGAIN'];
    const texts = codes.map((code) => linkRefusalText(code));
    expect(new Set(texts).size).toBe(codes.length);
    for (const text of texts) expect(text).not.toMatch(/^dl_|LINK_/);
    expect(linkRefusalText('SOMETHING_NEW', 500)).toBe(t('dl_err_unavailable'));
    expect(linkRefusalText(undefined, 429)).toBe(t('dl_err_too_many'));
  });

  it('a code in the address leaves the address at once and waits in memory, once', () => {
    window.history.replaceState(null, '', '/link-device#ABCDE-12345');
    expect(readLinkAddress()).toBe(true);
    expect(window.location.pathname + window.location.hash).toBe('/');
    expect(hasPendingLinkCode()).toBe(true);
    expect(takePendingLinkCode()).toBe('ABCDE12345');
    expect(takePendingLinkCode()).toBeNull();
    window.history.replaceState(null, '', '/elsewhere#ABCDE-12345');
    expect(readLinkAddress()).toBe(false);
  });
});

describe('the new device', () => {
  it('shows the code and its picture, says what happens, and opens the app once approved', async () => {
    await freshModule();
    fetchMock
      .mockResolvedValueOnce(started())
      .mockResolvedValueOnce(reply(202, { state: 'waiting' }))
      .mockResolvedValueOnce(reply(202, { state: 'seen' }))
      .mockResolvedValueOnce(reply(200, { token: 'access-linked', user: { _id: 'u1', username: 'alice', displayName: 'Alice' } }));
    await openPanel();

    expect(shown('device-link-form')).toBe(true);
    expect(shown('login-credentials')).toBe(false);
    expect($('#auth-screen').dataset.view).toBe('link');
    expect(document.activeElement).toBe($('#device-link-title'));
    expect([...$('#device-link-code').querySelectorAll('span')].map((s) => s.textContent)).toEqual(['ABCDE', '12345']);
    const picture = $<HTMLImageElement>('#device-link-qr-img');
    expect(picture.hidden).toBe(false);
    expect(picture.src.startsWith('data:image/svg+xml')).toBe(true);
    expect(status()).toBe(t('dl_new_waiting'));
    expect($('#device-link-clock').textContent).toBe(t('dl_expires_in', undefined, { time: '2:00' }));
    expect($<HTMLButtonElement>('#device-link-renew').hidden).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('dl_new_waiting'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('dl_new_seen'));
    expect($('#device-link-clock').textContent).toBe(t('dl_expires_in', undefined, { time: '1:56' }));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(calls()).toEqual([
      ['/api/device-link/start', {}],
      ['/api/device-link/claim', { code: 'ABCDE-12345', pollToken: 'p'.repeat(43) }],
      ['/api/device-link/claim', { code: 'ABCDE-12345', pollToken: 'p'.repeat(43) }],
      ['/api/device-link/claim', { code: 'ABCDE-12345', pollToken: 'p'.repeat(43) }],
    ]);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error' });
    expect(localStorage.getItem('token')).toBe('access-linked');
    expect(shown('auth-screen')).toBe(false);
    expect($('#app').style.display).toBe('flex');
    // Nothing goes on asking after it.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('a code that ends is said to have ended, is dimmed, stops being asked about and can be renewed', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(started('ABCDE-12345', 4)).mockResolvedValue(reply(202, { state: 'waiting' }));
    await openPanel();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(status()).toBe(t('dl_err_expired'));
    expect($('#device-link-qr').dataset.live).toBe('false');
    expect($('#device-link-clock').hidden).toBe(true);
    const renew = $<HTMLButtonElement>('#device-link-renew');
    expect(renew.hidden).toBe(false);
    expect(document.activeElement).toBe(renew);
    const asked = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock.mock.calls.length).toBe(asked);

    fetchMock.mockResolvedValueOnce(started('FGHJK-67890'));
    renew.click();
    await vi.advanceTimersByTimeAsync(0);
    expect([...$('#device-link-code').querySelectorAll('span')].map((s) => s.textContent)).toEqual(['FGHJK', '67890']);
    expect(status()).toBe(t('dl_new_waiting'));
  });

  it('a refusal on the other device is said in words, and nothing signs in', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(reply(410, { code: 'LINK_DENIED' }));
    await openPanel();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('dl_err_denied'));
    expect($('#device-link-status').dataset.tone).toBe('bad');
    expect(localStorage.getItem('token')).toBeNull();
    expect(shown('auth-screen')).toBe(true);
  });

  it('a session ended meanwhile, a lost network and a busy server are each said, and only the last two are asked again', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(started())
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(reply(429, { error: 'slow down' }, { 'Retry-After': '5' }))
      .mockResolvedValueOnce(reply(401, { code: 'LINK_REVOKED' }));
    await openPanel();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('auth_server_unreachable'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(status()).toBe(t('dl_err_revoked'));
  });

  it('Back gives the code up on the server and stops asking', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(started()).mockResolvedValue(reply(204, {}));
    await openPanel();
    $('#device-link-form [data-auth-action="recovery-back"]').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown('device-link-form')).toBe(false);
    expect(shown('login-credentials')).toBe(true);
    expect($('#auth-screen').dataset.view).toBeUndefined();
    expect(calls().at(-1)).toEqual(['/api/device-link/cancel', { code: 'ABCDE-12345', pollToken: 'p'.repeat(43) }]);
    const asked = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });

  it('too many codes asked for says how long to wait', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(reply(429, { error: 'x' }, { 'Retry-After': '42' }));
    await openPanel();
    expect(status()).toBe(t('dl_err_wait', undefined, { seconds: 42 }));
    expect($<HTMLButtonElement>('#device-link-renew').hidden).toBe(false);
  });

  it('a link opened by a camera asks to sign in first when nobody is signed in here', async () => {
    await freshModule('/link-device#ABCDE-12345');
    await vi.advanceTimersByTimeAsync(0);
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
    expect($('#auth-msg').textContent).toBe(t('dl_sign_in_first'));
  });

  it('a busy server is said and asked again; a tab that comes back asks at once', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(started())
      .mockResolvedValueOnce(reply(503, { error: 'busy' }))
      .mockResolvedValueOnce(reply(202, { state: 'waiting' }))
      .mockResolvedValue(reply(202, { state: 'seen' }));
    await openPanel();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('dl_err_unavailable'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status()).toBe(t('dl_new_waiting'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toBe(t('dl_new_seen'));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('no server at all, or an answer that is no code, is said and a new try offered', async () => {
    await freshModule();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await openPanel();
    expect(status()).toBe(t('auth_server_unreachable'));
    expect($<HTMLButtonElement>('#device-link-renew').hidden).toBe(false);

    fetchMock.mockResolvedValueOnce(reply(201, { nothing: true }));
    $('#device-link-renew').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toBe(t('dl_err_unavailable'));

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    $('#device-link-renew').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toBe(t('auth_offline'));
  });

  it('a picture that is no SVG is not shown; the letters still are', async () => {
    await freshModule();
    fetchMock.mockResolvedValueOnce(reply(201, { code: 'ABCDE-12345', pollToken: 'p'.repeat(43), ttlSeconds: 120, qrSvg: '<img src=x onerror=alert(1)>' }))
      .mockResolvedValue(reply(202, { state: 'waiting' }));
    await openPanel();
    expect($<HTMLImageElement>('#device-link-qr-img').hidden).toBe(true);
    expect($('#device-link-code').textContent).toBe('ABCDE12345');
  });
});
