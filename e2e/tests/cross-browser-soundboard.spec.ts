// e2e/tests/cross-browser-soundboard.spec.ts
//
// THE SOUNDBOARD in every engine and against the real server: it never lies on the message composer or the navigation, every
// collection can be reached at 320 px, search, favourites, recent, often used and the server's own sounds give what the server
// kept, one sound of one's own is heard at a time, and who may not manage or is not in the channel gets nowhere.
// With SOUNDBOARD_SHOTS=<folder> pictures are kept.

import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '../helpers/apiTest';
import { apiRequest, createTestChannel, createTestServer, joinServer, loginViaUI, registerFreshUser } from '../helpers/bridge';
import { openSocket, waitForEvent } from '../helpers/socket';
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

const TEXTS = { tr, en, de, fr, es, pt, ru, ja, ko, zh } as unknown as Record<string, Record<string, string>>;
const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight'];
const AxeBuilder = require('@axe-core/playwright').default;
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const SHOTS = process.env.SOUNDBOARD_SHOTS;
const T = TEXTS.en!;

interface Person { token: string; username: string; password: string }
let owner: Person; let guest: Person; let looker: Person; let shownId: string; let serverId: string; let voiceId: string;

/** A tone of `ms` milliseconds: 8 kHz, 16 bit, one channel. */
function wav(ms: number): Buffer {
  const count = Math.round(8 * ms); const bytes = Buffer.alloc(44 + count * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + count * 2, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i += 1) bytes.writeInt16LE(Math.round(Math.sin(i / 3) * 4000), 44 + i * 2);
  return bytes;
}
async function enter(page: Page, who: Person, locale: string, theme: string): Promise<void> {
  const id = (JSON.parse(Buffer.from(who.token.split('.')[1]!, 'base64url').toString()) as { id: string }).id;
  await page.addInitScript(([own, language, look]) => {
    localStorage.setItem('bridge_onboarding_v3:anon', 'done'); localStorage.setItem(`bridge_onboarding_v3:${own}`, 'done');
    localStorage.setItem('bridge_locale', language!); localStorage.setItem('bridge_theme', look!);
    // What sounds at the moment, to see that one's own sounds do not run over each other.
    const running = new Set<HTMLMediaElement>(); const why: string[] = []; Object.assign(window, { running, most: 0, why });
    // What else can end a sound: the voice channel left, or the browser unable to read the file.
    document.addEventListener('bridge:voice-left', () => why.push('voice channel left'));
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      running.add(this); for (const over of ['pause', 'ended']) this.addEventListener(over, () => { running.delete(this); (window as unknown as { why: string[] }).why.push(`${over} at ${this.currentTime.toFixed(2)} s`); });
      for (const one of running) if (one.paused && one !== this) running.delete(one);
      const w = window as unknown as { most: number }; w.most = Math.max(w.most, running.size);
      this.addEventListener('error', () => why.push(`error ${this.error?.code ?? ''} ${this.error?.message ?? ''}`.trim()));
      // Why a sound stopped, so that a failure says it.
      const asked = play.call(this);
      asked.catch((error: Error) => (window as unknown as { why: string[] }).why.push(`refused: ${error.name}`));
      return asked;
    };
  }, [id, locale, theme]);
  await loginViaUI(page, who.username, who.password);
  await expect(page.locator('#app')).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('#msg-input-wrap')).toBeVisible({ timeout: 25_000 });
}
async function open(page: Page): Promise<void> {
  await page.evaluate(() => { const button = document.createElement('button'); button.dataset.bridgeAction = 'openSoundboard'; button.style.display = 'none'; document.body.append(button); button.click(); button.remove(); });
  await expect(page.locator('#soundboard-panel')).toBeVisible();
  await expect(page.locator('#soundboard-panel')).not.toHaveAttribute('aria-busy', 'true');
}
const names = (page: Page) => page.locator('#soundboard-grid .sound-name').allTextContents();

