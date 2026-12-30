// e2e/tests/passwordless-virtual.spec.ts
//
// AN ACCOUNT WITHOUT A PASSWORD, from beginning to end in the real product: what is missing is said, two passkeys take the
// password's place, no password opens the account any more, a passkey does, and a password can be set again. The passkeys are
// made by Chromium's own WebAuthn with virtual authenticators; that is no proof for a finger on a real sensor.
// With PASSWORDLESS_SHOTS=<folder> pictures are kept.

import { test, expect, type Page } from '@playwright/test';
import { registerFreshUser, loginViaUI } from '../helpers/bridge';
import tr from '../../client/js/core/i18n/tr';

// The passkeys belong to `localhost`, and only a page of that name may use them.
const ORIGIN = (process.env.E2E_WEBAUTHN_ORIGIN || process.env.BASE_URL || `http://localhost:${process.env.E2E_PORT || '3000'}`).replace('127.0.0.1', 'localhost');
const NEW_PASSWORD = 'kestane vapur 7 liman';
const SHOTS = process.env.PASSWORDLESS_SHOTS;

test.skip(({ browserName }) => browserName !== 'chromium', 'Virtual authenticators exist in Chromium only.');

async function security(page: Page): Promise<void> {
  const start = page.locator('.empty-server-backdrop');
  if (await start.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await page.keyboard.press('Escape'); await expect(start).toBeHidden(); }
  await page.evaluate(() => document.querySelector('[data-bridge-action="openSettingsModal"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.locator('#tab-security').click();
  await expect(page.getByTestId('sec-password-open')).toBeVisible({ timeout: 15_000 });
}

test('two passkeys take the place of the password, and a password can come back', async ({ browser, request }) => {
  test.setTimeout(180_000);
  const user = await registerFreshUser(request, `pw${Date.now().toString(36)}`);
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', baseURL: ORIGIN, viewport: { width: 1280, height: 800 }, locale: 'tr-TR' });
  await context.addInitScript(() => {
    const real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) { return key.startsWith('bridge_onboarding_v3:') ? 'done' : real.call(this, key); };
  });
  const page = await context.newPage();
  const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
  await page.goto('/');
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  // One authenticator holds one passkey of an account; the second is on another device.
  const plug = async (transport: 'internal' | 'usb') => (await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })).authenticatorId;
  const first = await plug('internal');

  await loginViaUI(page, user.username, user.password, ORIGIN);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await security(page);
  const remove = page.getByTestId('sec-password-remove'), said = page.getByTestId('sec-password-said');
  const takeAway = async () => { await remove.click(); await expect(remove).toHaveClass(/danger/); await remove.click(); };
  const addKey = async (count: number) => {
    await page.getByTestId('sec-passkey-add').click();
    // A new one asks for its name first.
    await page.getByTestId('sec-passkey-name-save').click({ timeout: 15_000 });
    await expect(page.getByTestId('sec-passkey-remove')).toHaveCount(count, { timeout: 15_000 });
  };

  // An account may change its password three times in five minutes: that is as in production, and all of them are needed here. What is
  // said without any passkey is asked in passwordless.test.ts and account-care-parts.svelte.test.ts.
  await addKey(1);
  await takeAway();
  // One passkey and nothing to recover with.
  await expect(said).toHaveAttribute('role', 'alert');
  await expect(said).toHaveText(tr.sec_password_need_second);
  await shot('second-way');
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: first });
  await plug('usb');
  await addKey(2);
  await takeAway();
  await expect(remove).toHaveCount(0, { timeout: 15_000 });
  await expect(said).toHaveAttribute('role', 'status');
  // The open connection was made with the old token; it comes back with the new one, without a page that starts over.
  await page.waitForTimeout(1500);
  await expect(page.getByText(tr.ui_realtime_reconnecting)).toBeHidden({ timeout: 20_000 });
  await shot('removed');

  await page.evaluate(() => (globalThis as unknown as { logout(): void }).logout());
  await expect(page.locator('#login-form')).toBeVisible({ timeout: 15_000 });
  const refused = page.waitForResponse((r) => r.url().endsWith('/api/login'));
  await page.locator('#l-username').fill(user.username);
  await page.locator('#l-password').fill(user.password);
  await page.locator('#login-form [data-auth-action="login"]').click();
  expect((await refused).status(), 'the old password opens nothing').toBe(401);
  await page.locator('[data-auth-action="passkey-login"]').click();
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });

  await security(page);
  await expect(remove).toHaveCount(0);
  await page.getByTestId('sec-password-open').click();
  await expect(page.getByTestId('sec-password-current')).toHaveCount(0);
  await page.getByTestId('sec-password-next').fill(NEW_PASSWORD);
  await shot('set');
  await page.getByTestId('sec-password-save').click();
  await expect(remove).toBeVisible({ timeout: 15_000 });
  await expect(said).toHaveAttribute('role', 'status');
  await page.evaluate(() => (globalThis as unknown as { logout(): void }).logout());
  await expect(page.locator('#login-form')).toBeVisible({ timeout: 15_000 });
  await loginViaUI(page, user.username, NEW_PASSWORD);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await context.close();
});
