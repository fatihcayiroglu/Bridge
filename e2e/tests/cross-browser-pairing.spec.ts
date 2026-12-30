// e2e/tests/cross-browser-pairing.spec.ts
//
// A NEW DEVICE SIGNED IN BY ANOTHER ONE, in every engine and against the real server: two separate browsers, one with a session
// and one without. By typing the code and by opening the scanned link; allowed, refused, given up and cut off, and what is left in
// the address. Then the page and the question in all ten languages, in every theme and in the sizes of phones, tablets and screens.
// With PAIR_SHOTS=<folder> every page is kept as a picture; each code in them was given up before the test went on.

import { test, expect, type Browser, type Page } from '@playwright/test';
import { registerFreshUser, loginViaUI, reloadPage } from '../helpers/bridge';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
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
test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce' } as Parameters<typeof test.use>[0]);

async function blank(browser: Browser, size = { width: 1280, height: 800 }): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', baseURL: BASE, viewport: size });
  await context.addInitScript(() => {
    const real = Storage.prototype.getItem;
    // The welcome tour is another matter; whose it is, is only known after the sign-in.
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
  });
  const page = await context.newPage();
  // Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
  await settleFirefoxCoopSwap(page);
  await page.goto('/');
  return page;
}
const languages = ['tr', 'en', 'de', 'fr', 'es', 'pt', 'ru', 'ja', 'ko', 'zh'] as const;
// Phones standing and lying, tablets, desktops, what is left of 1280x720 at 125, 150 and 200 %, and screens up to 8K.
const sizes = [[320, 568], [360, 640], [390, 780], [480, 800], [568, 320], [640, 360], [640, 400], [740, 360], [844, 390], [853, 480], [1024, 576],
  [720, 1024], [1080, 800], [1280, 800], [1920, 1080], [2560, 1440], [3840, 2160], [7680, 4320]] as const;
/** The colour that is really painted at one point, which is not always what the styles say already. */
async function painted(page: Page, x: number, y: number): Promise<number[]> {
  const shot = (await page.screenshot({ clip: { x, y, width: 2, height: 2 }, scale: 'css' })).toString('base64');
  return page.evaluate(async (data) => {
    const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
    const canvas = document.createElement('canvas').getContext('2d')!;
    canvas.drawImage(picture, 0, 0);
    return [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, shot);
}
const numbers = (colour: string) => colour.match(/[\d.]+/g)!.slice(0, 3).map(Number);
const cardColour = (page: Page) => page.locator('.auth-card').evaluate((n) => getComputedStyle(n).backgroundColor);
/** The sign-in screen's own choice; signed in it is not shown, but it is the same one as in the settings. */
const choose = (page: Page, id: 'auth-language' | 'auth-theme', value: string) => answered(`choosing ${value}`, page.locator(`#${id}`).evaluate((n, v) => { (n as HTMLSelectElement).value = v; n.dispatchEvent(new Event('change', { bubbles: true })); }, value));
/** What is asked of a page has no end of its own: a page that never answers is said here, and not by the whole test running out of time. */
function answered<T>(what: string, asked: Promise<T>, ms = 15_000): Promise<T> {
  let clock: NodeJS.Timeout;
  return Promise.race([asked, new Promise<never>((_, no) => { clock = setTimeout(() => no(new Error(`no answer in ${ms} ms: ${what}`)), ms); })]).finally(() => clearTimeout(clock));
}
/** Every line of the page with the code, in just this language and not a moment later. */
async function speaks(page: Page, language: string): Promise<void> {
  const texts = TEXTS[language]!;
  await expect(page.locator('#pair-title')).toHaveText(texts.pair_title!);
  const now = await answered(`the words in ${language}`, page.evaluate(() => ['.auth-help', '#pair-left', '#pair-state', '[data-auth-action="recovery-back"]'].map((one) => document.querySelector(`#pair-form ${one}`)!.textContent!)));
  now[1] = now[1]!.replace(/\d:\d\d/, '{time}');
  expect.soft(now, language).toEqual([texts.pair_help, texts.auth_wait_left, texts.pair_waiting, texts.back]);
}
async function askForCode(page: Page): Promise<string> {
  await page.getByTestId('pair-open').click();
  await expect(page.getByTestId('pair-code')).toHaveText(/^[A-Z]{4}-[A-Z]{4}$/, { timeout: 15_000 });
  await expect(page.locator('#pair-squares svg')).toBeVisible();
  return (await page.getByTestId('pair-code').textContent())!;
}
async function openSecurity(page: Page): Promise<void> {
  // An account without servers is greeted a moment after the sign-in; that is closed first.
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await page.keyboard.press('Escape'); await expect(start).toBeHidden(); }
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-security').click();
  await expect(page.getByTestId('sec-pair-code')).toBeVisible({ timeout: 15_000 });
}
/** The sign-in was more than ten minutes ago, or another test used its proof: then the password is asked for. */
async function decide(page: Page, what: 'confirm' | 'cancel', code: string, password: string): Promise<void> {
  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /account|hesab/i })).last();
  await expect(dialog).toContainText(code);
  await page.locator(`[data-product-dialog-action="${what}"]`).click();
  const proof = page.locator('[data-product-dialog-action="confirm"]');
  const field = page.locator('.product-dialog input[type="password"], [role="dialog"] input[type="password"]').last();
  if (what === 'confirm' && await field.isVisible({ timeout: 1500 }).catch(() => false)) { await field.fill(password); await proof.click(); }
}

