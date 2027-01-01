// EVERY BUTTON OF THE SERVER SETTINGS DOES SOMETHING: each one that can be pressed is pressed, on every tab, as the owner. It must ask the
// server, change what is on the screen, open a question or a file, or move the focus. A button that does none of that is a button that lies.
// One that cannot be pressed must look like it and be told to a screen reader. What would remove something is only pressed up to its question.

import { test, expect, type Page } from '@playwright/test';
import { registerFreshUser, loginViaUI, createTestServer, createTestChannel } from '../helpers/bridge';

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block' } as Parameters<typeof test.use>[0]);
test.skip(({ browserName }) => browserName !== 'chromium', 'what a button does is the same in every engine');

const WINDOW = '[role="dialog"]:has([data-tab])';

async function open(page: Page, tab?: string): Promise<void> {
  await page.evaluate(() => {
    const button = Object.assign(document.createElement('button'), { hidden: true });
    button.dataset.bridgeAction = 'openServerSettings';
    document.body.append(button); button.click(); button.remove();
  });
  await expect(page.locator(WINDOW)).toBeVisible();
  if (tab) await page.locator(`${WINDOW} [data-tab="${tab}"]`).click();
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => undefined);
  await page.waitForTimeout(250);
}
type Button = { index: number; name: string; off: boolean; plain: boolean; leaves: string; pressed: boolean };
/** The buttons of the tab that is open, by their place; the list of tabs is not among them. With `press`, that one is pressed. */
const buttons = (page: Page, press = -1) => page.locator(WINDOW).evaluate((front, which): Button[] => {
  const all = [...front.querySelectorAll<HTMLButtonElement>('button, [role="switch"], a[href]')]
    .filter((one) => !one.closest('[data-tab]') && one.getClientRects().length > 0 && getComputedStyle(one).visibility !== 'hidden');
  if (which >= 0) {
    const state = { changed: 0 };
    new MutationObserver((list) => { state.changed += list.length; }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    Object.assign(window, { state });
    all[which]?.click();
  }
  return all.map((one, index) => {
    const look = getComputedStyle(one);
    const link = one.closest('a');
    return {
      index, name: (one.getAttribute('aria-label') || one.textContent || one.title || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      off: one.disabled || one.getAttribute('aria-disabled') === 'true', plain: look.cursor === 'pointer' && look.opacity === '1',
      leaves: link?.target === '_blank' ? link.href : '',
      pressed: one.getAttribute('aria-pressed') === 'true',
    };
  });
}, press);
/** Whether the page did anything within half a second. */
const answered = (page: Page) => page.waitForFunction(() => (window as unknown as { state?: { changed: number } }).state?.changed !== 0, undefined, { timeout: 500, polling: 30 }).then(() => true, () => false);

test('every button of every tab answers', async ({ page, request }) => {
  test.setTimeout(480_000);
  const user = await registerFreshUser(request, 'admbtn');
  const server = await createTestServer(request, user.token, `buttons ${user.username}`);
  await createTestChannel(request, user.token, (server as { _id?: string; id?: string })._id ?? (server as { id: string }).id, 'general-talk');
  await page.addInitScript((id) => { localStorage.setItem('bridge_onboarding_v3:anon', 'done'); localStorage.setItem(`bridge_onboarding_v3:${id}`, 'done'); localStorage.setItem('bridge_locale', 'en'); }, (JSON.parse(Buffer.from(user.token.split('.')[1]!, 'base64url').toString()) as { id: string }).id);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let asked = 0; let files = 0;
  page.on('request', (one) => { if (one.url().includes('/api/')) asked += 1; });
  page.on('filechooser', () => { files += 1; });
  page.on('download', () => { files += 1; });
  page.on('popup', (one) => { files += 1; void one.close(); });
  await loginViaUI(page, user.username, user.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });

  await open(page);
  const tabs = await page.locator(`${WINDOW} [data-tab]`).evaluateAll((all) => all.map((one) => (one as HTMLElement).dataset.tab!));
  expect(tabs.length).toBeGreaterThan(10);
  const dead: string[] = []; const pressed: string[] = [];
  for (const tab of tabs) {
    await page.reload();
    await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
    await open(page, tab);
    const press = async (one: Button): Promise<boolean | null> => {
      if (!await page.locator(WINDOW).isVisible()) await open(page, tab);
      // Something pressed before may have opened or closed a part of the tab: the same name is looked for.
      const now = await buttons(page);
      const same = now.find((other) => other.name === one.name && other.index === one.index) ?? now.find((other) => other.name === one.name);
      if (!same || same.off) return null;
      const before = asked + files;
      await buttons(page, same.index);
      const does = await answered(page) || asked + files > before;
      // A question on top is answered with no.
      const no = page.locator('[data-product-dialog-action="cancel"]');
      if (await no.isVisible().catch(() => false)) await no.click();
      return does;
    };
    const ordered = (await buttons(page)).sort((a, b) => Number(a.pressed) - Number(b.pressed));
    for (const one of ordered) {
      if (one.off) { if (one.plain) dead.push(`${tab}: "${one.name}" cannot be pressed and does not look like it`); continue; }
      if (!one.name) { dead.push(`${tab}: a button without a name (${one.index})`); continue; }
      // What leaves Bridge is not followed here.
      if (one.leaves) { if (!one.leaves.startsWith('https://')) dead.push(`${tab}: "${one.name}" leads to ${one.leaves}`); continue; }
      let does = await press(one);
      // The same answer twice ("choose a member") changes nothing on the screen: on a fresh page it has to come.
      if (does === false) { await page.reload(); await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 }); await open(page, tab); does = await press(one); }
      if (does !== null) pressed.push(`${tab}: ${one.name}`);
      if (does === false) dead.push(`${tab}: "${one.name}" does nothing`);
    }
  }
  test.info().annotations.push({ type: 'pressed', description: String(pressed.length) });
  if (process.env.ADMIN_BUTTONS_REPORT) require('fs').writeFileSync(process.env.ADMIN_BUTTONS_REPORT, JSON.stringify({ tabs, pressed, dead, errors }, null, 1));
  expect(pressed.length).toBeGreaterThan(25);
  expect(dead).toEqual([]);
  expect(errors).toEqual([]);
});
