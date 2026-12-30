// e2e/tests/cross-browser-accounts.spec.ts
//
// SEVERAL ACCOUNTS IN ONE BROWSER, in every engine and against the real server: adding a second one, changing, signing out of one,
// two tabs at once, and what is left on the device of the one that is not in use. Then both pages in all ten languages, themes
// and sizes. With ACCOUNT_SHOTS=<folder> pictures are kept.

import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
import { createTestChannel, createTestServer, registerFreshUser, loginViaUI, reloadPage } from '../helpers/bridge';
import { closeSockets, joinChannelConfirmed, openSocket } from '../helpers/socket';
import tr from '../../client/js/core/i18n/tr';
import en from '../../client/js/core/i18n/en';
import de from '../../client/js/core/i18n/de';
import fr from '../../client/js/core/i18n/fr';
import es from '../../client/js/core/i18n/es';
import pt from '../../client/js/core/i18n/pt';
import ru from '../../client/js/core/i18n/ru';
import ja from '../../client/js/core/i18n/ja';
import ko from '../../client/js/core/i18n/ko';
import zh from '../../client/js/core/i18n/zh';
const TEXTS = { tr, en, de, fr, es, pt, ru, ja, ko, zh } as Record<string, Record<string, string>>;
const AxeBuilder = require('@axe-core/playwright').default;
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const SHOTS = process.env.ACCOUNT_SHOTS;

async function open(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', baseURL: BASE, viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: BASE.startsWith('https://localhost') });
  await context.addInitScript(() => {
    const real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
  });
  const page = await context.newPage();
  // Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
  await settleFirefoxCoopSwap(page);
  await page.goto('/');
  return { context, page };
}
const signedIn = (page: Page) => expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
/** Whose token is stored, and whose page it is. */
const whose = (page: Page) => page.evaluate(() => {
  const token = localStorage.getItem('token');
  const shown = (globalThis as { currentUser?: { username?: string } }).currentUser?.username ?? null;
  return { shown, id: token ? (JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { id: string }).id : null };
});
const shows = (page: Page, username: string | null) => expect.poll(async () => (await whose(page).catch(() => null))?.shown, { timeout: 25_000 }).toBe(username);
async function security(page: Page): Promise<void> {
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await page.keyboard.press('Escape'); await expect(start).toBeHidden(); }
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-security').click();
  await expect(page.getByTestId('sec-account').first()).toBeVisible({ timeout: 15_000 });
}
/** Two accounts; the second one is in use. */
async function two(browser: Browser, request: Parameters<typeof registerFreshUser>[0]) {
  const name = test.info().project.name;
  const [one, other] = [await registerFreshUser(request, `acca${name}`), await registerFreshUser(request, `accb${name}`)];
  const { context, page } = await open(browser);
  await loginViaUI(page, one.username, one.password);
  await signedIn(page);
  await security(page);
  await page.getByTestId('sec-account-add').click();
  await expect(page.locator('#auth-screen')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId('auth-account')).toContainText(one.username, { timeout: 15_000 });
  expect((await whose(page)).id).toBeNull();
  await loginViaUI(page, other.username, other.password);
  await signedIn(page);
  await shows(page, other.username);
  return { context, page, one, other };
}

test('a second account, changing there and back, and signing one out', async ({ browser, request }) => {
  const { context, page, one, other } = await two(browser, request);
  await security(page);
  await expect(page.getByTestId('sec-account')).toHaveCount(2);
  await page.getByTestId('sec-account-use').click();
  await shows(page, one.username);
  await signedIn(page);
  // It lasts: the renewal cookie is the one of this account.
  await reloadPage(page);
  await shows(page, one.username);
  // No script can read any of the sessions, and nothing of them is stored where one could.
  const seen = await page.evaluate(() => document.cookie + JSON.stringify({ ...localStorage }));
  const cookies = (await context.cookies()).filter((cookie) => cookie.name.startsWith('bridge_refresh'));
  expect(cookies).toHaveLength(2);
  for (const cookie of cookies) {
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/api/refresh' });
    expect(seen).not.toContain(cookie.value);
  }
  await security(page);
  await page.getByTestId('sec-account-forget').click();
  await page.getByTestId('sec-account-forget').click();
  await expect(page.getByTestId('sec-accounts-said')).toHaveClass(/ui-note--good/);
  await expect(page.getByTestId('sec-account')).toHaveCount(1);
  expect((await context.cookies()).filter((cookie) => cookie.name.startsWith('bridge_refresh'))).toHaveLength(1);
  await context.close();
});

