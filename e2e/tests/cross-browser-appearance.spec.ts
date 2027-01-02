// e2e/tests/cross-browser-appearance.spec.ts
//
// THE PAGE "APPEARANCE" OF THE SETTINGS, against the real server, in every engine: what is chosen there changes the window and
// is still chosen after a new start, the six themes stand in full rows, and nothing is cut or cannot be read in any size,
// theme or language.
import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import { createTestChannel, createTestServer, loginViaUI, registerFreshUser, reloadPage } from '../helpers/bridge';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
const AxeBuilder = require('@axe-core/playwright').default;

const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'] as const;
const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'] as const;
const SIZES = [[1366, 768], [1024, 768], [768, 1024], [568, 320], [390, 844], [320, 568]] as const;
const SHOTS = process.env.APPEARANCE_SHOTS;

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

async function enter(page: Page, request: Parameters<typeof registerFreshUser>[0], label: string): Promise<void> {
  const who = await registerFreshUser(request, label);
  const server = await createTestServer(request, who.token, 'Atelier') as { _id?: string; id?: string };
  await createTestChannel(request, who.token, (server._id ?? server.id)!, 'planning');
  const id = (JSON.parse(Buffer.from(who.token.split('.')[1]!, 'base64url').toString()) as { id: string }).id;
  await page.addInitScript((me) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${me}`, 'done');
    if (!localStorage.getItem('bridge_locale')) localStorage.setItem('bridge_locale', 'en');
  }, id);
  await loginViaUI(page, who.username, who.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await page.locator(`.server-icon[data-id="${server._id ?? server.id}"]`).first().click();
  await page.locator('#channel-list').getByRole('button', { name: 'planning' }).first().click();
  for (const text of ['Good morning', 'The plan for today is in the pages.', 'See you at ten.']) {
    await page.locator('#msg-input').fill(text);
    await page.locator('#msg-input').press('Enter');
    await expect(page.locator('#messages-area')).toContainText(text);
  }
}
async function open(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+,');
  await page.locator('#tab-appearance').click();
  await expect(page.locator('#appearance-heading')).toBeVisible();
}
const theme = (page: Page, id: typeof THEMES[number]) => page.locator('.theme-btn').nth(1 + THEMES.indexOf(id));
const layout = (page: Page, at: number) => page.locator('.layout-options .look-btn').nth(at);
const density = (page: Page, at: number) => page.locator('.density-options .look-btn').nth(at);
const pressed = (page: Page) => page.locator('.look-btn[aria-pressed="true"]');
const widths = (page: Page) => page.evaluate(() => {
  const wide = (what: string) => Math.round(document.querySelector(what)!.getBoundingClientRect().width);
  const chat = document.querySelector<HTMLElement>('#messages-area')!;
  const row = document.querySelector<HTMLElement>('#channel-list .ch-item')!;
  return { rail: wide('#server-list'), side: wide('.channel-sidebar'), chat: wide('.main-content'), lines: Math.round(chat.clientWidth - 2 * parseFloat(getComputedStyle(chat).paddingLeft)), row: Math.round(row.getBoundingClientRect().height) };
});
/** What is cut, sticks out or lies upon something else. */
const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const front = document.querySelector<HTMLElement>('#settings-modal-content')!;
  const content = front.querySelector<HTMLElement>('.settings-content')!;
  const name = (one: Element) => `${one.className} "${one.textContent?.trim().slice(0, 30)}"`;
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  for (const one of [front, content, front.querySelector('ul')!]) if (one.scrollWidth > one.clientWidth + 1) out.push(`scrolls sideways: ${one.className} ${one.scrollWidth} in ${one.clientWidth}`);
  for (const one of front.querySelectorAll<HTMLElement>('button, select, h2, legend, .look-label, .layout-desc, .field-hint')) {
    const r = one.getBoundingClientRect();
    if (!r.width || !r.height || one.closest('[aria-hidden="true"]')) continue;
    if (r.left < -1 || r.right > innerWidth + 1) out.push(`leaves the window: ${name(one)}`);
    if (one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== 'inline') out.push(`words cut: ${name(one)}`);
  }
  // The rows of the themes fill their columns evenly (every row before the last is full, and no row is wider or an orphan on 3+ columns).
  const rows = new Map<number, number>();
  for (const one of front.querySelectorAll('.theme-btn')) { const top = Math.round(one.getBoundingClientRect().top); rows.set(top, (rows.get(top) ?? 0) + 1); }
  const counts = [...rows.values()];
  const cols = counts[0] ?? 0;
  const uneven = counts.some((n, i) => (i < counts.length - 1 ? n !== cols : n > cols || (cols >= 3 && n < 2)));
  if (!cols || uneven) out.push(`themes in rows of ${counts.join(' and ')}`);
  // The close button lies upon nothing, wherever the page was scrolled to.
  const close = front.querySelector('.settings-close')!.getBoundingClientRect();
  for (const top of close.bottom <= content.getBoundingClientRect().top ? [] : [0, 60, 140, content.scrollHeight]) {
    content.scrollTop = top;
    for (const one of content.querySelectorAll<HTMLElement>('.look-btn, select')) {
      const r = one.getBoundingClientRect();
      if (r.right <= close.left || r.left >= close.right || r.bottom <= close.top || r.top >= close.bottom) continue;
      const at = document.elementFromPoint(Math.max(r.left, close.left) + 1, Math.max(r.top, close.top, content.getBoundingClientRect().top) + 1);
      if (at && one.contains(at)) out.push(`beside the close button at ${top}: ${name(one)}`);
    }
  }
  content.scrollTop = 0;
  return out;
});

test('a theme, an arrangement and a density change the window and are still chosen after a new start', async ({ page, request, browserName }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await enter(page, request, 'aplook');
  const classic = await widths(page);
  await open(page);
  // Before anybody chose, what is there is what is marked.
  await expect(layout(page, 0)).toHaveAttribute('aria-pressed', 'true');
  await expect(density(page, 0)).toHaveAttribute('aria-pressed', 'true');

  for (const id of THEMES) {
    await theme(page, id).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    await expect(theme(page, id)).toHaveAttribute('aria-pressed', 'true');
    // One choice in each group: theme, arrangement, density, text size, colours for colour blindness and easier reading.
    await expect(pressed(page)).toHaveCount(6);
    for (const group of ['.theme-options', '.layout-options', '.density-options', '.text-size-options', '.colour-vision-options', '.reading-options']) {
      await expect(page.locator(`${group} .look-btn[aria-pressed="true"]`)).toHaveCount(1);
    }
    await expect(theme(page, id).locator('.look-mark')).toBeVisible();
    // The small window wears the colours of its theme.
    const same = await page.evaluate((to) => {
      const small = document.querySelector(`.theme-btn .mini[data-theme="${to}"]:not(.look-half .mini) .side`)!;
      const own = document.body.appendChild(document.createElement('i'));
      own.style.color = 'var(--brand)';
      const colours = [[getComputedStyle(small).backgroundColor, getComputedStyle(document.querySelector('.channel-sidebar')!).backgroundColor], [getComputedStyle(small.firstElementChild!).backgroundColor, getComputedStyle(own).color]];
      own.remove();
      return colours;
    }, id);
    for (const [small, large] of same) expect(small, id).toBe(large);
  }

  await layout(page, 1).click();
  const focus = await widths(page);
  expect(focus.rail).toBeLessThan(classic.rail);
  expect(focus.side).toBeLessThan(classic.side);
  expect(focus.lines).toBeLessThanOrEqual(822);
  await layout(page, 2).click();
  const compact = await widths(page);
  expect(compact.side).toBeLessThan(focus.side);
  expect(compact.lines).toBeGreaterThan(classic.lines);
  // The name of the person is still wholly there.
  expect(await page.locator('#my-username').evaluate((one) => one.scrollWidth - one.clientWidth)).toBeLessThanOrEqual(0);
  // Nothing is hidden with it: servers and channels are still there.
  await density(page, 1).click();
  expect((await widths(page)).row).toBeLessThan(compact.row);
  if (SHOTS) for (const [at, name] of [[0, 'classic'], [1, 'focus'], [2, 'compact']] as const) {
    await layout(page, at).click();
    await page.locator('.settings-close').click();
    await page.screenshot({ path: path.join(SHOTS, `${browserName}-shell-${name}.png`) });
    await open(page);
  }
  await page.locator('.settings-close').click();
  await expect(page.locator('.server-icon[data-id]').first()).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#channel-list').getByRole('button', { name: 'planning' }).first()).toBeInViewport({ ratio: 1 });

  await reloadPage(page);
  // Before the app has loaded, so that nothing jumps.
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'midnight');
  await expect(html).toHaveAttribute('data-layout', 'compact');
  await expect(html).toHaveAttribute('data-ui-density', 'compact');
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await page.locator('.server-icon[data-id]').first().click();
  await expect(page.locator('#channel-list .ch-item').first()).toBeVisible();
  expect((await widths(page)).side).toBe(compact.side);
  await open(page);
  for (const one of [theme(page, 'midnight'), layout(page, 2), density(page, 1)]) await expect(one).toHaveAttribute('aria-pressed', 'true');
  await layout(page, 0).click(); await density(page, 0).click();
  expect((await widths(page)).side).toBe(classic.side);

  // With the keyboard: the cards follow each other, and Enter and the space bar choose.
  await page.getByTestId('theme-system').focus();
  // Safari goes to buttons with the option key.
  const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  await page.keyboard.press(next);
  await expect(theme(page, 'dark')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.keyboard.press(next);
  await page.keyboard.press('Space');
  await expect(html).toHaveAttribute('data-theme', 'light');
  // Another page begins at its top.
  await page.setViewportSize({ width: 900, height: 600 });
  await page.locator('.settings-content').evaluate((one) => { one.scrollTop = 400; });
  await page.locator('#tab-privacy').click();
  expect(await page.locator('.settings-content').evaluate((one) => one.scrollTop)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-modal-content')).toHaveCount(0);
});

test('chosen, under the mouse and with the keyboard are three different looks', async ({ page, request, browserName }) => {
  test.setTimeout(240_000);
  await enter(page, request, 'apstates');
  await open(page);
  const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  /** What one sees of a card; the colours as numbers, whatever way the engine writes them. */
  const look = (card: ReturnType<typeof layout>) => card.evaluate(async (one) => {
    // A colour on its way from one to another is nobody's colour.
    await new Promise((go) => requestAnimationFrame(() => requestAnimationFrame(go)));
    await Promise.all(one.getAnimations().map((a) => a.finished.catch(() => undefined)));
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const dots = (colour: string, on = 'rgb(0,0,0)') => { canvas.fillStyle = on; canvas.fillRect(0, 0, 1, 1); canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const light = (colour: string) => { const [r, g, b] = dots(colour).map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }) as [number, number, number]; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const s = getComputedStyle(one);
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--brand-ink)';
    const accent = getComputedStyle(probe).color; probe.remove();
    const ground = getComputedStyle(document.querySelector('#settings-modal-content')!).backgroundColor;
    const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const far = (a: string, b: string) => Math.max(...dots(a, ground).map((c, at) => Math.abs(c - dots(b, ground)[at]!)));
    const ring = s.outlineStyle === 'none' ? 0 : parseFloat(s.outlineWidth);
    return {
      accentBorder: far(s.borderTopColor, accent) < 8, border: s.borderTopColor, shadow: s.boxShadow !== 'none', ground: s.backgroundColor,
      mark: getComputedStyle(one.querySelector('.look-mark')!).visibility === 'visible',
      ring, ringSeen: ring ? ratio(s.outlineColor, ground) : 0, ringLikeAccent: ring > 0 && far(s.outlineColor, accent) < 60,
    };
  });
  const away = () => page.mouse.move(2, 2);
  const wrong: string[] = [];
  for (const id of THEMES) {
    await page.setViewportSize({ width: 1366, height: 768 });
    await theme(page, id).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    for (const [width, height] of [[1366, 768], [768, 1024], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      for (const [group, cards] of [['theme', '.theme-options'], ['layout', '.layout-options'], ['density', '.density-options']] as const) {
        const at = `${id} ${width} ${group}`;
        const chosen = page.locator(`${cards} .look-btn.selected`);
        const other = page.locator(`${cards} .look-btn:not(.selected)`).first();
        const say = (ok: boolean, what: string) => { if (!ok) wrong.push(`${at}: ${what}`); };
        await page.locator('#tab-appearance').focus(); await away();
        const [selected, rest] = [await look(chosen), await look(other)];
        say(selected.accentBorder && selected.shadow && selected.mark && !selected.ring, `chosen ${JSON.stringify(selected)}`);
        say(!rest.accentBorder && !rest.shadow && !rest.mark && !rest.ring, `at rest ${JSON.stringify(rest)}`);
        await other.hover();
        const hovered = await look(other);
        say(hovered.ground !== rest.ground, 'the mouse changes nothing');
        say(hovered.border === rest.border && !hovered.shadow && !hovered.mark && !hovered.ring, `under the mouse ${JSON.stringify(hovered)}`);
        await chosen.hover();
        const both = await look(chosen);
        say(both.accentBorder && both.shadow && both.mark, `chosen and under the mouse ${JSON.stringify(both)}`);
        await away();
        // Two cards with the keyboard: the one that is chosen, and the one after or before it.
        for (const card of [chosen, other]) {
          await card.focus(); await page.keyboard.press(next); await page.keyboard.press(`Shift+${next}`);
          await expect(card).toBeFocused();
          const focused = await look(card);
          say(focused.ring >= 2 && focused.ringSeen >= 3 && !focused.ringLikeAccent, `with the keyboard ${JSON.stringify(focused)}`);
          say(focused.mark === (card === chosen) && focused.accentBorder === (card === chosen), 'the keyboard changes what is chosen');
          // The ring is wholly on the screen.
          const cut = await card.evaluate((one) => { const r = one.getBoundingClientRect(); const c = one.closest('.settings-content')!.getBoundingClientRect(); return r.left - 5 < c.left || r.right + 5 > c.right || r.bottom + 5 > c.bottom || r.top - 5 < c.top; });
          say(!cut, 'the ring of the keyboard is cut');
        }
      }
    }
    if (SHOTS) {
      await page.setViewportSize({ width: 1366, height: 768 });
      await layout(page, 1).focus(); await page.keyboard.press(next);
      await layout(page, 1).hover();
      await page.screenshot({ path: path.join(SHOTS, `${browserName}-states-${id}.png`) });
    }
  }
  expect(wrong).toEqual([]);
});

test('it lies well and reads well in every size, theme and language', async ({ page, request, browserName }) => {
  test.setTimeout(300_000);
  await enter(page, request, 'aplies');
  await open(page);
  const found: string[] = [];
  const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${browserName}-${name}.png`) }); };
  // On a usual laptop the theme, the arrangement and the density, which change the window at once, are seen at once;
  // text size and colours for colour blindness, added since, follow below them in the page, never in the window.
  await page.setViewportSize({ width: 1366, height: 768 });
  expect(await page.locator('.settings-content').evaluate((one) => {
    one.scrollTop = 0;
    return one.querySelector('.density-group')!.getBoundingClientRect().bottom - one.getBoundingClientRect().bottom;
  })).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
  for (const id of THEMES) {
    await page.setViewportSize({ width: 1366, height: 768 });
    await theme(page, id).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    for (const state of ['rest', 'hover', 'focus']) {
      if (state === 'hover') await layout(page, 1).hover();
      if (state === 'focus') { await theme(page, id).focus(); await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab'); }
      const { violations } = await new AxeBuilder({ page }).include('#settings-modal-content').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      found.push(...violations.map((v: { id: string; nodes: Array<{ target: unknown }> }) => `${id} ${state}: ${v.id} ${JSON.stringify(v.nodes.map((n) => n.target))}`));
    }
    // What says "chosen" and "here is the keyboard" stands out from the ground: 3:1 (WCAG 1.4.11).
    const poor = await page.evaluate(() => {
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const light = (colour: string) => {
        canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const ground = getComputedStyle(document.querySelector('#settings-modal-content')!).backgroundColor;
      const chosen = getComputedStyle(document.querySelector('.look-btn.selected')!).borderTopColor;
      const keyboard = getComputedStyle(document.activeElement!).outlineColor;
      return [['chosen', ratio(chosen, ground)], ['keyboard', ratio(keyboard, ground)]].filter(([, r]) => (r as number) < 3).map(([w, r]) => `${w} ${(r as number).toFixed(2)}`);
    });
    found.push(...poor.map((p) => `${id}: ${p}`));
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      found.push(...(await faults(page)).map((f) => `${id} ${width}: ${f}`));
      await shot(`${id}-${width}`);
    }
  }
  for (const language of LOCALES) {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.locator('#locale-select').selectOption(language);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page.locator('#settings-modal-content')).not.toContainText(/Discord/);
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      found.push(...(await faults(page)).map((f) => `${language} ${width}: ${f}`));
      if (width === 1366 || width === 320) await shot(`${language}-${width}`);
    }
  }
  expect(found).toEqual([]);
});