test.use({ storageState: { cookies: [], origins: [] }, reducedMotion: 'reduce', serviceWorkers: 'block' } as Parameters<typeof test.use>[0]);
/** The server of that name this person already has, or a new one: a lab that is used again keeps its people, and nobody may own servers without end. */
async function serverOf(request: APIRequestContext, who: Person, name: string): Promise<string> {
  type Server = { _id?: string; id?: string; name?: string };
  const had = await (await apiRequest(request, 'GET', `${BASE}/api/servers`, undefined, who.token)).json() as Server[] | { servers: Server[] };
  const server = (Array.isArray(had) ? had : had.servers).find((one) => one.name === name) ?? await createTestServer(request, who.token, name) as Server;
  return (server._id ?? server.id)!;
}
test.beforeAll(async ({ request }, info) => {
  const engine = info.project.name.slice(0, 3);
  owner = await registerFreshUser(request, `sba_${engine}`);
  guest = await registerFreshUser(request, `sbg_${engine}`);
  // Lists are asked for twenty times a minute at most: who looks at ten languages is somebody else.
  looker = await registerFreshUser(request, `sbl_${engine}`);
  shownId = await serverOf(request, looker, 'Looks');
  serverId = await serverOf(request, owner, 'Sounds');
  const voice = await createTestChannel(request, owner.token, serverId, `lounge-${Date.now()}`, 'voice') as { _id?: string; id?: string };
  voiceId = (voice._id ?? voice.id)!;
  await joinServer(request, owner.token, guest.token, serverId);
  // What an earlier run left.
  const left = await (await apiRequest(request, 'GET', `${BASE}/api/servers/${serverId}/soundboard`, undefined, owner.token)).json() as Array<{ _id: string }>;
  for (const one of left.filter((sound) => !sound._id.startsWith('global:'))) await apiRequest(request, 'DELETE', `${BASE}/api/servers/${serverId}/soundboard/${one._id}`, undefined, owner.token);
});