test('signing out leaves the other one to go on with, from the sign-in screen', async ({ browser, request }) => {
  const { context, page, one } = await two(browser, request);
  await page.evaluate(() => (globalThis as unknown as { logout(): void }).logout());
  await expect(page.getByTestId('auth-account')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId('auth-account')).toContainText(one.username);
  // Nor does the form still hold what was typed into it.
  expect(await page.locator('#auth-screen input').evaluateAll((all) => all.map((n) => (n as HTMLInputElement).value).join(''))).toBe('');
  await page.getByTestId('auth-account').click();
  await shows(page, one.username);
  await signedIn(page);
  await context.close();
});

test('a second tab follows, and nothing of one account goes out as the other', async ({ browser, request }) => {
  const { context, page, one, other } = await two(browser, request);
  const tab = await context.newPage();
  await settleFirefoxCoopSwap(tab);
  await tab.goto('/');
  await shows(tab, other.username);
  const crossed: string[] = [];
  // Every request says whose it is by its token; the page says whom it shows.
  for (const each of [page, tab]) each.on('response', (response) => { if (response.status() === 409 && /\/api\/refresh$/.test(response.url())) crossed.push(response.url()); });
  await security(page);
  await page.getByTestId('sec-account-use').click();
  await shows(page, one.username);
  await shows(tab, one.username);
  expect((await whose(tab)).id).toBe((await whose(page)).id);
  // Both renew at the same time and stay signed in.
  await Promise.all([reloadPage(page), reloadPage(tab)]);
  await shows(page, one.username); await shows(tab, one.username);
  expect(crossed).toEqual([]);
  // Signing out in one is signing out in both, of this account only.
  await page.evaluate(() => (globalThis as unknown as { logout(): void }).logout());
  await expect(tab.locator('#auth-screen')).toBeVisible({ timeout: 25_000 });
  await expect(tab.getByTestId('auth-account')).toContainText(other.username, { timeout: 15_000 });
  await context.close();
});

/** Everything a script of this page can read of what is kept in the browser. */
const kept = (page: Page) => page.evaluate(async () => {
  const text: string[] = [];
  const keys: Array<{ userId: string; extractable: boolean }> = [];
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open(name!); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    for (const store of Array.from(db.objectStoreNames)) {
      const rows = await new Promise<unknown[]>((ok) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => ok(r.result); });
      for (const row of rows as Array<{ userId?: string; key?: unknown }>) {
        if (row?.key instanceof CryptoKey) keys.push({ userId: row.userId!, extractable: row.key.extractable });
        text.push(`${name}/${store} ${JSON.stringify(row)}`);
      }
    }
    db.close();
  }
  const cached: string[] = [];
  for (const name of await caches.keys()) for (const one of await (await caches.open(name)).keys()) cached.push(one.url);
  return { text, keys, cached, stored: Object.entries({ ...localStorage, ...sessionStorage }) as Array<[string, string]>, page: document.documentElement.outerHTML };
});

