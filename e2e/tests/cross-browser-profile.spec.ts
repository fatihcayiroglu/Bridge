// e2e/tests/cross-browser-profile.spec.ts
//
// THE PROFILE PAGE ON TWO DEVICES OF ONE PERSON, against the real server, in every engine: what one device chooses the other
// shows, what the server refuses cannot be sent, nothing typed is lost without a question, and the page lies well in every
// theme, size and in the longest languages.

import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { registerFreshUser, loginViaUI, createTestServer, reloadPage } from '../helpers/bridge';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
const AxeBuilder = require('@axe-core/playwright').default;

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'];
const SIZES = [{ width: 1280, height: 800 }, { width: 900, height: 520 }, { width: 390, height: 780 }, { width: 320, height: 568 }];

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

const idOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { id: string }).id;

async function person(request: APIRequestContext, label: string) {
  const made = await registerFreshUser(request, label);
  const headers = { Authorization: `Bearer ${made.token}` };
  const servers = await request.get(`${BASE}/api/servers`, { headers });
  if ((await servers.json() as unknown[]).length === 0) await createTestServer(request, made.token, `${label} home`);
  // The account is the one of the run before, and so are its choices: that they last is what this page promises.
  const now = await (await request.get(`${BASE}/api/me`, { headers })).json() as { displayName?: string; presenceVisibility?: string };
  if (now.displayName !== `${label} at first` || now.presenceVisibility === 'hidden') {
    const csrf = await request.get(`${BASE}/api/csrf-token`, { headers });
    const start = await request.patch(`${BASE}/api/me`, {
      headers: { ...headers, 'X-CSRF-Token': (await csrf.json() as { token: string }).token },
      data: { displayName: `${label} at first`, presenceVisibility: 'visible' },
    });
    expect(start.status()).toBe(200);
  }
  return { ...made, id: idOf(made.token) };
}
type Person = Awaited<ReturnType<typeof person>>;

async function openProfile(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-profile').click();
  await expect(page.locator('#display-name')).toBeVisible({ timeout: 15_000 });
}

async function device(browser: Browser, who: Person): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', baseURL: BASE });
  const page = await context.newPage();
  await settleFirefoxCoopSwap(page);
  await signIn(page, who, false);
  return page;
}

