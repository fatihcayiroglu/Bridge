// e2e/tests/cross-browser-packages.spec.ts
//
// PACKAGES OF THE MARKETPLACE, in every engine and against the real server: a publisher signs, staff lets through, somebody else
// installs. A theme is worn, stays over a reload and gives the earlier theme back; bytes changed on the way are refused in the
// browser and permissions nobody was shown are refused by the server; what staff stopped is taken off. Then the window in all ten
// languages, in every theme and from 320 px on. With PACKAGE_SHOTS=<folder> pictures are kept.

import crypto from 'node:crypto';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { test, expect, settleFirefoxCoopSwap } from '../helpers/apiTest';
import { apiRequest, loginViaUI, registerFreshUser, reloadPage } from '../helpers/bridge';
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
import { stallEvidence } from '../helpers/stall-evidence';

const TEXTS = { tr, en, de, fr, es, pt, ru, ja, ko, zh } as unknown as Record<string, Record<string, string>>;
const AxeBuilder = require('@axe-core/playwright').default;
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const SHOTS = process.env.PACKAGE_SHOTS;
const T = TEXTS.en!;

interface Shelf { handle: string; staff: string; reader: { token: string; username: string; password: string } }
let shelf: Shelf;
const id = (name: string): string => `${shelf.handle}.${name}`;
async function ok<R>(answer: Awaited<ReturnType<APIRequestContext['get']>>, what: string): Promise<R> {
  if (!answer.ok()) throw new Error(`${what}: ${answer.status()} ${await answer.text()}`);
  return await answer.json() as R;
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ request }, info) => {
  const maker = await registerFreshUser(request, `maker_${info.project.name.slice(0, 3)}`);
  const reader = await registerFreshUser(request, `taker_${info.project.name.slice(0, 3)}`);
  const staff = (await ok<{ token: string }>(await request.post(`${BASE}/api/login`, {
    headers: { 'Content-Type': 'application/json' }, data: { username: process.env.ADMIN_USERNAME || 'admin', password: process.env.ADMIN_PASSWORD || 'AdminPass123!' },
  }), 'staff')).token;
  // A run that was broken off leaves what it installed.
  const left = await ok<{ installs: Array<{ id: string }> }>(await apiRequest(request, 'GET', `${BASE}/api/marketplace/installs`, undefined, reader.token), 'left over');
  for (const one of left.installs) await ok(await apiRequest(request, 'DELETE', `${BASE}/api/marketplace/installs/${one.id}`, undefined, reader.token), 'clear');
  // A publisher keeps the handle they have; the key is a new one every time.
  const known = await ok<{ userId: string; publisher: { handle: string } | null }>(await apiRequest(request, 'GET', `${BASE}/api/marketplace/publisher`, undefined, maker.token), 'publisher');
  const handle = known.publisher?.handle ?? `pw${crypto.randomBytes(4).toString('hex')}`;
  const keys = crypto.generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
  const sign = (text: string): string => crypto.sign(null, Buffer.from(text), keys.privateKey).toString('base64url');
  await ok(await apiRequest(request, 'PUT', `${BASE}/api/marketplace/publisher`, { handle, name: 'Studio Night', publicKey, proof: sign(`bridge-publisher/v1\n${known.userId}\n${handle}\n${publicKey}`) }, maker.token), 'key');
  const run = Date.now().toString(36);
  shelf = { handle: `${handle}`, staff, reader };
  const base = { format: 'bridge-package', formatVersion: 1, version: '1.0.0', license: 'MIT', permissions: [] as string[] };
  const look = (ground: string): object => ({ look: { format: 'bridge-appearance', version: 1, theme: 'dark', accent: '#2fc4b2', colors: { ground, text: '#f0f6ff', muted: '#a9bdd4' } } });
  for (const one of [
    { ...base, id: `${handle}.sea-${run}`, kind: 'theme', name: `Deep sea ${run}`, summary: 'Navy surfaces with a turquoise accent', category: 'dark', content: look('#0b1f33') },
    { ...base, id: `${handle}.club-${run}`, kind: 'template', name: `Club ${run}`, summary: 'A community for players', category: 'gaming', content: { icon: '🎲', categories: [{ name: 'General', channels: [{ name: 'chat', type: 'text' }, { name: 'lounge', type: 'voice' }] }] } },
    { ...base, id: `${handle}.maze-${run}`, kind: 'game', name: `Maze ${run}`, summary: 'Find the way out together', category: 'puzzle', permissions: ['presence:write'], content: { gameId: `${handle}.maze-${run}` } },
  ]) {
    const text = JSON.stringify(one);
    const { digest } = await ok<{ digest: string }>(await apiRequest(request, 'POST', `${BASE}/api/marketplace/packages`, { package: text, signature: sign(`bridge-package/v1\n${text}`) }, maker.token), 'send');
    const waiting = await ok<{ versions: Array<{ _id?: string; id?: string; digest: string }> }>(await apiRequest(request, 'GET', `${BASE}/api/admin/marketplace/waiting`, undefined, staff), 'waiting');
    const version = waiting.versions.find((v) => v.digest === digest)!;
    await ok(await apiRequest(request, 'POST', `${BASE}/api/admin/marketplace/versions/${version._id ?? version.id}/review`, { decision: 'approve', digest }, staff), 'review');
  }
  (shelf as Shelf & { run: string }).run = run;
});
const run = (): string => (shelf as Shelf & { run: string }).run;