test('nothing of one account is seen, kept readable or received by the other one', async ({ browser, request }) => {
  const { context, page, other } = await two(browser, request);
  const mark = `sir${Date.now()}`;
  const server = await createTestServer(request, other.token, `Ev ${mark}`);
  const channel = await createTestChannel(request, other.token, server!._id ?? server!.id, `oda-${mark}`);
  await reloadPage(page);
  await shows(page, other.username);
  await page.locator(`button.server-icon[aria-label="Ev ${mark}"]`).click();
  await page.getByText(`oda-${mark}`).first().click();
  const box = page.locator('#msg-input');
  await expect(box).toBeVisible();
  await box.fill(`ileti ${mark}`);
  await box.press('Enter');
  await expect(page.locator('#messages-area').getByText(`ileti ${mark}`)).toBeVisible({ timeout: 15_000 });
  await box.fill(`taslak ${mark}`);
  await page.waitForTimeout(1500);
  const mine = (await whose(page)).id!;

  await security(page);
  const frames: string[] = [];
  page.on('websocket', (socket) => socket.on('framereceived', (frame) => frames.push(String(frame.payload))));
  await page.getByTestId('sec-account-use').click();
  await expect.poll(async () => (await whose(page).catch(() => null))?.id, { timeout: 25_000 }).not.toBe(mine);
  await signedIn(page);
  const theirs = (await whose(page)).id!;
  expect(theirs).not.toBe(mine);
  // It goes on being written there, and none of it arrives here.
  const channelId = String(channel!._id ?? channel!.id);
  const elsewhere = await openSocket(other.token);
  await joinChannelConfirmed(elsewhere, channelId, String(server!._id ?? server!.id), other.username);
  closeSockets(elsewhere);
  await page.waitForTimeout(2500);
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.filter((frame) => frame.includes(mark) || frame.includes(channelId))).toEqual([]);
  // Nor may it be asked for: the server knows whose request it is.
  const asked = await page.evaluate(async (id) => (await fetch(`/api/channels/${id}/messages`, { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } })).status, channelId);
  expect([403, 404]).toContain(asked);

  const now = await kept(page);
  expect(now.page).not.toContain(mark);
  // History and drafts are kept encrypted, each with the key of its account, which no script can read.
  expect(now.text.filter((row) => row.includes(mark))).toEqual([]);
  expect(now.keys.length).toBeGreaterThan(0);
  expect(now.keys.filter((key) => key.extractable)).toEqual([]);
  expect(new Set(now.keys.map((key) => key.userId)).size).toBe(now.keys.length);
  // What is in plain text says whose it is.
  expect(now.stored.filter(([key, value]) => value.includes(mark) && !key.includes(mine))).toEqual([]);
  expect(now.cached.filter((url) => /\/api\/|\/uploads\/|token=/.test(url))).toEqual([]);

  // Back again: the draft was only out of sight.
  await security(page);
  await page.getByTestId('sec-account-use').click();
  await shows(page, other.username);
  await page.locator(`button.server-icon[aria-label="Ev ${mark}"]`).click();
  await page.getByText(`oda-${mark}`).first().click();
  await expect(page.locator('#msg-input')).toHaveValue(`taslak ${mark}`, { timeout: 15_000 });
  await context.close();
});

test('both pages in every language, theme and size', async ({ browser, request }) => {
  test.setTimeout(420_000);
  const { context, page } = await two(browser, request);
  const sizes = [[320, 568], [390, 780], [568, 320], [844, 390], [853, 480], [1280, 800], [2560, 1440], [3840, 2160]] as const;
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-${name}.png` }); };
  const look = async (where: string) => {
    const found = await new AxeBuilder({ page }).include(where).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    expect.soft(found.violations.map((one: { id: string; nodes: Array<{ target: string[] }> }) => `${one.id} ${one.nodes[0]?.target}`)).toEqual([]);
  };
  const languages = Object.keys(TEXTS);
  await security(page);
  const part = page.getByTestId('sec-accounts');
  for (const [i, language] of languages.entries()) {
    await page.evaluate((l) => { const n = document.querySelector('#auth-language') as HTMLSelectElement; n.value = l; n.dispatchEvent(new Event('change', { bubbles: true })); }, language);
    await expect(part.locator('h3')).toHaveText(TEXTS[language]!.acc_title!);
    const [width, height] = sizes[i % sizes.length]!;
    await page.setViewportSize({ width, height });
    await part.scrollIntoViewIfNeeded();
    expect.soft(await wide(), `${language} ${width}`).toBeLessThanOrEqual(0);
    expect.soft(await part.evaluate((n) => [...n.querySelectorAll('button, strong, p')].filter((b) => b.scrollWidth > b.clientWidth + 1 && getComputedStyle(b).display !== 'inline').map((b) => b.textContent)), `${language} ${width}`).toEqual([]);
    await shot(`settings-${language}-${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await look('[data-testid="sec-accounts"]');
  await page.evaluate(() => (globalThis as unknown as { logout(): void }).logout());
  await expect(page.getByTestId('auth-account')).toHaveCount(1, { timeout: 15_000 });
  const themes = await page.locator('#auth-theme option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
  for (const [i, language] of languages.entries()) {
    await page.locator('#auth-language').selectOption(language);
    await expect(page.locator('#auth-accounts-title')).toHaveText(TEXTS[language]!.acc_continue_title!);
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      expect.soft(await wide(), `${language} ${width}x${height}`).toBeLessThanOrEqual(0);
      const box = (await page.getByTestId('auth-account').boundingBox())!;
      expect.soft(box.height, `${language} ${width}`).toBeGreaterThanOrEqual(24);
      expect.soft(box.x >= 0 && box.x + box.width <= width, `${language} ${width}`).toBe(true);
    }
    await page.setViewportSize({ width: i % 2 ? 390 : 1280, height: 800 });
    await page.locator('#auth-theme').selectOption(themes[i % themes.length]!);
    await look('#auth-accounts');
    await shot(`signin-${language}-${themes[i % themes.length]}`);
  }
  await context.close();
});
