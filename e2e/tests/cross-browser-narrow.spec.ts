// e2e/tests/cross-browser-narrow.spec.ts
//
// PHONES AND NARROW WINDOWS: nothing lies on what one wants to press, nothing leaves the window, and a
// security warning can always be read and answered. Everything is measured in the real page.
// The keyboard is imitated through `visualViewport`, the only thing a page learns about it; a real one is a
// matter for a real device. Playwright's WebKit is not Safari on a real device either.

import { test, expect, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
import { registerFreshUser, loginViaUI, createTestServer } from '../helpers/bridge';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const PHONE = { width: 390, height: 844 };
const SIZES = [PHONE, { width: 320, height: 568 }, { width: 844, height: 390 }, { width: 600, height: 800 }, { width: 768, height: 1024 }, { width: 700, height: 520 }];

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

/** Runs before the page: a visual viewport whose lower part can be taken away like a keyboard does. */
function pretendKeyboard(): void {
  let taken = 0;
  const view = new EventTarget();
  const say = (name: string, get: () => number) => Object.defineProperty(view, name, { get });
  say('height', () => innerHeight - taken); say('width', () => innerWidth); say('scale', () => 1);
  for (const name of ['offsetTop', 'offsetLeft', 'pageTop', 'pageLeft']) say(name, () => 0);
  Object.defineProperty(window, 'visualViewport', { value: view, configurable: true });
  (window as unknown as { keyboard(height: number): void }).keyboard = (height) => { taken = height; view.dispatchEvent(new Event('resize')); };
}

const keyboard = (page: Page, height: number) => page.evaluate((h) => (window as unknown as { keyboard(height: number): void }).keyboard(h), height);
/** The same event the socket gives when the server saw a new device. */
const warn = (page: Page) => page.evaluate(() => document.dispatchEvent(new CustomEvent('bridge:account-notice', { detail: { kind: 'sign_in_new', client: 'firefox/linux/desktop' } })));

async function open(page: Page, request: Parameters<typeof registerFreshUser>[0], locale = 'tr'): Promise<void> {
  const { token, username, password } = await registerFreshUser(request, 'narrow');
  const list = await request.get(`${BASE}/api/servers`, { headers: { Authorization: `Bearer ${token}` } });
  if ((await list.json() as unknown[]).length === 0) await createTestServer(request, token, 'narrow home');
  const { id } = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { id: string };
  await page.addInitScript(pretendKeyboard);
  await page.addInitScript(([who, language]) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${who}`, 'done');
    localStorage.setItem('bridge_locale', language);
  }, [id, locale]);
  await loginViaUI(page, username, password);
  await expect(page.locator('.msg-state-empty')).toBeVisible({ timeout: 25_000 });
}

/** Everything wrong with how the page lies, in words. An empty list is a good page. */
const faults = (page: Page) => page.evaluate(() => {
  type Box = { left: number; right: number; top: number; bottom: number };
  const out: string[] = [];
  const down = window.visualViewport?.height ?? innerHeight;
  /** What is left of it after all that cuts it off. */
  const shown = (part: Element): Box | null => {
    const r = part.getBoundingClientRect();
    const box = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    for (let up = part.parentElement; up; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const q = up.getBoundingClientRect();
      box.left = Math.max(box.left, q.left); box.right = Math.min(box.right, q.right);
      box.top = Math.max(box.top, q.top); box.bottom = Math.min(box.bottom, q.top + up.clientTop + up.clientHeight);
    }
    return r.width > 0 && box.right - box.left > 1 && box.bottom - box.top > 1 && box.left < innerWidth && box.right > 0 && box.top < innerHeight && box.bottom > 0 ? box : null;
  };
  const name = (part: Element) => part.id || part.getAttribute('data-testid') || part.className.toString().slice(0, 40);
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  const front = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter((one) => one.getBoundingClientRect().height > 0).pop();
  const controls = [...(front ?? document).querySelectorAll('button, input, textarea')].filter((one) => !one.closest('.toast'));
  const messages = document.getElementById('messages-area');
  for (const toast of document.querySelectorAll('.toast')) {
    const at = toast.getBoundingClientRect();
    if (at.top < 0 || at.left < 0 || at.right > innerWidth + 1 || at.bottom > down + 1) out.push('a message is not wholly seen');
    const text = toast.querySelector('.toast-text');
    if (text && text.scrollWidth > text.clientWidth + 1) out.push('its words are cut');
    for (const press of toast.querySelectorAll('button')) {
      const q = press.getBoundingClientRect();
      const hit = document.elementFromPoint((q.left + q.right) / 2, (q.top + q.bottom) / 2);
      if (!hit || !press.contains(hit)) out.push(`${name(press)} of the message is under ${hit ? name(hit) : 'nothing'}`);
    }
    for (const part of controls) {
      const q = shown(part);
      // In a conversation too short for it, one scrolls it free.
      if (!q || (messages?.contains(part) && messages.scrollHeight > messages.clientHeight + 4)) continue;
      if (q.left < at.right - 1 && q.right > at.left + 1 && q.top < at.bottom - 1 && q.bottom > at.top + 1) out.push(`a message lies on ${name(part)}`);
    }
  }
  for (const part of controls) {
    const q = shown(part);
    const r = part.getBoundingClientRect();
    if (q && !part.closest('[role="tablist"], .settings-sidebar, .server-list') && ((r.left < innerWidth - 1 && q.right > innerWidth + 1) || (q.left < -1 && r.right > 1))) out.push(`${name(part)} leaves the window`);
  }
  const composer = document.getElementById('msg-input-wrap');
  if (!front && composer && composer.getBoundingClientRect().bottom > down + 1) out.push('the message box is not wholly seen');
  return [...new Set(out)];
});
const good = (page: Page, where: string) => expect.poll(() => faults(page), { message: where, timeout: 4_000 }).toEqual([]);

test('a security warning lies on nothing, whatever the window, the drawer and the keyboard do', async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await open(page, request);
  await expect(page.locator('#mnav-chat')).toHaveAttribute('aria-current', 'page');
  await warn(page);
  await warn(page);
  await expect(page.locator('.toast')).toHaveCount(1);
  for (const size of SIZES) {
    const at = `${size.width}x${size.height}`;
    await page.setViewportSize(size);
    await good(page, at);
    await page.locator('#msg-input').fill('taslak');
    await keyboard(page, Math.round(size.height * .42));
    await good(page, `${at} with the keyboard`);
    await keyboard(page, 0);
    await expect(page.locator('#msg-input')).toHaveValue('taslak');
    if (size.width <= 600) for (const drawer of ['servers', 'channels', 'members']) {
      await page.locator(`#mnav-${drawer}`).click();
      await good(page, `${at} ${drawer}`);
      await page.locator('#mnav-chat').click();
    }
    await good(page, `${at} again`);
  }
  // It is still there, and it still leads to the place where one can do something about it.
  await page.setViewportSize(PHONE);
  await page.getByTestId('toast-action').click();
  await expect(page.locator('#tab-security')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.toast')).toHaveCount(0);
});