test('a typed code: refused, then allowed; the new device has a session of its own', async ({ browser, request }) => {
  const who = await registerFreshUser(request, `pairing${test.info().project.name}`);
  const old = await blank(browser);
  await loginViaUI(old, who.username, who.password);
  await expect(old.locator('#app')).toBeVisible({ timeout: 25_000 });
  const fresh = await blank(browser);

  const first = await askForCode(fresh);
  await openSecurity(old);
  await old.getByTestId('sec-pair-code').fill(first.toLowerCase());
  await old.getByTestId('sec-pair-go').click();
  // The new device says that its code was opened, and that the answer is given there.
  await expect(fresh.locator('#pair-form')).toHaveAttribute('data-state', 'read', { timeout: 10_000 });
  await decide(old, 'cancel', first, who.password);
  await expect(fresh.locator('#pair-again')).toBeVisible({ timeout: 10_000 });
  await expect(fresh.getByTestId('pair-code')).toHaveText('');

  await fresh.locator('#pair-again').click();
  await expect(fresh.getByTestId('pair-code')).toHaveText(/^[A-Z]{4}-[A-Z]{4}$/);
  const second = (await fresh.getByTestId('pair-code').textContent())!;
  expect(second).not.toBe(first);
  // The refused one is worth nothing.
  await old.getByTestId('sec-pair-code').fill(first);
  await old.getByTestId('sec-pair-go').click();
  await expect(old.getByTestId('sec-pair-said')).toHaveClass(/ui-note--bad/);

  await old.getByTestId('sec-pair-code').fill(second);
  await old.getByTestId('sec-pair-go').click();
  await decide(old, 'confirm', second, who.password);
  await expect(fresh.locator('#app')).toBeVisible({ timeout: 15_000 });
  const session = (page: Page) => page.evaluate(() => (JSON.parse(atob(localStorage.getItem('token')!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { sid: string; id: string }));
  const [a, b] = [await session(old), await session(fresh)];
  expect(b.id).toBe(a.id);
  expect(b.sid).not.toBe(a.sid);
  // It lasts: the renewal cookie is its own as well.
  await reloadPage(fresh);
  await expect(fresh.locator('#app')).toBeVisible({ timeout: 25_000 });
  await old.context().close(); await fresh.context().close();
});

test('a scanned link asks after the sign-in and leaves the address', async ({ browser, request }) => {
  const who = await registerFreshUser(request, `pairing${test.info().project.name}`);
  const fresh = await blank(browser);
  const code = await askForCode(fresh);
  const phone = await blank(browser, { width: 390, height: 780 });
  // A camera opens the link in a new page.
  await phone.goto('about:blank');
  await phone.goto(`/#pair=${code.replace('-', '')}`);
  await expect.poll(() => phone.evaluate(() => location.hash)).toBe('');
  await expect(phone.getByTestId('pair-scanned')).toBeVisible();
  await phone.locator('#l-username').fill(who.username);
  await phone.locator('#l-password').fill(who.password);
  await phone.locator('[data-auth-action="login"]').click();
  await decide(phone, 'confirm', code, who.password);
  await expect(fresh.locator('#app')).toBeVisible({ timeout: 15_000 });
  await fresh.context().close(); await phone.context().close();
});

test('without a connection it says so and goes on; a code that is left is worth nothing', async ({ browser, request }) => {
  const who = await registerFreshUser(request, `pairing${test.info().project.name}`);
  const old = await blank(browser);
  await loginViaUI(old, who.username, who.password);
  await expect(old.locator('#app')).toBeVisible({ timeout: 25_000 });
  const fresh = await blank(browser);
  const left = await askForCode(fresh);
  await expect(fresh.getByTestId('pair-left')).toHaveText(/1:5\d/);
  await fresh.locator('#pair-form [data-auth-action="recovery-back"]').click();
  await expect(fresh.locator('#l-username')).toBeVisible();
  await openSecurity(old);
  const enter = async (code: string) => { await old.getByTestId('sec-pair-code').fill(code); await old.getByTestId('sec-pair-go').click(); };
  await enter(left);
  await expect(old.getByTestId('sec-pair-said')).toHaveClass(/ui-note--bad/);

  const code = await askForCode(fresh);
  await fresh.context().setOffline(true);
  await expect(fresh.locator('#pair-form')).toHaveAttribute('data-state', 'lost', { timeout: 15_000 });
  await enter(code);
  await decide(old, 'confirm', code, who.password);
  await expect(old.getByTestId('sec-pair-said')).toHaveClass(/ui-note--good/);
  // Allowed while it was away: it is signed in as soon as it is back.
  await fresh.context().setOffline(false);
  await expect(fresh.locator('#app')).toBeVisible({ timeout: 20_000 });
  await old.context().close(); await fresh.context().close();
});

/** What is cut off, sticks out or lies on something else within `root`. */
const misplaced = (page: Page, root: string) => page.evaluate((selector) => {
  const found: string[] = [];
  if (document.documentElement.scrollWidth > innerWidth) found.push(`page ${document.documentElement.scrollWidth} > ${innerWidth}`);
  const seen = [...document.querySelectorAll<HTMLElement>(`${selector} :is(h1, h2, p, button, input, select, label, .pair-squares)`)].filter((n) => n.checkVisibility() && n.getBoundingClientRect().height > 0);
  for (const node of seen) {
    const box = node.getBoundingClientRect(), name = `${node.tagName}#${node.id}.${node.className}`;
    if (box.left < 0 || box.right > innerWidth + 0.5) found.push(`${name} sticks out`);
    if (!/INPUT|SELECT/.test(node.tagName) && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).display !== 'inline') found.push(`${name} is cut`);
  }
  for (const [i, one] of seen.entries()) for (const other of seen.slice(i + 1)) {
    if (one.contains(other) || other.contains(one)) continue;
    const [a, b] = [one.getBoundingClientRect(), other.getBoundingClientRect()];
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`${one.id || one.tagName} lies on ${other.id || other.tagName}`);
  }
  return found;
}, root);
/** Until the window has its size and the colours have faded over: both take some pictures' time, in WebKit a little more. */
async function settled(page: Page): Promise<void> {
  const size = page.viewportSize()!;
  await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [size.width, size.height] as const);
  await page.evaluate(async () => {
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    await frame(); await frame();
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined)));
    await frame();
  });
}
const inView = (page: Page, selector: string) => page.locator(selector).evaluate((n) => { const b = n.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight + 0.5 && b.width > 0; });

