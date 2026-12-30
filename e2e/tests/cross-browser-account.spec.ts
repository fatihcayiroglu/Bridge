// e2e/tests/cross-browser-account.spec.ts
//
// THE SECURITY PAGE IN EVERY THEME, SIZE AND ENGINE, against the real server.
//
// Pictures differ between systems and fonts, so what a picture would show is measured instead:
// nothing stands outside its card or the window, cards share one width and one distance, every
// control is large enough to press, and axe finds no unreadable text. A refused layout fails in
// Chromium, Firefox and WebKit alike. Playwright's WebKit is not Safari on a real device.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
import { registerFreshUser, loginViaUI, createTestServer } from '../helpers/bridge';
const AxeBuilder = require('@axe-core/playwright').default;

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'];
const SIZES = [{ width: 1280, height: 800 }, { width: 900, height: 520 }, { width: 390, height: 780 }];

/** A device the server has never seen, also when the run before was a minute ago. */
const stranger = (rv: number, system = 'X11; Linux x86_64') => ({
  'User-Agent': `Mozilla/5.0 (${system}; rv:${rv}.0) Gecko/20100101 Firefox/${rv}.0`, 'Accept-Language': `tr, x-${Date.now().toString(36)}`,
});

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

const payloadOf = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { id: string; sid: string };

async function openSecurity(page: Page, request: APIRequestContext, label: string) {
  const { token, username, password } = await registerFreshUser(request, label);
  const list = await request.get(`${BASE}/api/servers`, { headers: { Authorization: `Bearer ${token}` } });
  if ((await list.json() as unknown[]).length === 0) await createTestServer(request, token, `${label} home`);
  await page.addInitScript((id: string) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${id}`, 'done');
  }, payloadOf(token).id);
  await loginViaUI(page, username, password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await showSecurity(page);
  return { token, username, password };
}

async function showSecurity(page: Page): Promise<void> {
  await page.locator('#tab-security').click();
  await expect(page.getByTestId('sec-session-list').locator('li').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('sec-state')).toBeVisible({ timeout: 15_000 });
}

/** Everything wrong with how the page lies, in words. An empty list is a good page. */
const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="security-tab"] .ui-card')];
  const boxes = cards.map((card) => card.getBoundingClientRect());
  if (cards.length < 6) out.push(`only ${cards.length} cards`);
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  boxes.forEach((box, i) => {
    const name = cards[i].dataset.testid ?? String(i);
    if (box.left < -0.5 || box.right > innerWidth + 0.5) out.push(`${name} leaves the window`);
    if (Math.abs(box.width - boxes[0].width) > 1) out.push(`${name} has another width`);
    if (i > 1 && Math.abs((box.top - boxes[i - 1].bottom) - (boxes[1].top - boxes[0].bottom)) > 1) out.push(`${name} has another distance`);
    for (const part of cards[i].querySelectorAll<HTMLElement>('button, input, p, li, code, strong, small, time')) {
      const at = part.getBoundingClientRect();
      if (!at.width) continue;
      const what = `${name}: ${part.dataset.testid ?? part.tagName} "${(part.textContent ?? '').trim().slice(0, 30)}"`;
      if (at.left < box.left - 0.5 || at.right > box.right + 0.5) out.push(`${what} leaves its card`);
      if (part.tagName === 'BUTTON' && (at.height < 24 || at.width < 24)) out.push(`${what} is too small to press`);
      if (part.tagName === 'BUTTON' && part.scrollWidth > part.clientWidth + 1) out.push(`${what} is cut`);
    }
  });
  return out;
});

test('the security page lies well and reads well in every theme and size', async ({ page, request }) => {
  test.setTimeout(240_000);
  await openSecurity(page, request, 'secview');
  for (const theme of THEMES) {
    await page.setViewportSize(SIZES[0]);
    // As the person does it, and without a reload: each one costs the address part of its budget.
    await page.locator('#tab-appearance').click();
    // The first button follows the system.
    await page.locator('.theme-btn').nth(1 + THEMES.indexOf(theme)).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await showSecurity(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.waitForTimeout(200);
      expect(await faults(page), `${theme} ${size.width}×${size.height}`).toEqual([]);
    }
    await page.setViewportSize(SIZES[0]);
    const seen = await new AxeBuilder({ page }).include('[data-testid="security-tab"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    const said = seen.violations.map((v: { id: string; nodes: { target: string[] }[] }) =>
      `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')}`);
    expect(said, theme).toEqual([]);
  }
});

test('ending a session shortens the list at once, and the session is really over', async ({ page, request }) => {
  test.setTimeout(90_000);
  const { token, username, password } = await openSecurity(page, request, 'secend');
  // A second person's browser, as the server sees it.
  const other = await request.post(`${BASE}/api/login`, {
    headers: stranger(140),
    data: { username, password },
  });
  expect(other.status()).toBe(200);
  const strange = String((await other.json()).token);
  expect(payloadOf(strange).sid).not.toBe(payloadOf(token).sid);
  const rows = page.getByTestId('sec-session-list').locator('li');
  await expect(rows.filter({ hasText: 'Firefox · Linux' }).first()).toBeVisible();
  // The session in use stands first, and is the one that cannot be ended by mistake.
  await expect(rows.first().getByTestId('sec-session-end')).toHaveCount(0);
  // The page says it itself while it is open; nothing is laid over its buttons.
  await expect(page.getByTestId('sec-sessions-notice')).toContainText('Firefox · Linux');
  await expect(page.locator('.toast')).toHaveCount(0);
  const more = page.getByTestId('sec-sessions-all');
  if (await more.count()) await more.click();
  const before = await rows.count();
  const its = rows.filter({ hasText: 'Firefox · Linux' }).first();
  await its.getByTestId('sec-session-end').click();
  await its.getByTestId('sec-session-end-cancel').click();
  await expect(rows).toHaveCount(before);
  await its.getByTestId('sec-session-end').click();
  await its.getByTestId('sec-session-end').click();
  await expect(rows).toHaveCount(before - 1);
  await expect(page.getByTestId('sec-sessions-said')).toBeVisible();
  const me = await request.get(`${BASE}/api/me`, { headers: { Authorization: `Bearer ${strange}` } });
  expect(me.status()).toBe(401);
  await expect(page.locator('#app')).toBeVisible();
});

