// Notes, wiki and tasks of a channel with two people at once: one sees what the other does, two changes of the same page do not
// lose anything, and who does not see the channel gets nothing.
import { test, expect, settleFirefoxCoopSwap } from '../helpers/apiTest';
import type { Page } from '@playwright/test';
import { apiRequest, createTestChannel, createTestServer, joinServer, loginViaUI, registerFreshUser, reloadPage } from '../helpers/bridge';
import de from '../../client/js/core/i18n/de';
import en from '../../client/js/core/i18n/en';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const T = en as Record<string, string>;
const D = de as Record<string, string>;
test.use({ storageState: { cookies: [], origins: [] }, locale: 'en-US' });

async function enter(page: Page, who: { username: string; password: string }, serverId: string, channel: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('bridge_locale', 'en'));
  await loginViaUI(page, who.username, who.password);
  await page.locator(`.server-icon[data-id="${serverId}"]`).first().click({ timeout: 25_000 });
  await page.locator('#channel-list').getByRole('button', { name: channel }).first().click();
  await expect(page.locator('#ch-h-name')).toContainText(channel);
}
async function openPages(page: Page) {
  const button = page.locator('#btn-pages');
  if (await button.isVisible()) await button.click();
  else { await page.locator('#btn-header-more').click(); await page.getByRole('menuitem', { name: T.pg_show }).click(); }
  const dialog = page.getByRole('dialog', { name: new RegExp(T.pg_title!) });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('two people write the pages and tasks of a channel', async ({ request, browser }) => {
  test.setTimeout(120_000);
  const anna = await registerFreshUser(request, 'pganna');
  const ben = await registerFreshUser(request, 'pgben');
  const outside = await registerFreshUser(request, 'pgout');
  const server = await createTestServer(request, anna.token, `Pages ${Date.now()}`);
  const serverId = String(server._id || server.id);
  const channel = await createTestChannel(request, anna.token, serverId, 'planning');
  const at = `${BASE}/api/channels/${String(channel._id || channel.id)}`;
  expect(await joinServer(request, anna.token, ben.token, serverId)).toBe(true);

  const [one, two] = [await browser.newContext(), await browser.newContext()];
  try {
    const [a, b] = [await one.newPage(), await two.newPage()];
    for (const p of [a, b]) await settleFirefoxCoopSwap(p);
    await enter(a, anna, serverId, 'planning');
    await enter(b, ben, serverId, 'planning');
    const [da, db] = [await openPages(a), await openPages(b)];

    await da.getByRole('button', { name: T.pg_new }).click();
    await da.getByLabel(T.forum_title!).fill('House rules');
    await da.getByLabel(T.pg_text!, { exact: true }).fill('# First\nBe kind. See [[Shopping]]. <img src=x onerror=alert(1)>');
    await da.getByRole('button', { name: T.save, exact: true }).click();
    await expect(da.getByRole('heading', { name: 'First' })).toBeVisible();
    await expect(da.getByText('<img src=x onerror=alert(1)>')).toBeVisible();

    // Ben sees it without asking, and both change the same page at once: they type together (D10-11-11).
    await db.getByRole('button', { name: /^House rules/ }).click();
    await db.getByRole('button', { name: T.pg_edit, exact: true }).click();
    await da.getByRole('button', { name: T.pg_edit, exact: true }).click();
    for (const d of [da, db]) await expect(d.getByTestId('page-live')).toContainText(T.pg_live_saved!);
    await da.getByLabel(T.pg_text!, { exact: true }).fill('from Anna');
    await da.getByRole('button', { name: T.pg_live_done, exact: true }).click();
    await expect(da.getByText('from Anna')).toBeVisible();
    // What Anna wrote is in Ben's text while he is still writing: nothing of hers is lost to his.
    await expect(db.getByLabel(T.pg_text!, { exact: true })).toHaveValue('from Anna');
    await db.getByLabel(T.pg_text!, { exact: true }).fill('from Ben');
    await db.getByRole('button', { name: T.pg_live_done, exact: true }).click();
    await expect(db.getByText('from Ben')).toBeVisible();
    await expect(da.getByText('from Ben')).toBeVisible();
    // What was there first and what Anna wrote are earlier versions now.
    await da.getByRole('button', { name: T.pg_versions }).click();
    await expect(da.getByRole('button', { name: T.pg_bring_back })).toHaveCount(2);

    for (const d of [da, db]) await d.getByRole('button', { name: T.pg_tasks, exact: true }).click();
    await da.getByPlaceholder(T.pg_task!).fill('buy bread');
    await da.getByRole('button', { name: T.markup_ekle_eeeb1da, exact: true }).click();
    const box = db.getByRole('checkbox', { name: 'buy bread' });
    await expect(box).toBeVisible();
    await box.check();
    await expect(da.getByRole('checkbox', { name: 'buy bread' })).toBeChecked();
    await a.screenshot({ path: test.info().outputPath('tasks.png') });

    for (const path of ['pages', 'tasks']) expect((await apiRequest(request, 'GET', `${at}/${path}`, undefined, outside.token)).status()).toBe(403);
    expect((await apiRequest(request, 'POST', `${at}/pages`, { title: 'x', body: '' }, outside.token)).status()).toBe(403);
  } finally { await one.close(); await two.close(); }
});

test('what is written outlives a reload and a lost connection, and nothing stays of a channel that is closed', async ({ request, browser }) => {
  test.setTimeout(150_000);
  const anna = await registerFreshUser(request, 'pgkeep');
  const ben = await registerFreshUser(request, 'pgaway');
  const server = await createTestServer(request, anna.token, `Kept ${Date.now()}`);
  const serverId = String(server._id || server.id);
  const channel = await createTestChannel(request, anna.token, serverId, 'planning');
  const channelId = String(channel._id || channel.id);
  const at = `${BASE}/api/channels/${channelId}`;
  expect(await joinServer(request, anna.token, ben.token, serverId)).toBe(true);
  const made = await (await apiRequest(request, 'POST', `${at}/pages`, { title: 'Trip', body: 'first' }, anna.token)).json() as { id: string };

  // Playwright's `setOffline` does not reach a service worker in every browser.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await settleFirefoxCoopSwap(page);
    await enter(page, ben, serverId, 'planning');
    let dialog = await openPages(page);
    const text = () => dialog.getByLabel(T.pg_text!, { exact: true });
    await dialog.getByRole('button', { name: /^Trip/ }).click();
    await dialog.getByRole('button', { name: T.pg_edit, exact: true }).click();
    await text().fill('half a thought');
    // Typed together, the words go to the page at once; in the plain storage of the browser they are nowhere.
    await expect.poll(async () => (await apiRequest(request, 'GET', `${at}/pages/${made.id}`, undefined, anna.token)).text(), { timeout: 15_000 }).toContain('half a thought');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('half a thought');

    await reloadPage(page);
    await page.locator(`.server-icon[data-id="${serverId}"]`).first().click({ timeout: 25_000 });
    await page.locator('#channel-list').getByRole('button', { name: 'planning' }).first().click();
    dialog = await openPages(page);
    await expect(text()).toHaveValue('half a thought');

    // No way to the server: the words wait, and go by themselves once there is one.
    await context.setOffline(true);
    await text().fill('written on a train');
    await dialog.getByRole('button', { name: T.pg_live_done, exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText(T.ui_offline_waiting!, { timeout: 30_000 });
    await expect(text()).toHaveValue('written on a train');
    await context.setOffline(false);
    await expect(dialog.getByRole('alert')).toHaveCount(0, { timeout: 60_000 });
    await expect(text()).toHaveCount(0);
    await expect(dialog.getByText('written on a train')).toBeVisible();
    await expect.poll(async () => (await (await apiRequest(request, 'GET', `${at}/pages/${made.id}`, undefined, anna.token)).json() as { body: string }).body).toBe('written on a train');

    // The channel is closed to Ben while the page is open.
    const closed = await apiRequest(request, 'PUT', `${BASE}/api/servers/${serverId}/channels/${channelId}/permissions/__everyone__`, { allow: 0, deny: 1 }, anna.token);
    expect(closed.ok()).toBe(true);
    await expect(page.getByText('written on a train')).toHaveCount(0, { timeout: 20_000 });
    for (const path of ['pages', `pages/${made.id}`, 'tasks']) expect((await apiRequest(request, 'GET', `${at}/${path}`, undefined, ben.token)).status()).toBe(403);
  } finally { await context.close(); }
});

/** Nothing of the panel lies beside it or beside the window. */
const sideways = (page: Page) => page.evaluate(() => {
  const body = document.querySelector<HTMLElement>('.pg-body')!;
  const out = [...document.querySelectorAll<HTMLElement>('.pg-panel button, .pg-panel input, .pg-panel select, .pg-panel textarea, .pg-panel h2, .pg-panel h3')]
    .filter((one) => { const r = one.getBoundingClientRect(); return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1); }).map((one) => one.outerHTML.slice(0, 90));
  if (body.scrollWidth > body.clientWidth + 1) out.push(`the panel scrolls sideways: ${body.scrollWidth} in ${body.clientWidth}`);
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
  return out;
});
/** Opened the way every button of Bridge opens something. */
const act = (page: Page, action: string) => page.evaluate((what) => {
  const button = document.createElement('button');
  button.dataset.bridgeAction = what; button.style.display = 'none';
  document.body.append(button); button.click(); button.remove();
}, action);

/** The way a person gets there while the panel is open. */
async function toSettings(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page.locator('#tab-appearance')).toBeVisible();
}

