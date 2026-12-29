// e2e/tests/cross-browser-password-strength.spec.ts
//
// THE STRENGTH OF A PASSWORD, in every engine, theme, language and size: the colour, how many of the four parts are filled and the
// words belong to the same assessment at the very moment something was typed, each of them can be told from the ground it is drawn
// on, and nobody needs the colour. Then the part of the settings that changes and removes the password.
// With STRENGTH_SHOTS=<folder> pictures are kept.

import { test, expect, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
import { registerFreshUser, loginViaUI } from '../helpers/bridge';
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
const SHOTS = process.env.STRENGTH_SHOTS;
const SIZES = [[320, 568], [390, 780], [568, 320], [768, 1024], [1280, 800], [1920, 1080], [2560, 1440], [3840, 2160]] as const;
/** From the weakest to the strongest: what is typed, and how much of the bar it fills. */
const LEVELS = [['weak', 'abc', 0.25], ['fair', 'kestane7', 0.5], ['good', 'kestane duv7', 0.75], ['strong', 'mavi kapı yağmur 42 kestane', 1]] as const;
test.use({ ignoreHTTPSErrors: BASE.startsWith('https://localhost'), storageState: { cookies: [], origins: [] } });
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

/** Types and measures without giving a transition time to end. */
const typed = (page: Page, input: string, bar: string, value: string) => page.evaluate(async ([input, bar, value]) => {
  const field = document.querySelector<HTMLInputElement>(input!)!;
  field.value = value!;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((done) => requestAnimationFrame(done));
  const part = document.querySelector<HTMLElement>(bar!)!;
  const fill = part.querySelector<HTMLElement>('i')!;
  const track = fill.parentElement!;
  const pixel = (...colours: string[]) => {
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    for (const colour of colours) { c.fillStyle = colour; c.fillRect(0, 0, 1, 1); }
    return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const light = (rgb: number[]) => { const [r, g, b] = rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  const grounds: string[] = [];
  for (let n: HTMLElement | null = track.parentElement; n; n = n.parentElement) grounds.unshift(getComputedStyle(n).backgroundColor);
  const colour = getComputedStyle(fill).backgroundColor;
  const [on, off, ground] = [pixel(...grounds, getComputedStyle(track).backgroundColor, colour), pixel(...grounds, getComputedStyle(track).backgroundColor), pixel(...grounds)];
  const contrast = (a: number[], b: number[]) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
  return { level: part.dataset.level, filled: fill.getBoundingClientRect().width / track.getBoundingClientRect().width, colour, words: part.textContent!.trim(),
    onGround: contrast(on, ground), onTrack: contrast(on, off), live: part.getAttribute('role'), hidden: track.getAttribute('aria-hidden') };
}, [input, bar, value]);

async function agrees(page: Page, input: string, bar: string, texts: Record<string, string>, where: string): Promise<void> {
  const colours: string[] = [];
  // Another language is fetched first; from then on nothing is waited for.
  await expect.poll(async () => (await typed(page, input, bar, 'abc')).words, { message: where }).toContain(texts.auth_strength_weak!);
  // Up, and down again: a colour that lags belongs to the one from before.
  for (const [level, value, filled] of [...LEVELS, ...[...LEVELS].reverse()]) {
    const now = await typed(page, input, bar, value);
    expect.soft(now.level, `${where} ${value}`).toBe(level);
    expect.soft(now.filled, `${where} ${level}`).toBeCloseTo(filled, 1);
    expect.soft(now.words, `${where} ${level}`).toContain(texts[`auth_strength_${level}`]!);
    expect.soft(now.onGround, `${where} ${level} ${now.colour}`).toBeGreaterThanOrEqual(3);
    expect.soft(now.onTrack, `${where} ${level} ${now.colour} against the empty parts`).toBeGreaterThanOrEqual(1.5);
    expect.soft([now.live, now.hidden]).toEqual(['status', 'true']);
    colours.push(now.colour);
  }
  expect.soft(colours.slice(4).reverse(), `${where}: the same colour each time`).toEqual(colours.slice(0, 4));
  expect.soft(new Set(colours.slice(0, 3)).size, `${where}: ${colours.slice(0, 4)}`).toBe(3);
}
const look = async (page: Page, where: string, name: string) => {
  const found = await new AxeBuilder({ page }).include(where).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect.soft(found.violations.map((one: { id: string; nodes: Array<{ target: string[] }> }) => `${name} ${one.id} ${one.nodes[0]?.target}`)).toEqual([]);
};
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-${name}.png` }); };
const wide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test('the registration form says the same in colour, parts and words in every theme and language', async ({ page }) => {
  test.setTimeout(300_000);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.locator('#auth-tab-register').click();
  await page.locator('#auth-language').selectOption('en');
  const themes = await page.locator('#auth-theme option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
  expect(themes.length).toBeGreaterThanOrEqual(4);
  for (const theme of themes) {
    await page.locator('#auth-theme').selectOption(theme);
    await agrees(page, '#r-password', '#r-password-strength', en as Record<string, string>, theme);
    await look(page, '#r-password-strength', theme);
    await typed(page, '#r-password', '#r-password-strength', LEVELS[1][1]);
    await shot(page, `register-${theme}`);
  }
  for (const [i, language] of Object.keys(TEXTS).entries()) {
    await page.locator('#auth-language').selectOption(language);
    const [width, height] = SIZES[i % SIZES.length]!;
    await page.setViewportSize({ width, height });
    await agrees(page, '#r-password', '#r-password-strength', TEXTS[language]!, `${language} ${width}`);
    expect.soft(await wide(page), `${language} ${width}`).toBeLessThanOrEqual(0);
  }
});

test('the settings say the same, and the password part fits every language, theme and size', async ({ page, request }) => {
  test.setTimeout(420_000);
  const user = await registerFreshUser(request, `guc${test.info().project.name}`);
  await page.addInitScript(() => {
    const real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const themes = await page.locator('#auth-theme option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
  await loginViaUI(page, user.username, user.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await page.keyboard.press('Escape'); await expect(start).toBeHidden(); }
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-security').click();
  const part = page.getByTestId('sec-password-part');
  await page.getByTestId('sec-password-open').click();
  const [input, bar] = ['[data-testid="sec-password-next"]', '[data-testid="sec-password-strength"]'];
  await page.locator(input).fill('abc');
  const set = (id: string, value: string) => page.evaluate(([id, value]) => { const n = document.querySelector<HTMLSelectElement>(id!)!; n.value = value!; n.dispatchEvent(new Event('change', { bubbles: true })); }, [id, value]);
  const languages = Object.keys(TEXTS);
  for (const [i, theme] of themes.entries()) {
    const language = languages[i % languages.length]!;
    await set('#auth-language', language);
    await set('#auth-theme', theme);
    await agrees(page, input, bar, TEXTS[language]!, `${theme} ${language}`);
    await look(page, bar, theme);
    await page.locator(bar).scrollIntoViewIfNeeded();
    await shot(page, `settings-${theme}`);
  }
  await page.locator('form', { has: page.locator(input) }).locator('button[type="button"].ui-btn').last().click();
  for (const language of languages) {
    await set('#auth-language', language);
    await expect(page.getByTestId('sec-password-remove')).toBeVisible();
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      expect.soft(await wide(page), `${language} ${width}`).toBeLessThanOrEqual(0);
      const cut = await page.getByTestId('sec-password-remove').evaluate((button) => [...button.closest('section')!.querySelectorAll('button, p, span, label')]
        .filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline').map((n) => n.textContent));
      expect.soft(cut, `${language} ${width}`).toEqual([]);
    }
    await page.setViewportSize({ width: 390, height: 780 });
    await part.scrollIntoViewIfNeeded().catch(() => undefined);
    await shot(page, `part-${language}`);
  }
});