test.describe('soundboard', () => {
test.describe.configure({ mode: 'serial' });
test('soundboard: add, find, star, play one at a time, and see what was played', async ({ page, request }) => {
  test.setTimeout(180_000);
  await enter(page, owner, 'en', 'dark');
  // The server that was made last may not be the one that opens.
  await page.locator(`.server-icon[data-id="${serverId}"]`).first().click();
  await expect(page.locator('#msg-input-wrap')).toBeVisible();
  await open(page);

  // Upload, through the window.
  const upload = page.getByRole('button', { name: T.snd_add_sound!, exact: true });
  await expect(upload).toBeEnabled();
  await upload.click();
  await page.locator('#sound-file-input').setInputFiles({ name: 'fanfare.wav', mimeType: 'audio/wav', buffer: wav(4800) });
  await page.locator('#sound-name-input').fill('Fanfare');
  await page.locator('[data-sound-upload-action="upload"]').click();
  await expect.poll(() => names(page)).toContain('Fanfare');

  // Each collection holds what the server says it holds.
  const tab = async (name: string) => { await page.locator(`#soundboard-tab-${name}`).click(); await expect(page.locator(`#soundboard-tab-${name}`)).toHaveAttribute('aria-selected', 'true'); await expect(page.locator('#soundboard-panel')).not.toHaveAttribute('aria-busy', 'true'); };
  await tab('server'); await expect.poll(() => names(page)).toEqual(['Fanfare']);
  await tab('global'); await expect.poll(async () => (await names(page)).sort()).toEqual(['Chime', 'Drum Hit', 'Notify', 'Pop']);
  await tab('favorites'); await expect(page.locator('#soundboard-status')).toHaveText(T.snd_favorites_empty!);
  await tab('recent'); await expect(page.locator('#soundboard-status')).toHaveText(T.snd_recent_empty!);

  // Search, and taking it back.
  await tab('all');
  await page.locator('#soundboard-search').fill('fan');
  await expect.poll(() => names(page)).toEqual(['Fanfare']);
  await page.getByRole('button', { name: T.snd_clear_search! }).click();
  await expect.poll(async () => (await names(page)).length).toBe(5);

  // A star by keyboard: the focus stays, the server keeps it, and it leaves the favourites when it is taken back.
  const star = page.locator('.sound-cell', { hasText: 'Fanfare' }).locator('[data-soundboard-action="favorite"]');
  const starred = page.waitForResponse((r) => r.url().endsWith('/favorite') && r.request().method() === 'PUT');
  await star.focus(); await page.keyboard.press('Enter');
  expect((await starred).ok()).toBe(true);
  await expect(star).toBeFocused(); await expect(star).toHaveAttribute('aria-pressed', 'true');
  await tab('favorites'); await expect.poll(() => names(page)).toEqual(['Fanfare']);
  await star.click(); await expect(page.locator('#soundboard-grid .sound-cell')).toHaveCount(0);

  // One of one's own at a time.
  await tab('all');
  for (const name of ['Fanfare', 'Chime', 'Fanfare']) await page.locator('.sound-btn', { hasText: name }).click();
  await expect(page.locator('.sound-btn.playing')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { most: number }).most)).toBe(1);

  // Loudness and silence reach what is sounding, and are kept.
  await page.locator('#soundboard-volume').fill('30');
  const loud = () => page.evaluate(() => [...(window as unknown as { running: Set<HTMLMediaElement> }).running].map((one) => one.volume));
  await page.locator('.sound-btn', { hasText: 'Fanfare' }).click();
  await expect.poll(loud).toEqual([0.3]);
  await page.locator('[data-soundboard-action="mute"]').click();
  expect(await loud(), await page.evaluate(() => (window as unknown as { why: string[] }).why.join('; '))).toEqual([0]);
  await page.getByRole('button', { name: T.close!, exact: true }).last().click();
  await expect(page.locator('#soundboard-panel')).toHaveCount(0);

  // What is played in the voice channel is what "recent" and "often" show.
  const mine = await openSocket(owner.token); const theirs = await openSocket(guest.token);
  try {
    const list = await (await apiRequest(request, 'GET', `${BASE}/api/servers/${serverId}/soundboard?scope=server`, undefined, owner.token)).json() as { items: Array<{ _id: string }> };
    const soundId = list.items[0]!._id;
    // Not in the channel: nobody hears it.
    const joined = waitForEvent<{ channelId: string }>(theirs, 'voice:joined', 15_000, (e) => e?.channelId === voiceId);
    theirs.emit('voice:join', { channelId: voiceId, serverId }); await joined;
    let heard = 0; theirs.on('soundboard:play', () => { heard += 1; });
    mine.emit('soundboard:play', { channelId: voiceId, soundId }); await page.waitForTimeout(700);
    expect(heard).toBe(0);
    const inside = waitForEvent<{ channelId: string }>(mine, 'voice:joined', 15_000, (e) => e?.channelId === voiceId);
    mine.emit('voice:join', { channelId: voiceId, serverId }); await inside;
    const played = waitForEvent<{ soundName: string }>(theirs, 'soundboard:play', 8_000);
    mine.emit('soundboard:play', { channelId: voiceId, soundId });
    expect((await played).soundName).toBe('Fanfare');
  } finally { mine.disconnect(); theirs.disconnect(); }
  await open(page);
  await expect(page.locator('[data-soundboard-action="mute"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#soundboard-volume')).toHaveValue('30');
  await tab('recent'); await expect.poll(() => names(page)).toEqual(['Fanfare']);
  await tab('frequent'); await expect.poll(() => names(page)).toEqual(['Fanfare']);
});

test('soundboard: who may not manage sees no way to, and the server refuses it', async ({ page, request }) => {
  await enter(page, guest, 'en', 'dark');
  await page.locator(`.server-icon[data-id="${serverId}"]`).first().click();
  await open(page);
  await expect(page.locator('#soundboard-grid .sound-cell')).toHaveCount(5);
  await expect(page.locator('[data-soundboard-action="open-upload"]')).toBeHidden();
  await expect(page.locator('[data-soundboard-action="manage"]')).toHaveCount(0);
  const list = await (await apiRequest(request, 'GET', `${BASE}/api/servers/${serverId}/soundboard?scope=server`, undefined, guest.token)).json() as { items: Array<{ _id: string }> };
  for (const [method, body] of [['PATCH', { name: 'Mine' }], ['DELETE', undefined]] as const) {
    expect((await apiRequest(request, method, `${BASE}/api/servers/${serverId}/soundboard/${list.items[0]!._id}`, body, guest.token)).status()).toBe(403);
  }
});
});

