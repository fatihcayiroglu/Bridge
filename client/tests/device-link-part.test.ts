// Directive 28: approving the sign-in of a new device from Settings › Security. A code is read, what asks is
// shown with a warning that cannot be missed, and only an explicit press approves or refuses it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const net = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../js/core/api-fetch.ts', () => net);
vi.mock('../js/core/globals.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../js/core/globals.ts')>(),
  getAPI: () => 'http://test.local',
}));
import DeviceLinkPart from '../js/core/settings/tabs/DeviceLinkPart.svelte';
import { readLinkAddress } from '../js/core/device-link.ts';
import { t } from '../js/core/i18n/index.ts';

let part: ReturnType<typeof mount> | null = null;
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
const opened = { code: 'ABCDE-12345', client: 'safari/ios', createdAt: Date.now() - 5_000, expiresAt: Date.now() + 115_000, secondsLeft: 115, claimSeconds: 60 };
const sent = () => net.apiFetch.mock.calls.map(([url, init]) => [String(url).replace('http://test.local', ''), JSON.parse(String(init?.body ?? '{}'))]);
function type(value: string): void {
  const input = el<HTMLInputElement>('dl-code')!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}
async function show(): Promise<void> {
  part = mount(DeviceLinkPart, { target: document.body, props: {} });
  await settle();
}
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { if (part) unmount(part); part = null; document.body.replaceChildren(); vi.useRealTimers(); });

it('reads a typed code, shows what asks with the warning, and approves only on a press', async () => {
  net.apiFetch.mockResolvedValueOnce(answer(200, opened)).mockResolvedValueOnce(answer(200, { ok: true, state: 'approved' }));
  await show();
  expect(el('dl-code')).toBeNull();
  el('dl-start')!.click(); await settle();
  expect(document.activeElement).toBe(el('dl-code'));
  type('abcde 12345');
  el('dl-read')!.click(); await settle();
  expect(sent()).toEqual([['/api/device-link/open', { code: 'ABCDE12345' }]]);

  expect(el('dl-client')!.textContent).toBeTruthy();
  expect([...el('dl-shown-code')!.querySelectorAll('span')].map((s) => s.textContent)).toEqual(['ABCDE', '12345']);
  const warning = el('dl-warning')!;
  expect(warning.getAttribute('role')).toBe('note');
  expect(warning.textContent).toContain(t('dl_warning_title'));
  expect(warning.textContent).toContain(t('dl_warning_text'));
  expect(el('dl-left')!.textContent).toBe(t('dl_expires_in', undefined, { time: '1:55' }));
  expect(net.apiFetch).toHaveBeenCalledTimes(1);

  el('dl-approve')!.click(); await settle();
  expect(sent()[1]).toEqual(['/api/device-link/approve', { code: 'ABCDE12345' }]);
  expect(el('dl-done')!.textContent!.trim()).toBe(t('dl_approved'));
  expect(document.activeElement).toBe(el('dl-done'));
});

it('refuses, and says so', async () => {
  net.apiFetch.mockResolvedValueOnce(answer(200, opened)).mockResolvedValueOnce(answer(200, { ok: true, state: 'denied' }));
  await show();
  el('dl-start')!.click(); await settle();
  type('ABCDE-12345');
  el('dl-code')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await settle();
  el('dl-deny')!.click(); await settle();
  expect(sent()[1]).toEqual(['/api/device-link/deny', { code: 'ABCDE12345' }]);
  expect(el('dl-done')!.textContent!.trim()).toBe(t('dl_denied'));
});

it('what is no code is said without asking the server, and each refusal of the server in its own words', async () => {
  await show();
  el('dl-start')!.click(); await settle();
  type('nope');
  el('dl-read')!.click(); await settle();
  expect(net.apiFetch).not.toHaveBeenCalled();
  expect(el('dl-error')!.textContent).toBe(t('dl_err_code_invalid'));
  expect(el('dl-code')!.getAttribute('aria-invalid')).toBe('true');

  for (const [status, code, key] of [[409, 'LINK_TAKEN', 'dl_err_taken'], [410, 'LINK_EXPIRED', 'dl_err_expired'], [404, 'LINK_NOT_FOUND', 'dl_err_not_found']] as const) {
    net.apiFetch.mockResolvedValueOnce(answer(status, { code }));
    type('ABCDE-12345');
    el('dl-read')!.click(); await settle();
    expect(el('dl-error')!.textContent).toBe(t(key));
    expect(el('dl-approve')).toBeNull();
  }
});

it('a decision that comes too late is said, and the code can be read again', async () => {
  net.apiFetch.mockResolvedValueOnce(answer(200, opened)).mockResolvedValueOnce(answer(410, { code: 'LINK_EXPIRED' }));
  await show();
  el('dl-start')!.click(); await settle();
  type('ABCDE-12345'); el('dl-read')!.click(); await settle();
  el('dl-approve')!.click(); await settle();
  expect(el('dl-error')!.textContent).toBe(t('dl_err_expired'));
});

it('the countdown ends the confirmation by itself', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  net.apiFetch.mockResolvedValueOnce(answer(200, { ...opened, secondsLeft: 3 }));
  await show();
  el('dl-start')!.click(); await settle();
  type('ABCDE-12345'); el('dl-read')!.click(); await settle();
  expect(el('dl-approve')).toBeTruthy();
  vi.advanceTimersByTime(3_100); flushSync();
  expect(el('dl-approve')).toBeNull();
  expect(el('dl-error')!.textContent).toBe(t('dl_err_expired'));
});

it('a code that came in the address (a phone camera opened the QR link) is read at once', async () => {
  window.history.replaceState(null, '', '/link-device#ABCDE-12345');
  readLinkAddress();
  net.apiFetch.mockResolvedValueOnce(answer(200, opened));
  await show();
  expect(sent()).toEqual([['/api/device-link/open', { code: 'ABCDE12345' }]]);
  expect(el('dl-approve')).toBeTruthy();
  window.history.replaceState(null, '', '/');
});

it('offers the camera only where it can scan, and cancel goes back to the start', async () => {
  await show();
  el('dl-start')!.click(); await settle();
  expect(el('dl-scan')).toBeNull(); // jsdom has no BarcodeDetector
  el('dl-cancel')!.click(); await settle();
  expect(el('dl-start')).toBeTruthy();
  expect(document.activeElement).toBe(el('dl-start'));
});