async function open(browser: Browser, locale = 'en', theme = 'light', size = { width: 1280, height: 800 }, serviceWorkers: 'allow' | 'block' = 'allow'): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', baseURL: BASE, viewport: size, serviceWorkers, ignoreHTTPSErrors: BASE.startsWith('https://localhost') });
  await context.addInitScript(([lang, look]) => {
    const real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
    if (!localStorage.getItem('pw-ready')) { localStorage.setItem('pw-ready', '1'); localStorage.setItem('bridge_locale', lang!); localStorage.setItem('bridge:theme:v1', look!); }
  }, [locale, theme]);
  const page = await context.newPage();
  await settleFirefoxCoopSwap(page);
  await page.goto('/');
  await loginViaUI(page, shelf.reader.username, shelf.reader.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  return page;
}
async function market(page: Page): Promise<void> {
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await page.keyboard.press('Escape'); await expect(start).toBeHidden(); }
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('marketplace');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mp-panel')).toBeVisible({ timeout: 15_000 });
  await page.locator('.mp-tab').nth(2).click();
  await expect(page.locator('.packages .find')).toBeVisible({ timeout: 15_000 });
}
const kind = (page: Page, n: number) => page.locator('.packages .kinds button').nth(n).click();
async function lookAt(page: Page, name: string, of = 0): Promise<void> {
  if (of) await kind(page, of);
  await page.locator('.packages input[type="search"]').fill(run());
  await page.locator('.packages input[type="search"]').press('Enter');
  await page.locator('.packages .card', { hasText: name }).click();
  await expect(page.locator('.packages .detail h3')).toBeFocused();
}
const asks = (page: Page) => page.locator('.bridge-product-dialog');
const yes = (page: Page, label: string) => asks(page).getByRole('button', { name: label, exact: true }).click();
const ground = (page: Page) => page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.style.getPropertyValue('--bg-2')].join(' '));

test('a theme: consent, wearing, a reload, and the earlier theme again', async ({ browser }) => {
  const page = await open(browser);
  await market(page);
  await lookAt(page, 'Deep sea');
  await expect(page.locator('.trust .ui-note--warn')).toContainText(T.mkt_not_verified!);
  await expect(page.locator('.trust [role="status"]')).toHaveText(T.mkt_integrity_ok!);
  // The picture of it is painted in its own colours; the page is not.
  expect(await page.locator('.detail .view .page').evaluate((one) => getComputedStyle(one).backgroundColor)).toBe('rgb(11, 31, 51)');
  expect(await ground(page)).toBe('light ');
  await page.getByRole('button', { name: T.mkt_use_theme! }).click();
  await expect(asks(page)).toContainText(T.mkt_wants_nothing!);
  await expect(page.locator('.bridge-product-dialog-warning')).toHaveText(T.mkt_not_verified!);
  await yes(page, T.mkt_install!);
  await expect.poll(() => ground(page)).toBe('dark #0b1f33');
  await expect(page.locator('.detail .ui-badge')).toHaveText(T.mkt_worn!);
  await reloadPage(page);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await expect.poll(() => ground(page)).toBe('dark #0b1f33');
  await market(page);
  await kind(page, 4);
  await page.locator('.ui-item', { hasText: 'Deep sea' }).getByRole('button', { name: T.mkt_remove! }).click();
  await yes(page, T.mkt_remove!);
  await expect.poll(() => ground(page)).toBe('light ');
  await expect(page.locator('.packages .nothing')).toContainText(T.mkt_none_mine!);
  await page.context().close();
});