async function signIn(page: Page, who: Person, first = true): Promise<void> {
  await page.addInitScript((id: string) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${id}`, 'done');
  }, who.id);
  await loginViaUI(page, who.username, who.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await openProfile(page);
  if (first && await choice(page, 'online').getAttribute('aria-checked') !== 'true') await choice(page, 'online').click();
  await expect(choice(page, 'online')).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  await expect(page.locator('#my-status-dot')).toHaveAttribute('data-status', 'online', { timeout: 15_000 });
}

const choice = (page: Page, status: string) => page.locator('.presence-option').filter({ has: page.locator(`[data-status="${status}"]`) });
const save = (page: Page) => page.locator('.field-actions button[type="submit"]');

test('two devices show one name and one presence, also after a reload', async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  const who = await person(request, 'twodev');
  await signIn(page, who);
  const other = await device(browser, who);
  try {
    await choice(other, 'dnd').click();
    await expect(choice(other, 'dnd')).toHaveAttribute('aria-checked', 'true');
    await expect(choice(page, 'dnd')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('#my-status-dot')).toHaveAttribute('data-status', 'dnd');

    await page.locator('#display-name').fill('Named on one');
    await save(page).click();
    await expect(page.getByTestId('profile-said')).toBeVisible();
    await expect(other.locator('#display-name')).toHaveValue('Named on one');

    // Somebody is typing on one device while the other one saves.
    await other.locator('#display-name').fill('Being typed');
    await page.locator('#display-name').fill('Saved first');
    await save(page).click();
    await expect(other.locator('.ui-note--warn')).toContainText('Saved first');
    await expect(other.locator('#display-name')).toHaveValue('Being typed');

    await choice(page, 'offline').click();
    await expect(choice(other, 'offline')).toHaveAttribute('aria-checked', 'true');
    await reloadPage(page);
    await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
    await openProfile(page);
    await expect(choice(page, 'offline')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('#display-name')).toHaveValue('Saved first');
  } finally { await other.context().close(); }
});

test.describe('without a connection', () => {
  // In Firefox "offline" ends the connection of the page and not of its service worker, which would save all the same.
  test.use({ serviceWorkers: 'block' });
test('saves only what the server takes, and asks before something typed is lost', async ({ page, request }) => {
  test.setTimeout(90_000);
  await signIn(page, await person(request, 'typed'));
  const name = page.locator('#display-name');
  await expect(save(page)).toBeDisabled();
  for (const refused of ['   ', 'x'.repeat(33)]) {
    await name.fill(refused);
    await expect(save(page)).toBeDisabled();
    await expect(name).toHaveAttribute('aria-invalid', 'true');
  }
  await name.fill('Not saved yet');
  await expect(save(page)).toBeEnabled();

  const question = page.locator('.product-dialog, [role="alertdialog"]').last();
  await name.press('Escape');
  await expect(question).toBeVisible();
  await page.keyboard.press('Escape'); // closes the question, not the page behind it
  await expect(question).toBeHidden();
  await expect(name).toHaveValue('Not saved yet');
  await page.locator('#tab-privacy').click();
  await expect(question).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(name).toBeVisible();

  await page.context().setOffline(true);
  await save(page).click();
  await expect(page.getByTestId('profile-said')).toHaveClass(/ui-note--bad/, { timeout: 20_000 });
  await expect(name).toHaveValue('Not saved yet');
  await expect(save(page)).toBeEnabled();
  await page.context().setOffline(false);
  await expect(async () => {
    if (await save(page).isEnabled()) await save(page).click();
    await expect(page.getByTestId('profile-said')).toHaveClass(/ui-note--good/, { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(save(page)).toBeDisabled();
});
});

test('the choices of presence work from the keyboard', async ({ page, request }) => {
  await signIn(page, await person(request, 'keys'));
  await choice(page, 'online').focus();
  await page.keyboard.press('ArrowDown');
  await expect(choice(page, 'idle')).toBeFocused();
  await expect(choice(page, 'online')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Space');
  await expect(choice(page, 'idle')).toHaveAttribute('aria-checked', 'true');
  await expect(choice(page, 'idle')).toBeFocused();
  await expect(page.locator('.presence-check')).toHaveCount(1);
});

const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  for (const card of document.querySelectorAll<HTMLElement>('.profile .ui-card')) {
    const box = card.getBoundingClientRect();
    if (box.left < -0.5 || box.right > innerWidth + 0.5) out.push('a card leaves the window');
    for (const part of card.querySelectorAll<HTMLElement>('button, input, p, strong, small, svg, .ui-presence')) {
      const at = part.getBoundingClientRect();
      if (!at.width) continue;
      const what = `${part.tagName} "${(part.textContent ?? '').trim().slice(0, 30)}"`;
      if (at.left < box.left - 0.5 || at.right > box.right + 0.5) out.push(`${what} leaves its card`);
      if (part.tagName === 'BUTTON' && at.height < (innerWidth <= 560 ? 43.5 : 32)) out.push(`${what} is too small to press`);
      if (part.scrollWidth > part.clientWidth + 1 && part.tagName !== 'INPUT' && getComputedStyle(part).display !== 'inline') out.push(`${what} is cut`);
    }
  }
  return out;
});

test('the page lies well and reads well in every theme, size and in long languages', async ({ page, request }) => {
  test.setTimeout(240_000);
  await signIn(page, await person(request, 'looks'));
  // What was typed is lost on purpose; the browser asks, and the answer is yes.
  page.on('dialog', (dialog) => { void dialog.accept(); });
  const found: string[] = [];
  for (const theme of THEMES) {
    await page.setViewportSize(SIZES[0]!);
    // As the person does it. The first button follows the system.
    await page.locator('#tab-appearance').click();
    await page.locator('.theme-btn').nth(1 + THEMES.indexOf(theme)).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.locator('#tab-profile').click();
    await page.locator('#display-name').fill('x'.repeat(33));
    for (const size of SIZES) {
      await page.setViewportSize(size);
      if (process.env.PROFILE_SHOTS) await page.screenshot({ path: `${process.env.PROFILE_SHOTS}/${theme}-${size.width}.png` });
      found.push(...(await faults(page)).map((f) => `${size.width} ${theme}: ${f}`));
    }
    const { violations } = await new AxeBuilder({ page }).include('.profile').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    found.push(...violations.map((v: { id: string; nodes: Array<{ target: unknown }> }) => `${theme}: ${v.id} ${JSON.stringify(v.nodes.map((n) => n.target))}`));
    await page.locator('#display-name').fill('looks at first'); // nothing left to ask about
  }
  for (const language of ['de', 'ru', 'fr', 'ja']) {
    await page.setViewportSize(SIZES[0]!);
    await page.evaluate((to) => localStorage.setItem('bridge_locale', to), language);
    await reloadPage(page);
    await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
    await openProfile(page);
    await choice(page, 'offline').click();
    await page.locator('#display-name').fill('x'.repeat(33));
    for (const size of SIZES) {
      await page.setViewportSize(size);
      found.push(...(await faults(page)).map((f) => `${size.width} ${language}: ${f}`));
      if (process.env.PROFILE_SHOTS) await page.screenshot({ path: `${process.env.PROFILE_SHOTS}/${language}-${size.width}.png` });
    }
  }
  expect(found).toEqual([]);
});
