// Touch, in the engines that are not Chromium.
//
// mobile.spec.ts walks a phone-sized window with touch in Chromium only. Here the same way in, by taps and not
// clicks, runs in Firefox and WebKit: the drawer of servers, a server of this run, the drawer of channels, a channel,
// and its composer within the screen, with nothing pushing the page sideways.
import { test, expect, type Page } from '@playwright/test';
import { createTestServer, createTestChannel, getTokens } from '../helpers/bridge';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3000';

let serverId = '';
let channelName = '';

test.beforeAll(async ({ request }) => {
  const t = getTokens();
  const server = await createTestServer(request, t.alice, `Touch ${Date.now()}`);
  serverId = String((server as { _id?: string })?._id ?? '');
  expect(serverId, 'no server for the walk').toBeTruthy();
  channelName = `touch-${Date.now().toString(36)}`;
  expect(await createTestChannel(request, t.alice, serverId, channelName, 'text'), 'no channel').toBeTruthy();
});

async function sideways(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
}

test('a channel is reached by touch on a phone-sized screen', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    locale: 'tr-TR',
    storageState: 'fixtures/auth-state.json',
  });
  try {
    const page = await context.newPage();
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('#app').waitFor({ state: 'visible', timeout: 25_000 });
    for (const sel of ['.ess-close', 'button[aria-label="Kapat"]']) {
      const el = page.locator(sel).first();
      if (await el.count() && await el.isVisible().catch(() => false)) await el.tap().catch(() => undefined);
    }

    await page.locator('#mnav-servers').tap();
    await page.locator('.server-list.open').waitFor({ state: 'visible', timeout: 15_000 });
    const server = page.locator(`.server-list.open .server-icon[data-id="${serverId}"]`).first();
    await server.waitFor({ state: 'visible', timeout: 15_000 });
    await server.tap();

    await page.locator('#mnav-channels').tap();
    await page.locator('.channel-sidebar.open').waitFor({ state: 'visible', timeout: 15_000 });
    const channel = page.locator(`[aria-label="Kanal: ${channelName}"]`).first();
    await channel.waitFor({ state: 'visible', timeout: 15_000 });
    await channel.tap();

    const input = page.locator('#msg-input');
    await expect(input).toBeVisible({ timeout: 15_000 });
    const box = await input.boundingBox();
    expect(box, 'the composer has no place').toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390 + 1);
    expect(await sideways(page), 'the page moves sideways').toBe(0);
  } finally {
    await context.close();
  }
});