test('bytes changed on the way are refused before anything is written down', async ({ browser, request }) => {
  // The worker of the page would fetch past the one who changes them.
  const page = await open(browser, 'en', 'light', undefined, 'block');
  let changed = 0;
  await page.route('**/download', async (route) => {
    changed += 1;
    const answer = await route.fetch();
    const body = await answer.json() as { package: string };
    await route.fulfill({ response: answer, json: { ...body, package: body.package.replace('#0b1f33', '#ffffff') } });
  });
  await market(page);
  await lookAt(page, 'Deep sea');
  await expect(page.locator('.trust .ui-note--bad')).toContainText(T.mkt_err_signature!);
  await expect(page.getByRole('button', { name: T.mkt_use_theme! })).toBeDisabled();
  expect(changed).toBe(1);
  expect(await ground(page)).toBe('light ');
  const { installs } = await ok<{ installs: unknown[] }>(await apiRequest(request, 'GET', `${BASE}/api/marketplace/installs`, undefined, shelf.reader.token), 'installs');
  expect(installs).toEqual([]);
  await page.context().close();
});

test('the server takes no permission that was not agreed to, and no other version', async ({ request }) => {
  const send = (body: object) => apiRequest(request, 'POST', `${BASE}/api/marketplace/installs`, body, shelf.reader.token);
  const packageId = id(`maze-${run()}`);
  for (const acceptedPermissions of [undefined, [], ['presence:write', 'messages:read']]) {
    const answer = await send({ packageId, version: '1.0.0', acceptedPermissions });
    expect(answer.status()).toBeGreaterThanOrEqual(400);
    expect(answer.status()).toBeLessThan(500);
  }
  expect((await send({ packageId, version: '9.9.9', acceptedPermissions: ['presence:write'] })).ok()).toBe(false);
  const { installs } = await ok<{ installs: unknown[] }>(await apiRequest(request, 'GET', `${BASE}/api/marketplace/installs`, undefined, shelf.reader.token), 'installs');
  expect(installs).toEqual([]);
  // And nobody but staff lets something through or stops it.
  expect((await apiRequest(request, 'POST', `${BASE}/api/admin/marketplace/packages/${packageId}/revoke`, { reason: 'x' }, shelf.reader.token)).status()).toBe(403);
});

test('a game is agreed to and taken back; a template makes a community', async ({ browser, request }) => {
  const page = await open(browser);
  await market(page);
  await lookAt(page, 'Maze', 2);
  const install = page.getByRole('button', { name: T.mkt_install!, exact: true });
  // Where games of others are switched off, the page says so and offers nothing.
  if (await page.locator('.trust', { hasText: T.mkt_err_games_off! }).count()) await expect(install).toBeDisabled();
  else {
    // Evidence only on a failed wait (WebKit, Quality Gate 52918745410); the same error is thrown.
    try { await install.click(); } catch (error) { await stallEvidence('package-install', page, install, page.locator('.packages .detail .ui-actions button')); throw error; }
    await expect(asks(page)).toContainText(T.mkt_perm_presence_write!);
    await yes(page, T.mkt_install!);
    await page.getByRole('button', { name: T.mkt_remove!, exact: true }).click();
    await yes(page, T.mkt_remove!);
    await expect(install).toBeVisible();
  }
  await lookAt(page, 'Club', 3);
  await page.getByRole('button', { name: T.mkt_use_template! }).click();
  const name = `Players ${run()}`;
  await page.locator('.bridge-product-dialog-input').fill(name);
  await yes(page, T.mkt_use_template!);
  await expect(page.locator('.toast', { hasText: T.mkt_created! })).toBeVisible();
  const servers = await ok<Array<{ _id: string; name: string }>>(await apiRequest(request, 'GET', `${BASE}/api/servers`, undefined, shelf.reader.token), 'servers');
  const made = servers.find((one) => one.name === name)!;
  const channels = await ok<Array<{ name: string; type: string }>>(await apiRequest(request, 'GET', `${BASE}/api/servers/${made._id}/channels`, undefined, shelf.reader.token), 'channels');
  expect(channels.map((one) => `${one.name} ${one.type}`).sort()).toEqual(['chat text', 'lounge voice']);
  await ok(await apiRequest(request, 'DELETE', `${BASE}/api/servers/${made._id}`, undefined, shelf.reader.token), 'delete');
  await page.context().close();
});

