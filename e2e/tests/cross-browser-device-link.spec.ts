// e2e/tests/cross-browser-device-link.spec.ts
//
// SIGNING IN WITH A QR CODE (directive 28), against the real server, in Chromium, Firefox and WebKit.
//
//   · the whole way: a new browser shows a code, a signed-in browser reads it, sees what asks and the
//     warning, approves, and the new browser is in; the same code then gives nothing again
//   · refused, and ended: the new browser says so in words and offers a new code
//   · every theme (WebKit's AMOLED included) and size from 320×568 and 568×320 up to 4K and 8K: nothing
//     leaves the card or the window, nothing has to be scrolled to, the QR code is whole and square
//   · every language: the panel and its refusals are in that language, never a raw key
//   · axe finds no unreadable text on the panel nor on the approval with its warning
//
// Pictures differ between systems and fonts, so what a picture would show is measured instead.
// Playwright's WebKit is not Safari on a real device, and a camera is not used: the code is typed.

import { test, expect, type Browser, type Page } from '@playwright/test';
import { registerFreshUser, loginViaUI } from '../helpers/bridge';
const AxeBuilder = require('@axe-core/playwright').default;

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'] as const;
const LOCALES = ['tr', 'en', 'de', 'es', 'fr', 'pt', 'ru', 'ja', 'ko', 'zh'] as const;
const SIZES = [
  { width: 320, height: 568 }, { width: 568, height: 320 }, { width: 390, height: 844 }, { width: 768, height: 1024 },
  { width: 1280, height: 800 }, { width: 1920, height: 1080 }, { width: 3840, height: 2160 }, { width: 7680, height: 4320 },
];

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' } as Parameters<typeof test.use>[0]);

async function newDevice(browser: Browser, theme?: string): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  if (theme) await page.addInitScript((chosen: string) => localStorage.setItem('bridge:theme:v1', chosen), theme);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#l-username')).toBeVisible({ timeout: 20_000 });
  return page;
}