test('dialogs end above the warning and above the keyboard', async ({ page, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize(PHONE);
  await open(page, request);
  await warn(page);
  for (const [action, close] of [['openSettingsModal', '.settings-close'], ['showInbox', '.inbox-close'], ['showSaved', '.saved-close'], ['openPinnedMessages', '.pin-close']] as const) {
    await page.evaluate((what) => {
      const button = document.createElement('button');
      button.dataset.bridgeAction = what;
      document.body.append(button); button.click(); button.remove();
    }, action);
    await expect(page.locator(close)).toBeVisible();
    for (const size of [PHONE, { width: 320, height: 568 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      await good(page, `${action} ${size.width}`);
      await keyboard(page, Math.round(size.height * .42));
      await good(page, `${action} ${size.width} with the keyboard`);
      await keyboard(page, 0);
    }
    await page.locator(close).click();
    await expect(page.locator(close)).toHaveCount(0);
  }
});

test('long languages and every width: nothing is cut and the empty conversation stands in the middle', async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page, request, 'ru');
  await warn(page);
  await good(page, 'ru 320');
  await page.locator('.toast-close').click();
  await expect(page.locator('.toast')).toHaveCount(0);
  for (const width of [320, 360, 430, 480, 600, 601, 660, 720, 721, 768, 800, 860, 861, 960, 1024]) {
    await page.setViewportSize({ width, height: 700 });
    await good(page, `width ${width}`);
    const off = await page.evaluate(() => {
      const area = document.getElementById('messages-area')!.getBoundingClientRect();
      const words = document.querySelector('.msg-state-empty')!.getBoundingClientRect();
      return [Math.abs(words.left + words.right - area.left - area.right) / 2, Math.abs(words.top + words.bottom - area.top - area.bottom) / 2];
    });
    expect(off[0], `sideways at ${width}`).toBeLessThanOrEqual(1);
    expect(off[1], `upright at ${width}`).toBeLessThanOrEqual(8);
  }
});

test('a tip does not stay after a press, and the keyboard still brings it', async ({ page, request }) => {
  await page.setViewportSize(PHONE);
  await open(page, request);
  const tip = () => page.evaluate(() => Number(getComputedStyle(document.getElementById('btn-header-more')!, '::after').opacity));
  await page.locator('#mnav-profile').click();
  await page.locator('.settings-close').click();
  // The mouse goes elsewhere: where the closing button was, the other one lies now.
  await page.mouse.move(100, 400);
  await page.evaluate(() => document.getElementById('btn-header-more')!.focus());
  await page.waitForTimeout(400);
  expect(await tip()).toBe(0);
  // With the key itself, from the button before it: what a browser shows after `focus()` in a script is its own matter.
  // Safari goes past buttons unless Option is held.
  const tab = test.info().project.name === 'webkit' ? 'Alt+Tab' : 'Tab';
  await page.evaluate(() => {
    const more = document.getElementById('btn-header-more')!;
    const all = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]')].filter((n) => n.tabIndex >= 0 && !n.hasAttribute('disabled') && n.checkVisibility({ visibilityProperty: true }));
    all[all.indexOf(more) - 1]!.focus();
  });
  await page.keyboard.press(tab);
  await expect(page.locator('#btn-header-more')).toBeFocused();
  await expect.poll(tip).toBe(1);
});