test('the code in ten languages, every theme and size: whole, readable and to be left without scrolling', async ({ browser }) => {
  // WebKit takes 4.8 to 5.0 minutes for all of it; the colours of every theme are compared across the languages, so it
  // stays one test, with time to spare.
  test.setTimeout(480_000);
  const page = await blank(browser);
  const themes = await page.locator('#auth-theme option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
  await askForCode(page);
  const colours = new Map<string, string>();
  for (const language of languages) {
    // What is said already changes with the language, the time as well, and it does not start again.
    await page.locator('#auth-language').selectOption(language);
    await speaks(page, language);
    // Every size and theme takes longer than one code lives.
    await page.locator('#pair-form [data-auth-action="recovery-back"]').click();
    await askForCode(page);
    for (const [i, [width, height]] of sizes.entries()) {
      await page.setViewportSize({ width, height });
      await settled(page);
      await page.locator('#auth-screen').evaluate((n) => { n.scrollTop = 0; });
      const pictured = themes[(i + languages.indexOf(language)) % themes.length]!;
      for (const theme of themes) {
        const where = `${language} ${width}x${height} ${theme}`;
        await page.locator('#auth-theme').selectOption(theme);
        // At once: no fade, no colours of the theme before, and the same ones in every language and size.
        const colour = await cardColour(page);
        expect.soft(colour, `${where}: the colour`).toBe(colours.get(theme) ?? colour);
        if (!colours.has(theme)) colours.set(theme, colour);
        expect.soft(await misplaced(page, '.auth-card'), where).toEqual([]);
        for (const one of ['#pair-squares', '#pair-form [data-auth-action="recovery-back"]', '#auth-language', '#auth-theme']) expect.soft(await inView(page, one), `${where}: ${one}`).toBe(true);
        const qr = await page.locator('#pair-squares').evaluate((n) => {
          const [svg, look] = [n.querySelector('svg')!, getComputedStyle(n)];
          return { square: n.getBoundingClientRect().width / svg.viewBox.baseVal.width, border: -svg.viewBox.baseVal.x, light: look.backgroundColor, dark: getComputedStyle(svg).fill };
        });
        expect.soft(qr, where).toMatchObject({ border: 4, light: 'rgb(255, 255, 255)', dark: 'rgb(0, 0, 0)' });
        expect.soft(qr.square, `${where}: size of one square`).toBeGreaterThanOrEqual(4);
        expect.soft(Math.abs(qr.square - Math.round(qr.square)), `${where}: whole pixels`).toBeLessThan(0.02);
        const card = (await page.locator('.auth-card').boundingBox())!;
        if (height >= 1000) expect.soft(card.height / height, `${where}: not a stamp in a large window`).toBeGreaterThan(0.4);
        if (process.env.PAIR_SHOTS && theme === pictured) await page.screenshot({ path: `${process.env.PAIR_SHOTS}/${test.info().project.name}-${language}-${width}x${height}-${theme}.png` });
      }
    }
  }
  expect(new Set([...colours].filter(([theme]) => theme !== 'system').map(([, colour]) => colour)).size, 'every theme has its own colour').toBe(themes.length - 1);
  // What is painted right after the choice is that theme, and the one of the system is followed while the page is open.
  await page.setViewportSize({ width: 1280, height: 800 });
  await settled(page);
  const corner = async () => { const box = (await page.locator('.auth-card').boundingBox())!; return painted(page, Math.round(box.x + 20), Math.round(box.y + box.height / 2)); };
  for (const theme of themes) {
    await page.locator('#auth-theme').selectOption(theme);
    const [seen, said] = [await corner(), numbers(colours.get(theme)!)];
    expect.soft(Math.max(...seen.map((v, i) => Math.abs(v - said[i]!))), `${theme} is painted at once: ${seen} for ${said}`).toBeLessThanOrEqual(3);
  }
  await page.locator('#auth-theme').selectOption('system');
  for (const colorScheme of ['light', 'dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect.poll(() => cardColour(page), { message: `the system turns ${colorScheme}` }).toBe(colours.get(colorScheme));
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await expect(page.locator('#auth-theme')).toHaveValue('system');
  }
  // Letters and lines further apart (WCAG 1.4.12), and half as large again: longer, but nothing is cut and all can be reached.
  for (const css of ['#auth-screen * { line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important; }', '.auth-card :is(h2, p, button) { font-size: 21px !important; }']) {
    await page.evaluate((text) => { const sheet = new CSSStyleSheet(); sheet.replaceSync(text); document.adoptedStyleSheets = [sheet]; }, css);
    for (const [width, height] of [[320, 568], [568, 320], [390, 780]] as const) {
      await page.setViewportSize({ width, height });
      await settled(page);
      expect.soft(await misplaced(page, '.auth-card'), `${css} ${width}x${height}`).toEqual([]);
      for (const one of ['#pair-squares', '#pair-form [data-auth-action="recovery-back"]', '#auth-theme']) {
        await page.locator(one).scrollIntoViewIfNeeded();
        expect.soft(await inView(page, one), `${css} ${width}x${height}: ${one}`).toBe(true);
      }
    }
  }
  await page.evaluate(() => { document.adoptedStyleSheets = []; });
  await page.setViewportSize({ width: 320, height: 568 });
  for (const theme of themes) {
    await page.locator('#auth-theme').selectOption(theme);
    await settled(page);
    const found = await new AxeBuilder({ page }).include('#auth-screen').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    expect(found.violations.map((v: { id: string }) => v.id), theme).toEqual([]);
  }
  await page.locator('#pair-form [data-auth-action="recovery-back"]').click();
  await expect(page.locator('#l-username')).toBeVisible();
  await page.context().close();
});

test('the question before a device is let in, in ten languages: whole, also above a keyboard', async ({ browser, request }) => {
  test.setTimeout(300_000);
  // Two people, so that nobody asks more often than the server allows.
  for (const half of [languages.slice(0, 5), languages.slice(5)]) {
    const who = await registerFreshUser(request, `pairask${half[0]}${test.info().project.name}`);
    const old = await blank(browser);
    await loginViaUI(old, who.username, who.password);
    await expect(old.locator('#app')).toBeVisible({ timeout: 25_000 });
    await openSecurity(old);
    for (const language of half) {
      const fresh = await blank(browser);
      const code = await askForCode(fresh);
      await choose(old, 'auth-language', language);
      await expect(old.locator('#sec-pair-help')).toHaveText(TEXTS[language]!.pair_enter_help!);
      for (const [width, height] of [[320, 568], [320, 300], [568, 320]] as const) {
        await old.setViewportSize({ width, height });
        await old.getByTestId('sec-pair-code').scrollIntoViewIfNeeded();
        expect.soft(await misplaced(old, 'form.pair'), `${language} ${width}x${height}: the field`).toEqual([]);
      }
      await old.setViewportSize({ width: 320, height: 568 });
      await old.getByTestId('sec-pair-code').fill(code);
      await old.getByTestId('sec-pair-go').click();
      await expect(old.locator('.bridge-product-dialog')).toContainText(code);
      await expect(old.locator('.bridge-product-dialog-warning')).toHaveText(TEXTS[language]!.pair_ask_only!.replace('{code}', code));
      for (const [width, height] of [[320, 568], [390, 780], [568, 320], [640, 360], [1280, 800], [3840, 2160]] as const) {
        await old.setViewportSize({ width, height });
        const where = `${language} ${width}x${height}: the question`;
        expect.soft(await misplaced(old, '.bridge-product-dialog'), where).toEqual([]);
        for (const what of ['cancel', 'confirm']) {
          await old.locator(`[data-product-dialog-action="${what}"]`).scrollIntoViewIfNeeded();
          expect.soft(await inView(old, `[data-product-dialog-action="${what}"]`), `${where}, ${what}`).toBe(true);
        }
        const buttons = await old.locator('[data-product-dialog-action]').evaluateAll((all) => all.map((n) => { const b = n.getBoundingClientRect(); return [b.width, b.height].map(Math.round); }));
        expect.soft(buttons[0], `${where}: both of one size`).toEqual(buttons[1]);
        expect.soft(buttons[0]![1], where).toBeGreaterThanOrEqual(44);
        if (process.env.PAIR_SHOTS) await old.screenshot({ path: `${process.env.PAIR_SHOTS}/${test.info().project.name}-ask-${language}-${width}x${height}.png` });
      }
      if (language === half[0]) {
        for (const theme of await old.locator('#auth-theme option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value))) {
          await choose(old, 'auth-theme', theme);
          await settled(old);
          const found = await new AxeBuilder({ page: old }).include('.bridge-product-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
          expect.soft(found.violations.map((v: { id: string }) => v.id), `${theme}: the question`).toEqual([]);
          if (process.env.PAIR_SHOTS) await old.screenshot({ path: `${process.env.PAIR_SHOTS}/${test.info().project.name}-theme-${theme}.png` });
        }
      }
      // The safe answer has the focus, the keyboard stays in the question, and Enter on it lets nobody in.
      const focused = () => old.evaluate(() => (document.activeElement as HTMLElement).dataset.productDialogAction);
      await old.locator('[data-product-dialog-action="cancel"]').focus();
      for (const next of ['confirm', 'cancel', 'confirm', 'cancel']) { await old.keyboard.press('Tab'); await expect.poll(focused, { message: `${language}: Tab` }).toBe(next); }
      await old.keyboard.press(language === half[0] ? 'Escape' : 'Enter');
      await expect(fresh.locator('#pair-again')).toBeVisible({ timeout: 10_000 });
      await fresh.context().close();
    }
    await old.context().close();
  }
});

test('several people pair at the same time, each in a language of their own', async ({ browser, request }) => {
  test.setTimeout(180_000);
  const pairs = [['tr', 'ja'], ['ru', 'de'], ['pt', 'en']] as const;
  const people = [];
  for (const [i] of pairs.entries()) people.push(await registerFreshUser(request, `pairmany${i}${test.info().project.name}`));
  const sides = await Promise.all(pairs.map(async ([mine, theirs], i) => {
    const old = await blank(browser), fresh = await blank(browser, { width: 390, height: 780 });
    await loginViaUI(old, people[i]!.username, people[i]!.password);
    await expect(old.locator('#app')).toBeVisible({ timeout: 25_000 });
    await openSecurity(old);
    await choose(old, 'auth-language', mine);
    await fresh.locator('#auth-language').selectOption(theirs);
    return { old, fresh, mine, theirs, who: people[i]!, code: await askForCode(fresh) };
  }));
  expect(new Set(sides.map((s) => s.code)).size).toBe(sides.length);
  // For some seconds, while every page counts and asks: each keeps to its own language, also after others change theirs.
  for (let i = 0; i < 4; i += 1) {
    await Promise.all(sides.map((s) => speaks(s.fresh, s.theirs)));
    await sides[0]!.fresh.waitForTimeout(700);
  }
  const quick = sides[0]!.fresh;
  for (const language of [...languages, 'fr', 'ko', 'ja']) await choose(quick, 'auth-language', language);
  await speaks(quick, 'ja');
  await speaks(sides[1]!.fresh, 'de');
  await Promise.all(sides.map(async (s) => {
    await s.old.getByTestId('sec-pair-code').fill(s.code);
    await s.old.getByTestId('sec-pair-go').click();
    await expect(s.old.locator('.bridge-product-dialog h2')).toHaveText(TEXTS[s.mine]!.pair_ask_title!);
    await decide(s.old, 'confirm', s.code, s.who.password);
    await expect(s.fresh.locator('#app')).toBeVisible({ timeout: 20_000 });
  }));
  for (const s of sides) {
    const id = (page: Page) => page.evaluate(() => (JSON.parse(atob(localStorage.getItem('token')!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { id: string }).id);
    expect(await id(s.fresh)).toBe(await id(s.old));
    await expect(s.fresh.locator('html')).toHaveAttribute('lang', s.theirs);
    await s.old.context().close(); await s.fresh.context().close();
  }
});