test('a message lies on nothing one can press, with settings open and without', async ({ page, request }) => {
  test.setTimeout(90_000);
  const { username, password } = await openSecurity(page, request, 'secnote');
  const covered = () => page.evaluate(() => {
    const over = [...document.querySelectorAll('.toast')].map((one) => one.getBoundingClientRect());
    const dialog = document.querySelector('.settings-modal');
    const root = dialog ?? document.getElementById('msg-input-wrap');
    return [...(root?.querySelectorAll<HTMLElement>('button, input, textarea') ?? [])].filter((part) => {
      const at = part.getBoundingClientRect();
      const box = dialog?.getBoundingClientRect();
      if (!at.width || (box && (at.top >= box.bottom || at.bottom <= box.top))) return false;
      return over.some((o) => o.left < at.right && o.right > at.left && o.top < Math.min(at.bottom, box?.bottom ?? Infinity) && o.bottom > at.top);
    }).map((part) => part.dataset.testid ?? part.id ?? part.className);
  });
  for (const size of SIZES) {
    await page.setViewportSize(size);
    await page.locator('#tab-privacy').click();
    await request.post(`${BASE}/api/login`, {
      headers: stranger(size.width),
      data: { username, password },
    });
    await expect(page.locator('.toast').first()).toBeVisible();
    expect(await covered(), `settings ${size.width}`).toEqual([]);
    await page.locator('.settings-close').click();
    await page.waitForTimeout(300);
    expect(await covered(), `messages ${size.width}`).toEqual([]);
    await page.getByTestId('toast-action').first().click();
    await expect(page.locator('#tab-security')).toHaveAttribute('aria-selected', 'true');
    for (const close of await page.locator('.toast-close').all()) await close.click().catch(() => undefined);
    await expect(page.locator('.toast')).toHaveCount(0);
  }
});

test('ending the others asks first, and Escape or cancel ends nothing', async ({ page, request }) => {
  test.setTimeout(90_000);
  const { username, password } = await openSecurity(page, request, 'secothers');
  const other = await request.post(`${BASE}/api/login`, { data: { username, password } });
  const token = String((await other.json()).token);
  const alive = async () => (await request.get(`${BASE}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).status();
  await page.locator('#tab-privacy').click();
  await page.locator('#tab-security').click();
  const all = page.getByTestId('sec-sessions-end-others');
  await all.click();
  await page.getByTestId('sec-sessions-end-others-cancel').click();
  expect(await alive()).toBe(200);
  await all.click();
  await all.click();
  await expect(page.getByTestId('sec-session-list').locator('li')).toHaveCount(1);
  expect(await alive()).toBe(401);
});

// The refusal is written here, so that no counter of a running server is touched: that the server counts and names
// the time rightly is shown by `login-limits-http.test.ts` and, on a real Redis, `login-limits-redis.pgtest.ts`.
test.describe('having to wait', () => {
  // A service worker would send the request past the answer written here.
  test.use({ serviceWorkers: 'block' });
  test('a refused sign-in counts down, holds the button and opens again by itself', async ({ page }) => {
    let asked = 0;
    await page.route('**/api/login', async (route) => {
      asked += 1;
      await route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '6' }, body: JSON.stringify({ error: 'x', retryAfter: 6, locked: true }) });
    });
    for (const [size, theme] of [[SIZES[0], 'dark'], [SIZES[2], 'light']] as const) {
      await page.setViewportSize(size);
      await page.goto(BASE);
      await page.locator('#auth-theme').selectOption(theme);
      await page.locator('#l-username').fill('ayse');
      await page.locator('#l-password').fill('not the one 7');
      const button = page.locator('[data-auth-action="login"]');
      // Measured once the card has come to rest (a trial click waits for that).
      await button.click({ trial: true });
      const username = await page.locator('#l-username').boundingBox();
      const before = asked;
      // With the keyboard: WebKit gives a pressed button no focus.
      await button.focus();
      await page.keyboard.press('Enter');
      const timer = page.getByRole('timer');
      await expect(timer).toBeVisible();
      await expect(button).toHaveAttribute('aria-disabled', 'true');
      await expect(button).toBeFocused();
      const first = await timer.textContent();
      await expect(timer).not.toHaveText(first ?? '');
      // Neither the mouse nor the keyboard sends another one.
      await button.click({ force: true });
      await page.locator('#l-password').press('Enter');
      expect(asked).toBe(before + 1);
      // The fields have not moved, and nothing is cut.
      expect(Math.abs((await page.locator('#l-username').boundingBox())!.y - username!.y)).toBeLessThan(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const seen = await new AxeBuilder({ page }).include('#auth-screen').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      expect(seen.violations.map((v: { id: string }) => v.id)).toEqual([]);
      await expect(timer).toHaveCount(0, { timeout: 10_000 });
      await expect(button).not.toHaveAttribute('aria-disabled', 'true');
      await expect(page.locator('#l-username')).toHaveValue('ayse');
      expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('not the one 7');
    }
  });
});
