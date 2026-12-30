// The two halves of signing in with another device: what is shown and asked for, and what must never be shown.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ api: vi.fn(), confirm: vi.fn(), toast: vi.fn() }));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: h.api }));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: h.confirm }));
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => '' }));
vi.mock('../js/core/bridge-registry.ts', () => ({ BridgeRegistry: { has: () => true, call: h.toast } }));

import { SUPPORTED_LOCALES, locale, setLocale, t, type Locale } from '../js/core/i18n/index.ts';
import { answerCode, startPairing, stopPairing, tidyCode } from '../js/core/pairing.ts';

const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const asked = { secret: 's'.repeat(43), code: 'BCDFGHJK', rows: ['101', '010', '111'], seconds: 120 };
const byId = (id: string) => document.getElementById(id)!;
let net: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="pair-form"><div id="pair-squares"></div><p id="pair-code"></p><p id="pair-left"></p><p id="pair-state"></p><button id="pair-again" hidden></button></div><p id="pair-scanned" hidden></p>';
  net = vi.fn(async () => answer(200)); vi.stubGlobal('fetch', net);
  for (const mock of Object.values(h)) mock.mockReset();
});
afterEach(() => { stopPairing(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the new device', () => {
  it('shows squares and letters but not the secret, waits, and enters once', async () => {
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(answer(202)).mockResolvedValueOnce(answer(200, { token: 'T', user: { id: 'u' } }));
    const enter = vi.fn(async () => undefined);
    await startPairing(enter);
    expect(byId('pair-code').textContent).toBe('BCDF-GHJK');
    expect(byId('pair-squares').querySelector('path')!.getAttribute('d')).toBe('M0 0h1v1h-1zM2 0h1v1h-1zM1 1h1v1h-1zM0 2h3v1h-3z');
    expect(document.body.innerHTML).not.toContain(asked.secret);
    await vi.advanceTimersByTimeAsync(2000);
    expect(enter).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(enter).toHaveBeenCalledExactlyOnceWith({ token: 'T', user: { id: 'u' } });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(net).toHaveBeenCalledTimes(3);
    expect(JSON.parse(net.mock.calls[1]![1].body)).toEqual({ secret: asked.secret });
  });

  const paths = () => net.mock.calls.map(([url]) => String(url).split('/').pop());
  const waits = (seconds = 100) => answer(202, { waiting: true, seconds });

  it('a busy or unwell server, a refusal, a code that is over and a lost line are each said, and end or wait as they should', async () => {
    net.mockResolvedValueOnce(answer(429));
    await startPairing(vi.fn());
    expect(byId('pair-state').textContent).toBe(t('auth_too_many_attempts'));
    expect(byId('pair-again').hidden).toBe(false);
    net.mockResolvedValueOnce(answer(503));
    await startPairing(vi.fn());
    expect(byId('pair-state').textContent).toBe(t('auth_service_unavailable'));
    net.mockRejectedValueOnce(new TypeError('offline'));
    await startPairing(vi.fn());
    expect(byId('pair-state').textContent).toBe(t('auth_server_unreachable'));
    // Refused on the other device: over, and the code is gone.
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(answer(403));
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_refused'));
    expect(byId('pair-code').textContent).toBe('');
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(answer(410));
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_over'));
    // A lost line is said and asked again while the code holds; then it goes on waiting.
    net.mockResolvedValueOnce(answer(200, asked)).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(answer(500)).mockResolvedValue(waits());
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_lost'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_lost'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_waiting'));
  });

  it('counts down by what the server says, never upwards', async () => {
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(waits(60)).mockResolvedValue(waits(9999));
    await startPairing(vi.fn());
    expect(byId('pair-left').textContent).toMatch(/2:00/);
    await vi.advanceTimersByTimeAsync(3000);
    expect(byId('pair-left').textContent).toMatch(/0:59/);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(byId('pair-left').textContent).toMatch(/0:49/);
  });

  it('says when the other device has read the code, and asks at once when the page comes back', async () => {
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(waits()).mockResolvedValue(answer(202, { waiting: true, read: true, seconds: 90 }));
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-state').textContent).toBe(t('pair_waiting'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(byId('pair-state').textContent).toBe(t('pair_seen'));
    expect(paths()).toEqual(['begin', 'collect', 'collect']);
    // Coming back does not start a second round of questions beside the first.
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths()).toHaveLength(4);
  });

  it('says everything in the language that is chosen, at once and without starting the time again', async () => {
    net.mockResolvedValueOnce(answer(200, asked)).mockImplementation(async () => waits(9999));
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(7300);
    const before = locale.current, calls = net.mock.calls.length;
    const seen = new Set<string>();
    for (const one of Object.keys(SUPPORTED_LOCALES) as Locale[]) {
      await setLocale(one);
      // No second goes by in between: the timer has not run again.
      expect(byId('pair-left').textContent, one).toBe(t('auth_wait_left', undefined, { time: '1:53' }));
      expect(byId('pair-state').textContent, one).toBe(t('pair_waiting'));
      expect(byId('pair-squares').firstElementChild!.getAttribute('aria-label'), one).toBe(t('pair_squares'));
      seen.add(byId('pair-left').textContent!);
    }
    expect(seen.size).toBe(10);
    expect(net).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1000);
    expect(byId('pair-left').textContent).toContain('1:52');
    await setLocale(before);
  });

  it.each([
    ['refused', async () => answer(403), 'pair_refused'],
    ['over', async () => answer(410), 'pair_over'],
    ['without a connection', () => Promise.reject(new TypeError('offline')), 'pair_lost'],
  ])('what is said when it is %s follows the language as well', async (_what, next, key) => {
    net.mockResolvedValueOnce(answer(200, asked)).mockImplementation(next);
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    const before = locale.current;
    for (const one of Object.keys(SUPPORTED_LOCALES) as Locale[]) {
      await setLocale(one);
      expect(byId('pair-state').textContent, one).toBe(t(key));
      expect(t(key), one).not.toBe(key);
    }
    await setLocale(before);
  });

  it.each([[403], [410]])('ends at %i: the code is taken away and a new one offered', async (status) => {
    net.mockResolvedValueOnce(answer(200, asked)).mockResolvedValueOnce(answer(status));
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-code').textContent).toBe('');
    expect(byId('pair-left').textContent).toBe('');
    expect(byId('pair-again').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(net).toHaveBeenCalledTimes(2);
  });

  it.each([['the network', () => Promise.reject(new TypeError('offline'))], ['the server', async () => answer(503)]])('says that %s is away, goes on after it, and stops when the time is over', async (_what, away) => {
    net.mockResolvedValueOnce(answer(200, asked)).mockImplementationOnce(away).mockResolvedValueOnce(waits()).mockImplementation(away);
    await startPairing(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-form').dataset.state).toBe('lost');
    await vi.advanceTimersByTimeAsync(2000);
    expect(byId('pair-form').dataset.state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(130_000);
    expect(byId('pair-form').dataset.state).toBe('over');
    const calls = net.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(net).toHaveBeenCalledTimes(calls);
  });

  it('a slow answer is not asked for twice, is told, and still counts', async () => {
    let give!: (r: Response) => void;
    net.mockResolvedValueOnce(answer(200, asked)).mockReturnValueOnce(new Promise((done) => { give = done; }));
    const enter = vi.fn(async () => undefined);
    await startPairing(enter);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(net).toHaveBeenCalledTimes(2);
    expect(byId('pair-form').dataset.state).toBe('lost');
    give(answer(200, { token: 'T', user: { id: 'u' } }));
    await vi.advanceTimersByTimeAsync(10);
    expect(enter).toHaveBeenCalledOnce();
    expect(byId('pair-form').dataset.state).toBe('entering');
  });

  it('nobody is signed in after the screen was left, and the code is given up', async () => {
    let give!: (r: Response) => void;
    net.mockResolvedValueOnce(answer(200, asked)).mockReturnValueOnce(new Promise((done) => { give = done; })).mockResolvedValue(answer(200));
    const enter = vi.fn();
    await startPairing(enter);
    await vi.advanceTimersByTimeAsync(2000);
    stopPairing();
    give(answer(200, { token: 'T', user: { id: 'u' } }));
    await vi.advanceTimersByTimeAsync(10);
    expect(enter).not.toHaveBeenCalled();
    expect(paths()).toEqual(['begin', 'collect', 'cancel']);
    stopPairing();
    expect(net).toHaveBeenCalledTimes(3);
  });

  it('a new code replaces the one before', async () => {
    net.mockImplementation(async (url: string) => (String(url).endsWith('begin') ? answer(200, asked) : waits()));
    await startPairing(vi.fn());
    await startPairing(vi.fn());
    expect(JSON.parse(net.mock.calls[1]![1].body)).toEqual({ previous: asked.secret });
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths()).toEqual(['begin', 'begin', 'collect']);
  });

  it.each([
    ['too many were asked for', async () => answer(429), 'auth_too_many_attempts'],
    ['the server does not give one', async () => answer(503), 'auth_service_unavailable'],
    ['the server is not reached', () => Promise.reject(new TypeError('offline')), 'auth_server_unreachable'],
  ])('says why there is no code when %s, and offers to try again', async (_what, begin, key) => {
    net.mockImplementation(begin);
    await startPairing(vi.fn());
    expect(byId('pair-state').textContent).toBe(t(key));
    expect(byId('pair-code').textContent).toBe('');
    expect(byId('pair-again').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(net).toHaveBeenCalledOnce();
  });

  it('a code that comes after the screen was left is given up and never shown', async () => {
    let give!: (r: Response) => void;
    net.mockReturnValueOnce(new Promise((done) => { give = done; }));
    const started = startPairing(vi.fn());
    stopPairing();
    give(answer(200, asked));
    await started;
    expect(paths()).toEqual(['begin', 'cancel']);
    expect(JSON.parse(net.mock.calls[1]![1].body)).toEqual({ secret: asked.secret });
    expect(byId('pair-code').textContent).toBe('');
  });

  it('a page that is put away gives its code up and does not show it when it comes back', async () => {
    net.mockResolvedValueOnce(answer(200, asked));
    await startPairing(vi.fn());
    window.dispatchEvent(new Event('pagehide'));
    expect(paths()).toEqual(['begin', 'cancel']);
    expect([byId('pair-code').textContent, byId('pair-form').dataset.state]).toEqual(['', 'over']);
    // Without a code there is nothing to give up.
    window.dispatchEvent(new Event('pagehide'));
    expect(net).toHaveBeenCalledTimes(2);
  });
});

describe('the device that is signed in', () => {
  const paths = () => h.api.mock.calls.map(([url]) => String(url));

  it('says who asks and with which code before anything is allowed', async () => {
    h.api.mockResolvedValueOnce(answer(200, { client: 'firefox/linux', request: 'r1' })).mockResolvedValueOnce(answer(200, { ok: true }));
    h.confirm.mockResolvedValue(true);
    expect((await answerCode(' bcdf-ghjk ')).ok).toBe(true);
    expect(h.confirm.mock.calls[0]![0].message).toMatch(/Firefox · Linux/);
    expect(h.confirm.mock.calls[0]![0].warning).toMatch(/BCDF-GHJK/);
    expect(paths()).toEqual(['/api/pair/look', '/api/pair/allow']);
    expect(JSON.parse(h.api.mock.calls[1]![1].body)).toEqual({ code: 'BCDFGHJK', request: 'r1' });
  });

  it('warns when the device is in another network, and asks one question at a time', async () => {
    h.api.mockImplementation(async () => answer(200, { client: null, request: 'r1', otherNetwork: true }));
    let decide!: (yes: boolean) => void;
    h.confirm.mockReturnValue(new Promise((done) => { decide = done; }));
    const first = answerCode('BCDFGHJK');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.confirm.mock.calls[0]![0].warning.split('\n\n')).toHaveLength(2);
    expect((await answerCode('BCDFGHJL')).ok).toBe(false);
    expect(h.confirm).toHaveBeenCalledOnce();
    decide(false);
    expect((await first).ok).toBe(true);
  });

  it.each([['PAIRING_TAKEN', 'pair_taken'], ['PAIRING_SIGN_IN_AGAIN', 'pair_sign_in_again']])('%s is said in words of its own', async (code, words) => {
    h.api.mockResolvedValue(answer(409, { code }));
    expect(await answerCode('BCDFGHJK')).toEqual({ ok: false, text: t(words) });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('takes the whole link, as a camera or the clipboard gives it', () => {
    expect(tidyCode('https://bridge.example/#pair=bcdf-ghjk')).toBe('BCDFGHJK');
    expect(tidyCode('https://bridge.example/#other=BCDFGHJK')).toBeNull();
  });

  it('a refusal spends the code', async () => {
    h.api.mockResolvedValue(answer(200, { client: null }));
    h.confirm.mockResolvedValue(false);
    await answerCode('BCDFGHJK');
    expect(paths()).toEqual(['/api/pair/look', '/api/pair/refuse']);
  });

  it('does not ask the server about what cannot be a code, nor the person about an unknown one', async () => {
    for (const wrong of ['', 'AEIOUAEI', 'BCDFGHJ', 'BCDFGHJKL', '<img>']) { expect(tidyCode(wrong)).toBeNull(); expect((await answerCode(wrong)).ok).toBe(false); }
    expect(h.api).not.toHaveBeenCalled();
    h.api.mockResolvedValue(answer(410));
    expect((await answerCode('BCDFGHJK')).ok).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it.each([[410, 'pair_unknown'], [429, 'auth_too_many_attempts'], [500, 'pair_failed']])('does not say that it was allowed when the server answers %i', async (status, key) => {
    h.api.mockResolvedValueOnce(answer(200, { client: null, request: 'r1' })).mockResolvedValueOnce(answer(status));
    h.confirm.mockResolvedValue(true);
    expect(await answerCode('BCDFGHJK')).toEqual({ ok: false, text: t(key) });
  });

  it('without a connection it says so, and the next code can be answered', async () => {
    h.api.mockRejectedValueOnce(new TypeError('offline'));
    expect(await answerCode('BCDFGHJK')).toEqual({ ok: false, text: t('ui_sunucuya_ulasilamadi') });
    h.api.mockResolvedValue(answer(200, { client: null }));
    h.confirm.mockResolvedValue(false);
    expect((await answerCode('BCDFGHJK')).ok).toBe(true);
  });

  it('a scanned link is forgotten when the person signs out: it is not answered for the next one', async () => {
    window.location.hash = '#pair=BCDFGHJK';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    expect(byId('pair-scanned').hidden).toBe(true);
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.api).not.toHaveBeenCalled();
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
  });

  it('a scanned link waits for the sign-in and leaves the address at once', async () => {
    h.api.mockResolvedValue(answer(200, { client: null }));
    h.confirm.mockResolvedValue(false);
    window.location.hash = '#pair=BCDFGHJK';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(window.location.hash).toBe('');
    expect(byId('pair-scanned').hidden).toBe(false);
    expect(h.api).not.toHaveBeenCalled();
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    await vi.advanceTimersByTimeAsync(10);
    expect(paths()[0]).toBe('/api/pair/look');
    expect(byId('pair-scanned').hidden).toBe(true);
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.confirm).toHaveBeenCalledTimes(1);
  });
});