test('a report goes to staff; without a connection the page says so and comes back by itself', async ({ browser, request }) => {
  const page = await open(browser, 'en', 'light', undefined, 'block');
  await market(page);
  await lookAt(page, 'Maze', 2);
  const button = page.getByRole('button', { name: T.mkt_report!, exact: true }).first();
  await button.click();
  await page.locator('.detail form textarea').fill('Seen by a test');
  await page.locator('.detail form').getByRole('button', { name: T.mkt_report! }).click();
  await expect(page.locator('.toast', { hasText: T.mkt_reported! })).toBeVisible();
  const { reports } = await ok<{ reports: Array<{ packageId: string; detail: string }> }>(await apiRequest(request, 'GET', `${BASE}/api/admin/marketplace/reports`, undefined, shelf.staff), 'reports');
  expect(reports.some((one) => one.packageId === id(`maze-${run()}`) && one.detail === 'Seen by a test')).toBe(true);
  await page.context().setOffline(true);
  await kind(page, 1);
  await expect(page.locator('.packages .nothing[role="alert"]')).toContainText(T.mkt_offline!);
  await page.context().setOffline(false);
  await expect(page.locator('.packages .nothing[role="alert"]')).toHaveCount(0, { timeout: 15_000 });
  await page.context().close();
});

test('is used with the keys alone, and goes back to where it was opened from', async ({ browser }) => {
  const page = await open(browser);
  await market(page);
  const card = page.locator('.packages .card').first();
  await card.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.packages .detail h3')).toBeFocused();
  // Everything that can be reached lies inside of the window, and is brought into view.
  for (let n = 0; n < 14; n += 1) {
    await page.keyboard.press('Tab');
    const where = await page.evaluate(() => { const one = document.activeElement!; const r = one.getBoundingClientRect(); return { inside: !!one.closest('.mp-panel'), seen: r.top >= 0 && r.bottom <= innerHeight + 1 }; });
    expect(where).toEqual({ inside: true, seen: true });
  }
  await page.locator('.packages .back').focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.mp-panel')).toHaveCount(0);
  await page.context().close();
});

