// THE ADMINISTRATION IN A BROWSER, WITH A REAL SERVER: the owner gives an auditor their role; they see what their role is
// for and nothing else, are refused by the server for the rest, and lose it at once. The log of it is verified by the
// button, says so when somebody changes a row in the database, and the rows people see come from the server.

import { test, expect, type Browser, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { apiRequest, loginViaUI, registerFreshUser } from '../helpers/bridge';
import en from '../../client/js/core/i18n/en';

const T = en as Record<string, string>;
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const OWNER = { username: process.env.ADMIN_USERNAME || 'admin', password: process.env.ADMIN_PASSWORD || 'AdminPass123!' };
test.skip(({ browserName }) => browserName !== 'chromium', 'what a role opens is the same in every engine');

async function administration(browser: Browser, who: { username: string; password: string }): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block', baseURL: BASE });
  await context.addInitScript(() => {
    localStorage.setItem('bridge_locale', 'en');
    const real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
  });
  const page = await context.newPage();
  await loginViaUI(page, who.username, who.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) await page.keyboard.press('Escape');
  return page;
}
/** The way people take: the command palette offers it only to whoever has a right on the installation. */
async function offered(page: Page): Promise<boolean> {
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.locator('.cp-input');
  await expect(search).toBeVisible();
  await search.fill('admin');
  const entry = page.locator('[role="option"]', { hasText: T.ui_moderasyon_yonetim! }).first();
  const there = await entry.waitFor({ timeout: 4000 }).then(() => true, () => false);
  if (there) await entry.click(); else await page.keyboard.press('Escape');
  return there;
}
const panel = (page: Page) => page.locator('.admin-overlay');
const tabs = async (page: Page) => (await panel(page).locator('.admin-nav-btn span:last-child').allTextContents()).map((one) => one.trim());

test('a role opens what it is for, the log of it is sealed, and it ends at once', async ({ browser, request }) => {
  test.setTimeout(180_000);
  test.skip(!process.env.DATABASE_URL, 'the owner of the test installation is made in its database');
  const auditor = await registerFreshUser(request, 'rolesaud');
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  const owner = await administration(browser, OWNER);
  const other = await administration(browser, auditor);
  try {
    // Before: nothing is offered, and the server refuses it whatever the page shows.
    expect(await offered(other)).toBe(false);
    for (const path of ['logs', 'roles', 'stats', 'users']) expect((await apiRequest(request, 'GET', `${BASE}/api/admin/${path}`, undefined, auditor.token)).status(), path).toBe(403);

    expect(await offered(owner)).toBe(true);
    await expect(panel(owner)).toBeVisible();
    await panel(owner).locator('.admin-nav-btn', { hasText: T.adm_roles! }).click();
    const roles = owner.getByTestId('admin-roles');
    await roles.locator('input[maxlength="64"]').fill(auditor.username);
    await roles.locator('form.line select').first().selectOption('auditor');
    await roles.getByRole('button', { name: T.adm_role_give!, exact: true }).click();
    const given = roles.locator('li', { hasText: `@${auditor.username}` });
    await expect(given).toBeVisible();

    // The same session, without a new sign-in: the role is read from the database for every request.
    await other.reload();
    await expect(other.locator('#app')).toBeVisible({ timeout: 25_000 });
    const start = other.locator('.empty-server-backdrop');
    if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) await other.keyboard.press('Escape');
    expect(await offered(other)).toBe(true);
    await expect(panel(other)).toBeVisible();
    await expect.poll(() => tabs(other)).toContain(T.adm_roles!);
    const seen = await tabs(other);
    expect(seen).toContain(T.admin_logs!);
    for (const kept of [T.ui_kullanicilar!, T.admin_broadcast!, T.mkt_title!]) expect(seen).not.toContain(kept);
    await panel(other).locator('.admin-nav-btn', { hasText: T.adm_roles! }).click();
    await expect(other.getByTestId('admin-roles').locator('li', { hasText: `@${auditor.username}` })).toBeVisible();
    await expect(other.getByTestId('admin-roles').getByRole('button', { name: T.adm_role_give!, exact: true })).toHaveCount(0);
    expect((await apiRequest(request, 'GET', `${BASE}/api/admin/users`, undefined, auditor.token)).status()).toBe(403);
    expect((await apiRequest(request, 'POST', `${BASE}/api/admin/roles`, { name: 'Mine', capabilities: ['roles.manage'] }, auditor.token)).status()).toBe(403);

    // What the owner did is in the log, and the log is what was written.
    await panel(other).locator('.admin-nav-btn', { hasText: T.admin_logs! }).click();
    const row = panel(other).locator('.admin-table tbody tr', { hasText: 'role_grant' }).filter({ hasText: 'auditor' }).first();
    await expect(row).toContainText(OWNER.username);
    await other.getByTestId('admin-log-check').click();
    await expect(panel(other).locator('.log-report[role="status"]')).toBeVisible();

    // Somebody who can write in the database changes one row: it shows, and is gone with the change.
    const { rows } = await db.query<{ _id: string; detail: string }>('SELECT _id, detail FROM admin_logs WHERE action = \'role_grant\' ORDER BY "createdAt" DESC LIMIT 1');
    try {
      await db.query('UPDATE admin_logs SET detail = $2 WHERE _id = $1', [rows[0]!._id, 'something else']);
      await other.getByTestId('admin-log-check').click();
      await expect(panel(other).locator('.log-report.broken[role="alert"]')).toBeVisible();
    } finally { await db.query('UPDATE admin_logs SET detail = $2 WHERE _id = $1', [rows[0]!._id, rows[0]!.detail]); }
    await other.getByTestId('admin-log-check').click();
    await expect(panel(other).locator('.log-report[role="status"]')).toBeVisible();

    // Taken back it is over, for the session that is open too.
    await given.getByRole('button', { name: T.adm_role_take!, exact: true }).click();
    await owner.locator('[data-product-dialog-action="confirm"]').click();
    await expect(given).toHaveCount(0);
    expect((await apiRequest(request, 'GET', `${BASE}/api/admin/logs`, undefined, auditor.token)).status()).toBe(403);
    await panel(other).locator('.admin-nav-btn', { hasText: T.adm_roles! }).click();
    await expect(panel(other).locator('[role="alert"], .toast, [data-testid="admin-roles"]').first()).toBeVisible();
    await expect(other.getByTestId('admin-roles').locator('li')).toHaveCount(0);
  } finally {
    await db.end();
    await owner.context().close(); await other.context().close();
  }
});
