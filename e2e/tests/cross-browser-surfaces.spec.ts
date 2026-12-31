// e2e/tests/cross-browser-surfaces.spec.ts
//
// EVERY PANEL AND WINDOW OF THE APP, by the same rules: it does not leave the screen, no words are cut without a sign, every control can be
// brought into view and is large enough to be hit, words can be read in every theme (axe, WCAG 2.2 AA), and nothing is said in another language than the
// chosen one. SURFACES_REPORT=<file> writes down what was found; SURFACES_SHOTS=<folder> keeps pictures; SURFACES=<a,b> takes only some.

import fs from 'fs';
import path from 'path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { settleFirefoxCoopSwap } from '../helpers/apiTest';
import { AxeBuilder } from '@axe-core/playwright';
import { registerFreshUser, loginViaUI, createTestServer, createTestChannel, sendApiMessage, reloadPage } from '../helpers/bridge';
import { stallEvidence } from '../helpers/stall-evidence';
import { clockState, frameEvidence, framesAfter } from '../helpers/frame-evidence';

const SHOTS = process.env.SURFACES_SHOTS;
const ONLY = process.env.SURFACES?.split(',');
const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'] as const;
const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'] as const;
const SIZES = [[320, 568], [568, 320], [768, 1024], [1366, 768], [3840, 2160], [7680, 4320]] as const;
const ALL = ['openSettingsModal', 'openServerSettings', 'openServerMenu', 'showDmPanel', 'showGroupDmPanel', 'showFriendsPanel', 'showInbox', 'showSaved', 'openPinnedMessages',
  'openGlobalSearch', 'openChannelSearch', 'openSearchFromShell', 'openCommandPalette', 'openCreateChannel', 'openCurrentChannelPermissions', 'openDiscoverPanel', 'openInvitePanel', 'openNotificationPrefs',
  'openServerStart', 'openSoundboard', 'openStickerPanel', 'openVoiceCheck', 'openPolls', 'openChannelPages', 'openServerEvents', 'openEmojiPicker', 'openBotMarketplace', 'showRemoteDmPanel'];
const SURFACES = ONLY ?? ALL;

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block' } as Parameters<typeof test.use>[0]);
// Firefox can lose the main world of a new page on its first load of Bridge (see the helper).
test.beforeEach(async ({ page }) => { await settleFirefoxCoopSwap(page); });