const SIZES = [[320, 568], [390, 844], [568, 320], [844, 390], [768, 1024], [1366, 768], [3440, 1440], [3840, 2160], [7680, 4320]].map(([width, height]) => ({ width: width!, height: height! }));
const THEMES = ['dark', 'light', 'amoled', 'midnight', 'aurora'];
// One test for each language, each with its own time: WebKit needs about eight minutes for all ten, which was the
// limit of one test for all of them. What is checked is the same.
for (const [n, locale] of Object.keys(TEXTS).entries()) test(`is whole in every theme and size: ${locale}`, async ({ browser }) => {
  test.setTimeout(240_000);
  {
    const theme = THEMES[n % THEMES.length]!;
    const words = TEXTS[locale]!;
    const page = await open(browser, locale, theme, SIZES[0]!);
    await market(page);
    // One question to the server for each language: a minute has twenty of them, here as for everybody.
    const card = page.locator('.packages .card', { hasText: 'Deep sea' }).first();
    for (const step of ['mine', 'list', 'detail']) {
      if (step === 'mine') await kind(page, 4);
      if (step === 'list') {
        await kind(page, 0);
        // The searches of a minute are limited here as for everybody: whoever has used them up waits and tries again.
        await expect(async () => {
          const again = page.locator('.packages .nothing button');
          if (await again.isVisible()) await again.click();
          await expect(card).toBeVisible({ timeout: 3000 });
        }).toPass({ intervals: [10_000], timeout: 90_000 });
      }
      if (step === 'detail') { await card.click(); await expect(page.locator('.detail')).toContainText(words.mkt_not_verified!); }
      for (const size of SIZES) {
        await page.setViewportSize(size);
        const wrong = await page.evaluate(() => {
          const tabs = [...document.querySelectorAll<HTMLElement>('.mp-tab')].filter((one) => { const r = one.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || one.scrollWidth > one.clientWidth + 1; });
          if (tabs.length) return tabs.map((one) => `tab ${one.textContent}`);
          const box = document.querySelector('.packages')!; const edge = box.getBoundingClientRect();
          return [...box.querySelectorAll<HTMLElement>('*')].filter((one) => { const r = one.getBoundingClientRect(); return r.width > 0 && !one.closest('svg') && (r.right > edge.right + 1 || r.left < edge.left - 1); }).map((one) => `${one.tagName}.${one.className}`);
        });
        expect(wrong, `${locale} ${size.width}x${size.height} ${step}`).toEqual([]);
        // The last thing on the page can be brought into view, however little height there is.
        const last = page.locator('.packages').locator('button, .facts dd').last();
        await last.scrollIntoViewIfNeeded();
        // DIAGNOSTIC BRANCH ONLY, never merged: every height the page knows, at each size and step.
        const probe = await page.evaluate(() => {
          const one = document.createElement('div');
          one.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:100dvh;visibility:hidden';
          document.body.appendChild(one);
          const dvh = one.getBoundingClientRect().height;
          one.style.height = '100vh'; const vh = one.getBoundingClientRect().height;
          one.style.height = '100%'; const pct = one.getBoundingClientRect().height;
          one.remove();
          const rect = (sel: string) => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r ? [Math.round(r.top), Math.round(r.bottom)] : null; };
          const wrap = document.querySelector('.mp-grid-wrap') as HTMLElement | null;
          const items = [...document.querySelectorAll('.packages button, .packages .facts dd')];
          const lastOne = items[items.length - 1]?.getBoundingClientRect();
          return {
            inner: innerHeight, client: document.documentElement.clientHeight, visual: visualViewport?.height,
            published: getComputedStyle(document.documentElement).getPropertyValue('--bridge-visual-viewport-height'),
            dvh, vh, pct, panel: rect('.mp-panel'), wrap: rect('.mp-grid-wrap'),
            wrapScroll: wrap ? [wrap.scrollTop, wrap.scrollHeight, wrap.clientHeight] : null,
            panelScroll: (() => { const p = document.querySelector('.mp-panel') as HTMLElement | null; return p ? [p.scrollTop, p.scrollHeight, p.clientHeight] : null; })(),
            last: lastOne ? [Math.round(lastOne.top), Math.round(lastOne.bottom)] : null,
          };
        });
        console.log(`SIZE-PROBE ${locale} ${theme} ${size.width}x${size.height} ${step} ${JSON.stringify(probe)}`);
        await expect(last).toBeInViewport({ ratio: 0.9 });
        await page.locator('.mp-close').scrollIntoViewIfNeeded();
        await expect(page.locator('.mp-close')).toBeInViewport({ ratio: 0.9 });
        if (SHOTS && size.width < 5000) await page.screenshot({ path: `${SHOTS}/${locale}-${theme}-${size.width}-${step}.png` });
      }
    }
    const found = await new AxeBuilder({ page }).include('.mp-panel').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze() as { violations: Array<{ id: string; nodes: Array<{ html: string }> }> };
    expect(found.violations.map((v) => `${locale} ${theme} ${v.id}: ${v.nodes[0]?.html.slice(0, 160)}`)).toEqual([]);
    await page.context().close();
  }
});

// The last one: afterwards the theme is gone.
test('what staff stopped is taken off, and cannot be had again', async ({ browser, request }) => {
  const page = await open(browser);
  await market(page);
  await lookAt(page, 'Deep sea');
  await page.getByRole('button', { name: T.mkt_use_theme! }).click();
  await yes(page, T.mkt_install!);
  await expect.poll(() => ground(page)).toBe('dark #0b1f33');
  await ok(await apiRequest(request, 'POST', `${BASE}/api/admin/marketplace/packages/${id(`sea-${run()}`)}/revoke`, { reason: 'Stopped by a test' }, shelf.staff), 'revoke');
  await reloadPage(page);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await expect.poll(() => ground(page), { timeout: 15_000 }).toBe('light ');
  await market(page);
  await kind(page, 4);
  const row = page.locator('.ui-item', { hasText: 'Deep sea' });
  await expect(row).toContainText('Stopped by a test');
  await expect(row.getByRole('button', { name: T.mkt_wear! })).toHaveCount(0);
  await row.getByRole('button', { name: T.mkt_remove! }).click();
  await yes(page, T.mkt_remove!);
  await expect(row).toHaveCount(0);
  const again = await apiRequest(request, 'POST', `${BASE}/api/marketplace/installs`, { packageId: id(`sea-${run()}`), version: '1.0.0', acceptedPermissions: [] }, shelf.reader.token);
  expect(again.ok()).toBe(false);
  await page.context().close();
});
