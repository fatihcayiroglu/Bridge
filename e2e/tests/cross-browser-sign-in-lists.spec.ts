// e2e/tests/cross-browser-sign-in-lists.spec.ts
//
// LANGUAGE AND THEME BEFORE SIGNING IN: both lists say what is chosen, from the first picture on, also while the app is
// still on its way or cannot come at all; and in every language, theme and size the whole word is there and can be read.
import { test, expect, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';

const THEMES = ['system', 'dark', 'light', 'amoled', 'aurora', 'midnight'] as const;
const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'] as const;
const SIZES = [[320, 568], [390, 844], [568, 320], [768, 1024], [1280, 800], [2560, 1440]] as const;
const SHOTS = process.env.LISTS_SHOTS;
test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block', locale: 'en-GB' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

/** What is wrong with the two lists as they are painted now. */
const faults = (page: Page) => page.evaluate(() => ['auth-language', 'auth-theme'].flatMap((id) => {
  const out: string[] = [];
  const list = document.getElementById(id) as HTMLSelectElement;
  const [look, box] = [getComputedStyle(list), list.getBoundingClientRect()];
  const text = list.selectedOptions[0]?.text.trim() ?? '';
  if (!text) return [`${id}: nothing chosen`];
  const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  // As wide as this word alone would make it, with nothing to hold it back.
  const alone = list.cloneNode(false) as HTMLSelectElement;
  alone.append(new Option(text)); alone.style.maxWidth = 'none'; alone.style.width = 'auto';
  list.after(alone);
  const wanted = alone.getBoundingClientRect().width;
  alone.remove();
  if (wanted > box.width + 0.5) out.push(`${id}: "${text}" wants ${wanted.toFixed(1)} and has ${box.width.toFixed(1)}`);
  if (parseFloat(look.fontSize) < 12 || box.height < 32) out.push(`${id}: ${look.fontSize} in ${box.height}`);
  if (box.left < 0 || box.right > innerWidth + 0.5) out.push(`${id}: outside of the window`);
  const light = (colour: string) => {
    pen.clearRect(0, 0, 1, 1); pen.fillStyle = colour; pen.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [a, b] = [light(look.color), light(look.backgroundColor)].sort((x, y) => y - x);
  if ((a! + 0.05) / (b! + 0.05) < 4.5) out.push(`${id}: ${look.color} on ${look.backgroundColor}`);
  return out;
}));
const chosen = (page: Page) => page.locator('.auth-pref select').evaluateAll((all) => all.map((n) => (n as HTMLSelectElement).selectedOptions[0]?.text ?? ''));

test('the choice is there while the app cannot load', async ({ page }) => {
  await page.route(/\/(dist\/)?js\/.*\.js/, (route) => route.abort());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#auth-language')).toBeVisible();
  expect(await chosen(page)).toEqual(['English', 'Same as system']);
  expect(await faults(page)).toEqual([]);
  await page.evaluate(() => { localStorage.setItem('bridge_locale', 'ru'); localStorage.setItem('bridge:theme:v1', 'midnight'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  expect(await chosen(page)).toEqual(['Русский', 'Midnight']);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'midnight');
  expect(await faults(page)).toEqual([]);
});

test('ten languages, every theme and size: the whole word, readable, and still chosen after a new start', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/');
  const [language, theme] = [page.locator('#auth-language'), page.locator('#auth-theme')];
  const names = new Map<string, string>();
  for (const locale of LOCALES) {
    await language.selectOption(locale);
    await expect(page.locator('html')).toHaveAttribute('lang', new RegExp(`^${locale}`));
    await expect(language).toHaveValue(locale);
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      for (const id of THEMES) {
        await theme.selectOption(id);
        await expect(theme).toHaveValue(id);
        expect.soft(await faults(page), `${locale} ${id} ${width}x${height}`).toEqual([]);
      }
      if (SHOTS) await page.locator('.auth-prefs').screenshot({ path: `${SHOTS}/${test.info().project.name}-${locale}-${width}.png` });
    }
    names.set(locale, (await chosen(page))[1]!);
  }
  expect(new Set(names.values()).size, 'the names of the themes are translated').toBeGreaterThan(5);
  await page.reload();
  await expect(language).toHaveValue('fr');
  await expect(theme).toHaveValue('midnight');
  await expect(language).toHaveAccessibleName('Langue');
});