async function showCode(page: Page): Promise<string> {
  await page.locator('[data-auth-action="qr-login"]').click();
  await expect(page.getByTestId('device-link-form')).toBeVisible();
  await expect(page.getByTestId('device-link-qr')).toBeVisible({ timeout: 15_000 });
  const code = (await page.getByTestId('device-link-code').innerText()).replace(/\s+/g, '-');
  expect(code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  return code;
}

async function openApproval(page: Page): Promise<void> {
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-security').click();
  await expect(page.getByTestId('sec-device-link')).toBeVisible({ timeout: 15_000 });
}

async function signedInPage(browser: Browser, label: string): Promise<{ page: Page; username: string }> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const { token, username, password } = await registerFreshUser(context.request, label);
  const id = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).id as string;
  await page.addInitScript((who: string) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${who}`, 'done');
  }, id);
  await loginViaUI(page, username, password);
  await openApproval(page);
  return { page, username };
}

async function readCode(page: Page, code: string): Promise<void> {
  const part = page.getByTestId('sec-device-link');
  if (await part.getByTestId('dl-start').count()) await part.getByTestId('dl-start').click();
  if (await part.getByTestId('dl-again').count()) await part.getByTestId('dl-again').click();
  await part.getByTestId('dl-code').fill(code);
  await part.getByTestId('dl-read').click();
}

/** Everything wrong with how the panel lies, in words. An empty list is a good panel. */
const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const screen = document.getElementById('auth-screen')!;
  const card = document.querySelector<HTMLElement>('.auth-card')!;
  const box = card.getBoundingClientRect();
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  if (screen.scrollHeight > screen.clientHeight + 1) out.push(`it has to be scrolled (${screen.scrollHeight} > ${screen.clientHeight})`);
  if (box.left < -0.5 || box.right > innerWidth + 0.5) out.push('the card leaves the window');
  const qr = document.getElementById('device-link-qr-img')!.getBoundingClientRect();
  if (Math.abs(qr.width - qr.height) > 1) out.push(`the QR code is not square (${qr.width}×${qr.height})`);
  if (qr.width < 120) out.push(`the QR code is too small to read (${qr.width})`);
  if (qr.top < -0.5 || qr.bottom > innerHeight + 0.5 || qr.left < -0.5 || qr.right > innerWidth + 0.5) out.push('the QR code is not whole on the screen');
  for (const part of document.querySelectorAll<HTMLElement>('#device-link-form h2, #device-link-form p, #device-link-form li, #device-link-form button, #device-link-form output, #device-link-form img')) {
    const at = part.getBoundingClientRect();
    if (!at.width || getComputedStyle(part).display === 'none') continue;
    const what = `${part.dataset.testid ?? part.id ?? part.tagName} "${(part.textContent ?? '').trim().slice(0, 30)}"`;
    if (at.left < box.left - 0.5 || at.right > box.right + 0.5) out.push(`${what} leaves the card`);
    if (part.scrollWidth > part.clientWidth + 1 && part.tagName !== 'IMG') out.push(`${what} is cut`);
    if (part.tagName === 'BUTTON' && at.height < 40) out.push(`${what} is too small to press`);
    if (/\bdl_[a-z_]+\b/.test(part.textContent ?? '')) out.push(`${what} shows a raw key`);
  }
  return out;
});

const luminance = (page: Page, selector: string) => page.evaluate((sel: string) => {
  const [r, g, b] = (getComputedStyle(document.querySelector(sel)!).backgroundColor.match(/[\d.]+/g) ?? ['0', '0', '0']).map(Number);
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}, selector);

test('a new browser is signed in by a signed-in one that read its code, once', async ({ browser }) => {
  test.setTimeout(120_000);
  const fresh = await newDevice(browser);
  const code = await showCode(fresh);
  await expect(fresh.getByTestId('device-link-status')).not.toBeEmpty();
  const { page: approver, username } = await signedInPage(browser, 'qrlink');

  await readCode(approver, code);
  const part = approver.getByTestId('sec-device-link');
  await expect(part.getByTestId('dl-shown-code')).toHaveText(code.replace('-', ''));
  const warning = part.getByTestId('dl-warning');
  await expect(warning).toBeVisible();
  // What was read on the other device is said on this one before anything is decided.
  await expect(fresh.getByTestId('device-link-status')).toHaveAttribute('data-tone', 'good', { timeout: 10_000 });
  await part.getByTestId('dl-approve').click();
  await expect(part.getByTestId('dl-done')).toBeVisible();

  await expect(fresh.locator('#app')).toBeVisible({ timeout: 20_000 });
  const me = await fresh.evaluate(async (api: string) => {
    const res = await fetch(`${api}/api/me`, { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } });
    return (await res.json() as { username?: string }).username;
  }, BASE);
  expect(me).toBe(username);

  // The same code is no way in a second time.
  await readCode(approver, code);
  await expect(part.getByTestId('dl-error')).toBeVisible();
  await fresh.context().close();
  await approver.context().close();
});

test('refused, the new browser says so and offers a new code', async ({ browser }) => {
  test.setTimeout(120_000);
  const fresh = await newDevice(browser);
  const code = await showCode(fresh);
  const { page: approver } = await signedInPage(browser, 'qrdeny');
  await readCode(approver, code);
  await approver.getByTestId('dl-deny').click();
  await expect(approver.getByTestId('dl-done')).toBeVisible();
  await expect(fresh.getByTestId('device-link-status')).toHaveAttribute('data-tone', 'bad', { timeout: 10_000 });
  await expect(fresh.getByTestId('device-link-renew')).toBeVisible();
  await expect(fresh.locator('#app')).toBeHidden();
  const before = await fresh.getByTestId('device-link-code').innerText();
  await fresh.getByTestId('device-link-renew').click();
  await expect(fresh.getByTestId('device-link-code')).not.toHaveText(before);
  await fresh.context().close();
  await approver.context().close();
});

test('the panel lies well in every theme and size, and reads well', async ({ browser }) => {
  test.setTimeout(600_000);
  for (const theme of THEMES) {
    const page = await newDevice(browser, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await showCode(page);
    // AMOLED and the dark themes stay dark in every engine; light stays light.
    const card = await luminance(page, '.auth-card');
    if (theme === 'light') expect(card, theme).toBeGreaterThan(0.6);
    else expect(card, theme).toBeLessThan(0.08);
    if (theme === 'amoled') expect(await luminance(page, '#auth-screen'), 'amoled ground').toBeLessThan(0.01);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.waitForTimeout(150);
      expect(await faults(page), `${theme} ${size.width}×${size.height}`).toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const seen = await new AxeBuilder({ page }).include('#device-link-form')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(seen.violations.map((v: { id: string }) => v.id), theme).toEqual([]);
    await page.context().close();
  }
});

test('AMOLED chosen on the sign-in screen holds, also after a reload', async ({ browser }) => {
  const page = await newDevice(browser);
  await page.locator('#auth-theme').selectOption('amoled');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'amoled');
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'amoled');
  expect(await luminance(page, '#auth-screen')).toBeLessThan(0.01);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'amoled');
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'amoled');
  expect(await luminance(page, '#auth-screen')).toBeLessThan(0.01);
  await showCode(page);
  expect(await luminance(page, '.auth-card')).toBeLessThan(0.02);
  await page.context().close();
});

test('every language: the panel, its countdown and an ended code are in that language', async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await newDevice(browser);
  // A code that lasts three seconds, so that its end is seen without waiting two minutes.
  await page.route('**/api/device-link/start', async (route) => {
    const res = await route.fetch();
    const body = await res.json() as Record<string, unknown>;
    await route.fulfill({ response: res, json: { ...body, ttlSeconds: 3 } });
  });
  const titles = new Set<string>();
  const ended = new Set<string>();
  for (const locale of LOCALES) {
    await page.locator('#auth-language').selectOption(locale);
    await expect(page.locator('html')).toHaveAttribute('lang', new RegExp(`^${locale}`));
    await showCode(page);
    const title = await page.locator('#device-link-title').innerText();
    expect(title).not.toMatch(/dl_/);
    titles.add(title);
    await expect(page.getByTestId('device-link-renew')).toBeVisible({ timeout: 10_000 });
    const said = await page.getByTestId('device-link-status').innerText();
    expect(said).not.toMatch(/dl_|LINK_/);
    ended.add(said);
    expect(await faults(page), locale).toEqual([]);
    await page.getByTestId('device-link-back').click();
  }
  expect(titles.size).toBe(LOCALES.length);
  expect(ended.size).toBe(LOCALES.length);
  await page.context().close();
});

test('the approval and its warning read well in every theme, at phone and desktop sizes', async ({ browser }) => {
  test.setTimeout(300_000);
  const { page: approver } = await signedInPage(browser, 'qrlook');
  for (const theme of THEMES) {
    const fresh = await newDevice(browser);
    const code = await showCode(fresh);
    await approver.locator('#tab-appearance').click();
    await approver.locator('.theme-btn').nth(1 + THEMES.indexOf(theme)).click();
    await expect(approver.locator('html')).toHaveAttribute('data-theme', theme);
    await approver.locator('#tab-security').click();
    await readCode(approver, code);
    const warning = approver.getByTestId('dl-warning');
    await expect(warning).toBeVisible();
    for (const size of [{ width: 320, height: 568 }, { width: 1280, height: 800 }]) {
      await approver.setViewportSize(size);
      await warning.scrollIntoViewIfNeeded();
      const fits = await warning.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const card = node.closest('.ui-card')!.getBoundingClientRect();
        return box.left >= card.left - 0.5 && box.right <= card.right + 0.5 && document.documentElement.scrollWidth <= innerWidth + 1;
      });
      expect(fits, `${theme} ${size.width}`).toBe(true);
    }
    await approver.setViewportSize({ width: 1280, height: 800 });
    const seen = await new AxeBuilder({ page: approver }).include('[data-testid="sec-device-link"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(seen.violations.map((v: { id: string }) => v.id), theme).toEqual([]);
    await approver.getByTestId('dl-deny').click();
    await fresh.context().close();
  }
  await approver.context().close();
});