test('as much as fits in a page or a task, in every window, and what is written stays while the look and the language change', async ({ page, request }) => {
  test.setTimeout(240_000);
  const anna = await registerFreshUser(request, 'pglong');
  const server = await createTestServer(request, anna.token, `Long ${Date.now()}`);
  const serverId = String(server._id || server.id);
  const channel = await createTestChannel(request, anna.token, serverId, 'planning');
  const at = `${BASE}/api/channels/${String(channel._id || channel.id)}`;
  const title = 'W'.repeat(120);
  const body = `${'x'.repeat(480)}\n${'A line of a long page.\n'.repeat(3000)}`.slice(0, 49_990);
  expect((await apiRequest(request, 'POST', `${at}/pages`, { title, body }, anna.token)).ok()).toBe(true);
  for (let n = 0; n < 12; n += 1) expect((await apiRequest(request, 'POST', `${at}/tasks`, { title: `${n} ${'W'.repeat(296)}` }, anna.token)).ok()).toBe(true);

  await enter(page, anna, serverId, 'planning');
  let dialog = await openPages(page);
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const text = () => dialog.locator('.pg-body form textarea');
  const sizes = [[320, 568], [568, 320], [768, 1024], [1366, 768]] as const;
  await dialog.locator('.pg-open').click();
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    for (const name of [T.pg_edit!, T.msg_action_delete!]) await expect(button(name), `${name} ${width}`).toBeInViewport({ ratio: 1 });
    expect(await sideways(page), `reading ${width}`).toEqual([]);
  }
  // The end of the page is not hidden by what stays below it.
  const free = await page.evaluate(() => {
    const around = document.querySelector<HTMLElement>('.pg-body')!;
    around.scrollTop = around.scrollHeight;
    return document.querySelector('.pg-foot')!.getBoundingClientRect().top - document.querySelector('.pg-text')!.getBoundingClientRect().bottom;
  });
  expect(free).toBeGreaterThanOrEqual(0);

  await button(T.pg_edit!).click();
  await text().press('ControlOrMeta+End');
  await text().press('End');
  await page.keyboard.type('THE END');
  const words = await text().inputValue();
  expect(words).toContain('THE END');
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect(text()).toHaveValue(words);
    for (const name of [T.pg_live_done!, T.cancel!]) {
      await button(name).focus();
      await expect(button(name), `${name} ${width}`).toBeInViewport({ ratio: 1 });
    }
    expect(await sideways(page), `writing ${width}`).toEqual([]);
  }

  // The settings lie where the page was. A theme is tried and another language chosen, and the page goes on.
  await toSettings(page);
  await expect(dialog).toHaveCount(0);
  await page.locator('#tab-appearance').click();
  for (const theme of ['light', 'amoled', 'aurora', 'midnight', 'dark']) {
    await page.evaluate((to) => { const all = ['dark', 'light', 'amoled', 'aurora', 'midnight']; document.querySelectorAll<HTMLElement>('.theme-btn')[1 + all.indexOf(to)]!.click(); }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  }
  await page.locator('#locale-select').selectOption('de');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await page.locator('.settings-close').click();
  await act(page, 'openChannelPages');
  dialog = page.getByRole('dialog', { name: new RegExp(D.pg_title!) });
  await expect(text()).toHaveValue(words);

  // With the keyboard alone: from the text over the tags and Cancel to Done.
  await text().focus();
  await page.keyboard.press('Tab');
  await expect(dialog.locator('.pg-body form input').nth(1)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(D.cancel!)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(D.pg_live_done!)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(text()).toHaveCount(0);
  const pageId = (await (await apiRequest(request, 'GET', `${at}/pages`, undefined, anna.token)).json() as { pages: Array<{ id: string }> }).pages[0]!.id;
  await expect.poll(async () => (await (await apiRequest(request, 'GET', `${at}/pages/${pageId}`, undefined, anna.token)).json() as { body: string }).body).toContain('THE END');

  await button(D.pg_tasks!).click();
  await dialog.getByPlaceholder(D.pg_task!).fill('half a task');
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const last = dialog.locator('.pg-task .danger').last();
    // The height of the visible part is told to the page a moment after the window changed.
    await expect(async () => {
      await dialog.getByPlaceholder(D.pg_task!).focus();
      await last.focus();
      await expect(last).toBeInViewport({ ratio: 1, timeout: 500 });
    }).toPass({ timeout: 8000 });
    expect(await sideways(page), `tasks ${width}`).toEqual([]);
  }
  await toSettings(page);
  await expect(dialog).toHaveCount(0);
  await page.locator('.settings-close').click();
  await act(page, 'openChannelPages');
  await expect(dialog.getByPlaceholder(D.pg_task!)).toHaveValue('half a task');
  // A title that is being changed is saved when something else opens.
  await dialog.locator('.pg-task-title').first().click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('changed on the way out');
  await toSettings(page);
  await expect.poll(async () => (await (await apiRequest(request, 'GET', `${at}/tasks`, undefined, anna.token)).text())).toContain('changed on the way out');
});