Object.keys(TEXTS).forEach((locale, at) => test(`soundboard: lies right in ${locale}`, async ({ page }) => {
  test.setTimeout(120_000);
  const theme = THEMES[at % THEMES.length]!;
  await enter(page, looker, locale, theme);
  await page.locator(`.server-icon[data-id="${shownId}"]`).first().click();
  await expect(page.locator('#msg-input-wrap')).toBeVisible();
  await open(page);
  await expect(page.locator('#soundboard-grid .sound-cell')).toHaveCount(4);
  await expect(page.locator('.soundboard-pagination')).not.toContainText(/[‹›]\s*[‹›]/);
  expect(await page.locator('.soundboard-category > span:last-child').allTextContents()).toEqual(['all', 'snd_favorites', 'snd_recent', 'snd_frequent', 'snd_server'].map((key) => TEXTS[locale]![key]!).concat('Bridge'));
  for (const [width, height] of [[320, 568], [390, 844], [568, 320], [844, 390], [768, 1024], [1366, 768]] as const) {
    await page.setViewportSize({ width, height });
    // The panel finds its place once the window has said its new size, which a slow engine says later: asked again until then.
    const look = () => page.evaluate(() => {
      const box = (what: string) => { const r = document.querySelector(what)?.getBoundingClientRect(); return r && r.height > 0 ? r : null; };
      const panel = box('#soundboard-panel')!; const composer = box('#msg-input-wrap'); const nav = box('.mobile-nav');
      const cut = [...document.querySelectorAll<HTMLElement>('.soundboard-category, .soundboard-category > span:last-child, .soundboard-header h2, .soundboard-pagination .btn, .soundboard-upload')].filter((one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== 'inline').map((one) => one.textContent);
      return {
        inside: panel.left >= -1 && panel.right <= innerWidth + 1 && panel.top >= -1, tall: panel.height,
        composer: !composer || panel.bottom <= composer.top + 1, nav: !nav || panel.bottom <= nav.top + 1, cut,
        sideways: document.documentElement.scrollWidth > innerWidth + 1,
      };
    });
    await expect.poll(look, { message: `${width}x${height}`, timeout: 5000 }).toEqual({ inside: true, tall: expect.any(Number), composer: true, nav: true, cut: [], sideways: false });
    const lies = await look();
    expect(lies.tall, `${width}x${height}`).toBeGreaterThan(120);
    // Every collection can be brought into view, and nothing lies on it there.
    for (const tab of await page.locator('.soundboard-category').all()) {
      await tab.focus(); await tab.evaluate((one) => one.scrollIntoView({ block: 'nearest', inline: 'center' }));
      // The marks that say more collections lie on a side follow the scroll a moment later.
      await expect.poll(() => tab.evaluate((one) => { const r = one.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.left >= 0 && r.right <= innerWidth && (top === one || one.contains(top)); }), { message: `${width}x${height} ${await tab.textContent()}`, timeout: 3000 }).toBe(true);
    }
    await page.locator('.soundboard-category').first().evaluate((one) => one.scrollIntoView({ inline: 'start', block: 'nearest' }));
    await page.waitForTimeout(80);
    const strip = await page.evaluate(() => { const one = document.querySelector<HTMLElement>('.soundboard-categories')!; return { more: one.scrollWidth > one.clientWidth + 1, said: one.parentElement!.hasAttribute('data-more-after') }; });
    expect(strip.said, `${width}x${height}`).toBe(strip.more);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${locale}-${theme}-${width}.png`) });
  }
  const axe = await new AxeBuilder({ page }).include('#soundboard-panel').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze() as { violations: Array<{ id: string; nodes: Array<{ html: string }> }> };
  expect(axe.violations.map((one) => `${one.id}: ${one.nodes[0]?.html}`)).toEqual([]);
}));