type Words = Record<string, string>;
const words = (locale: string): Words => {
  const source = fs.readFileSync(path.join(__dirname, `../../client/js/core/i18n/${locale}.ts`), 'utf8');
  return Object.fromEntries([...source.matchAll(/^\s*"([\w.]+)":\s*("(?:[^"\\]|\\.)*"),?\s*$/gm)].map((m) => [m[1]!, JSON.parse(m[2]!) as string]));
};
const WORDS = Object.fromEntries(LOCALES.map((l) => [l, words(l)])) as Record<string, Words>;

async function sign(page: Page, who: { id: string; username: string; password: string }, locale: string, theme: string): Promise<void> {
  await page.addInitScript(([id, language, look]) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
    localStorage.setItem(`bridge_onboarding_v3:${id}`, 'done');
    localStorage.setItem('bridge_locale', language!);
    localStorage.setItem('bridge_theme', look!);
  }, [who.id, locale, theme]);
  await loginViaUI(page, who.username, who.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}
async function start(page: Page, action: string): Promise<boolean> {
  const before = await page.evaluate(() => { const all = [...document.querySelectorAll('body *')].filter((one) => one.getBoundingClientRect().height > 0); Object.assign(window, { seen: new Set(all), asked: performance.now() }); return all.length; });
  await page.evaluate((what) => { const there = document.querySelector<HTMLElement>(`[data-bridge-action="${what}"]`); if (there) { there.click(); return; } const button = document.createElement('button'); button.dataset.bridgeAction = what; button.style.display = 'none'; document.body.append(button); button.click(); button.remove(); }, action);
  // What opened: the topmost new part that is not inside of another new one.
  await page.waitForFunction(() => {
    const seen = (window as unknown as { seen: Set<Element> }).seen;
    const fresh = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"], [role="region"], [role="complementary"], aside, section, body > div, #app div')].filter((one) => !seen.has(one) && one.getBoundingClientRect().height > 40 && one.getBoundingClientRect().width > 100);
    const top = fresh.filter((one) => !fresh.some((other) => other !== one && other.contains(one)));
    const size = (one: Element) => one.getBoundingClientRect().height * one.getBoundingClientRect().width;
    // A window or a menu says what it is; the chat behind it may only have become ready meanwhile.
    const named = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [role="menu"]')].filter((one) => !seen.has(one) && one.getBoundingClientRect().height > 40);
    // The first opening loads its code: a while is given to a window before anything else counts.
    if (!named.length && performance.now() - (window as unknown as { asked: number }).asked < 1500) return false;
    const best = (named.length ? named : top).sort((a, b) => size(b) - size(a))[0];
    document.querySelectorAll('[data-surface]').forEach((one) => one.removeAttribute('data-surface'));
    best?.setAttribute('data-surface', '');
    return !!best;
  }, undefined, { timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  return before > 0 && await page.locator('[data-surface]').count() > 0;
}

/** What is wrong with how it lies. */
const faults = (page: Page, safe = [0, 0, 0, 0]) => page.evaluate((unsafe) => {
  const [above, right, below, left] = unsafe as [number, number, number, number];
  const out = new Set<string>();
  const front = document.querySelector<HTMLElement>('[data-surface]');
  if (!front) return ['gone'];
  const name = (one: Element) => `${one.tagName.toLowerCase()}.${(one.getAttribute('class') ?? one.id).replace(/\b_\w{4}\b/g, '').trim().slice(0, 40)} "${(one.textContent || one.getAttribute('aria-label') || '').trim().slice(0, 24)}"`;
  if (document.documentElement.scrollWidth > innerWidth + 1) out.add('the window scrolls sideways');
  // In a closed <details> only the summary is shown; Chromium still gives the rest a place, beyond what can be scrolled to.
  const folded = (one: Element) => { const shut = one.closest('details:not([open])'); return !!shut && !one.closest('summary')?.parentElement?.isSameNode(shut); };
  const visible = (one: Element) => { const s = getComputedStyle(one); const r = one.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 1 && r.height > 1 && !one.closest('.sr-only, .visually-hidden, [aria-hidden="true"]') && !folded(one); };
  const moves = (one: Element, way: 'X' | 'Y'): boolean => { for (let up: Element | null = one.parentElement; up; up = up.parentElement) { const s = getComputedStyle(up); if (/auto|scroll/.test(way === 'X' ? s.overflowX : s.overflowY) && (way === 'X' ? up.scrollWidth > up.clientWidth + 1 : up.scrollHeight > up.clientHeight + 1)) return true; } return false; };
  for (const one of front.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="tab"], [role="switch"], [role="menuitem"]')) {
    if (!visible(one)) continue;
    const r = one.getBoundingClientRect();
    if ((r.left < left - 1 || r.right > innerWidth - right + 1) && !moves(one, 'X')) out.add(`leaves sideways: ${name(one)}`);
    if ((r.top < above - 1 || r.bottom > innerHeight - below + 1) && !moves(one, 'Y')) out.add(`cannot be reached: ${name(one)}`);
    if (one instanceof HTMLSelectElement && !one.multiple && one.size < 2 && getComputedStyle(one).backgroundImage === 'none') out.add(`no arrow: ${name(one)}`);
    const field = one.closest('label')?.getBoundingClientRect() ?? r;
    if (Math.max(r.width, field.width) < 24 || Math.max(r.height, field.height) < 24) if (getComputedStyle(one).display !== 'inline') out.add(`too small ${Math.round(r.width)}x${Math.round(r.height)}: ${name(one)}`);
  }
  for (const one of front.querySelectorAll<HTMLElement>('*')) {
    if (!visible(one) || ![...one.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) || /^(INPUT|TEXTAREA|SELECT|OPTION|SCRIPT|STYLE)$/.test(one.tagName)) continue;
    const s = getComputedStyle(one);
    const clips = /hidden|clip/.test(s.overflowX);
    if (clips && one.scrollWidth > one.clientWidth + 1 && s.textOverflow !== 'ellipsis' && s.webkitLineClamp === 'none') out.add(`words cut: ${name(one)}`);
    if (/hidden|clip/.test(s.overflowY) && one.scrollHeight > one.clientHeight + 3 && s.webkitLineClamp === 'none') out.add(`words cut below: ${name(one)}`);
    const box = one.parentElement!.getBoundingClientRect();
    if (!clips && one.scrollWidth > one.clientWidth + 2 && one.getBoundingClientRect().left + one.scrollWidth > box.right + 2 && s.display !== 'inline' && !moves(one, 'X')) out.add(`words stick out: ${name(one)}`);
  }
  return [...out];
}, safe);
/** Everything that is said on it. */
const said = (page: Page) => page.evaluate(() => {
  const front = document.querySelector('[data-surface]');
  if (!front) return [];
  const out = new Set<string>();
  const walk = document.createTreeWalker(front, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) if (!(node.parentElement?.closest('script, style, [data-user-content]'))) out.add(node.textContent!.replace(/\s+/g, ' ').trim());
  for (const one of front.querySelectorAll('[aria-label], [title], [placeholder], [data-tip], [alt]')) for (const what of ['aria-label', 'title', 'placeholder', 'data-tip', 'alt']) out.add((one.getAttribute(what) ?? '').replace(/\s+/g, ' ').trim());
  return [...out].filter((text) => /\p{L}{2}/u.test(text));
});
/** Said in a language that was not asked for: a sentence of another language's words that this one says differently. */
function foreign(texts: string[], locale: string): string[] {
  const mine = new Set(Object.values(WORDS[locale]!));
  const other = new Map<string, string>();
  for (const [key, text] of Object.entries(WORDS.en!)) if (WORDS[locale]![key] !== text) other.set(text, `en:${key}`);
  for (const [key, text] of Object.entries(WORDS.tr!)) if (WORDS[locale]![key] !== text) other.set(text, `tr:${key}`);
  return texts.filter((text) => !mine.has(text) && (other.has(text) || (locale !== 'tr' && /[ğışİĞŞ]/.test(text)))).map((text) => `${text} (${other.get(text) ?? 'Turkish letters'})`);
}

/** Without a place to break it: what is as long as people may make it must not push anything away. */
const LONG = 'Aservernamewithoutanyspacesthatgoesonandonandon';
const found: Record<string, string[]> = {};
const note = (where: string, what: string[]) => { if (what.length) found[where] = what; };
/** Somebody of their own for each language: every reload takes a CSRF token, and an account has 20 of them in five minutes. */
async function somebody(request: APIRequestContext, locale: string): Promise<{ id: string; username: string; password: string }> {
  const user = await registerFreshUser(request, `sf${locale}${process.env.SURFACES_TAG ?? ''}`);
  const server = await createTestServer(request, user.token, LONG) as { _id?: string; id?: string };
  const channel = await createTestChannel(request, user.token, (server._id ?? server.id)!, 'a-channel-with-a-name-that-does-not-end-soon-enough', 'text') as { _id?: string; id?: string };
  await sendApiMessage(request, user.token, (channel._id ?? channel.id)!, 'hello');
  return { ...user, id: (JSON.parse(Buffer.from(user.token.split('.')[1]!, 'base64url').toString()) as { id: string }).id };
}
test.afterAll(() => { if (process.env.SURFACES_REPORT) fs.writeFileSync(process.env.SURFACES_REPORT, JSON.stringify(found, null, 1)); });

/** Goes through one panel and, where it has some, through its tabs. */
async function each(page: Page, action: string, run: (where: string) => Promise<void>): Promise<void> {
  expect(await start(page, action), `${action} opens`).toBe(true);
  const settings = action === 'openSettingsModal' || action === 'openServerSettings';
  const tabs = page.locator(action === 'openServerSettings' ? '[data-surface] [data-tab]' : '[data-surface] [role="tab"]');
  if (settings) await tabs.first().waitFor();
  const count = settings ? await tabs.count() : 0;
  if (!count) { await run(action); return; }
  for (let at = 0; at < count; at += 1) {
    const tab = tabs.nth(at);
    const id = await tab.getAttribute('data-tab') ?? await tab.getAttribute('id') ?? String(at);
    // Evidence only on a failed wait (WebKit, Quality Gate 52918745410); the same error is thrown.
    try { await tab.click(); } catch (error) { await stallEvidence(`${action}:${id}`, page, tab); throw error; }
    await page.waitForTimeout(450);
    await run(`${action}:${id}`);
  }
}

LOCALES.forEach((locale, at) => test(`surfaces in ${locale}`, async ({ page, request }) => {
  test.setTimeout(900_000);
  const theme = THEMES[at % THEMES.length]!;
  await page.setViewportSize({ width: 1366, height: 768 });
  await sign(page, await somebody(request, locale), locale, theme);
  const mine: string[] = [];
  const add = (where: string, what: string[]) => { note(`${locale} ${theme} ${where}`, what); mine.push(...what.map((one) => `${where}: ${one}`)); };
  for (const action of SURFACES) {
    await each(page, action, async (where) => {
      add(`${where} words`, foreign(await said(page), locale));
      // A colour that is still on its way from one to another is nobody's colour.
      await page.waitForFunction(() => document.getAnimations().every((one) => one.playState !== 'running' || one.effect?.getTiming().iterations === Infinity), undefined, { timeout: 3000 }).catch(() => undefined);
      const axe = await new AxeBuilder({ page }).include('[data-surface]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze() as { violations: Array<{ id: string; nodes: Array<{ html: string; any: Array<{ message: string }> }> }> };
      add(`${where} axe`, axe.violations.flatMap((v) => v.nodes.slice(0, 4).map((n) => `${v.id}: ${n.html.slice(0, 120)} ${/contrast/.test(v.id) ? (n.any[0]?.message ?? '').slice(0, 130) : ''}`)));
      const drawn: Array<[string, number | string]> = [['before', await framesAfter(page)]];
      const clockBefore = await clockState(page);
      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        drawn.push([`${width}`, await framesAfter(page)]);
        await page.waitForTimeout(120);
        let wrong = await faults(page);
        // The height of the visible part is told to the page a moment after the window changed.
        if (wrong.length) { await page.waitForTimeout(500); wrong = await faults(page); }
        add(`${where} ${width}x${height}`, wrong);
        if (SHOTS && at < 2 && width < 7680) await page.screenshot({ path: path.join(SHOTS, `${locale}-${where.replace(/\W+/g, '_')}-${width}.png`) });
      }
      await page.setViewportSize({ width: 1366, height: 768 });
      drawn.push(['back', await framesAfter(page)]);
      frameEvidence(where, drawn, { before: clockBefore, after: await clockState(page) });
    });
    await reloadPage(page);
    await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
    await page.waitForTimeout(600);
  }
  if (!process.env.SURFACES_REPORT) expect(mine).toEqual([]);
}));

/** A browser that is zoomed shows a smaller window with more dots for each point; 400 % of 1280x1024 is the 320x256 of WCAG 1.4.10. */
const ZOOMED = [[1093, 614, 1.25], [911, 512, 1.5], [683, 384, 2], [320, 256, 4], [390, 844, 3]] as const;
/** What a phone keeps for its camera, its corners and its home indicator: above, right, below, left. */
const PHONES = [[390, 844, [47, 0, 34, 0]], [844, 390, [0, 47, 21, 47]]] as const;

for (const locale of ['de', 'tr'] as const) test(`zoom, dense screens and the safe area of a phone in ${locale}`, async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium lets a test say how dense a screen is and what a phone keeps for itself');
  test.setTimeout(900_000);
  await page.setViewportSize({ width: 1366, height: 768 });
  await sign(page, await somebody(request, `${locale}z`), locale, 'dark');
  const device = await page.context().newCDPSession(page);
  const look = async (width: number, height: number, deviceScaleFactor: number, [top, right, bottom, left]: readonly number[] = [0, 0, 0, 0]) => {
    // The insets first: a phone that is turned says its new size when they are known.
    await device.send('Emulation.setSafeAreaInsetsOverride' as never, { insets: { top, right, bottom, left, topMax: top, rightMax: right, bottomMax: bottom, leftMax: left } } as never);
    await device.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    await page.waitForTimeout(150);
  };
  const mine: string[] = [];
  for (const action of SURFACES) {
    await look(1366, 768, 1);
    await each(page, action, async (where) => {
      const measure = async (name: string, safe?: readonly number[]) => {
        let wrong = await faults(page, safe as number[] | undefined);
        if (wrong.length) { await page.waitForTimeout(500); wrong = await faults(page, safe as number[] | undefined); }
        note(`${locale} ${where} ${name}`, wrong);
        mine.push(...wrong.map((one) => `${where} ${name}: ${one}`));
      };
      for (const [width, height, dots] of ZOOMED) { await look(width, height, dots); await measure(`${width}x${height}@${dots}`); }
      for (const [width, height, safe] of PHONES) { await look(width, height, 3, safe); await measure(`${width}x${height} phone`, safe); }
      await look(1366, 768, 1);
    });
    await reloadPage(page);
    await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
    await page.waitForTimeout(600);
  }
  if (!process.env.SURFACES_REPORT) expect(mine).toEqual([]);
});
