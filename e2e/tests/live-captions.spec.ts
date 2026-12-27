// e2e/tests/live-captions.spec.ts — D48: live captions between three real browsers.
//
// The sound is real (tones as long as sentences go through the media server; the beeps of the fake microphone are
// too short for somebody speaking); the model is not: the worker is
// replaced by one that answers with a long sentence, so that this neither downloads 58 MB nor depends on what a model
// hears. What the model gets right is measured apart (docs/p7-p10-offline/LIVE-CAPTIONS-VALIDATION.md).
import { createHash } from 'node:crypto';
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createTestServer, createTestChannel, joinServer, getTokens } from '../helpers/bridge';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3000';
const SAID = 'Toplantı yarın sabah saat dokuzda başlıyor, mavi dosyayı da yanınızda getirmeyi unutmayın lütfen';
const FILE = 'x';
const MANIFEST = { available: true, model: 'm', revision: 'e2e', files: [{ path: 'models/whisper-tiny/config.json', size: 1, sha256: createHash('sha256').update(FILE).digest('hex') }] };
const WORKER = `let n = 0; onmessage = (e) => postMessage({ id: e.data.id, ok: true, text: ${JSON.stringify(SAID)} + ' ' + (n += 1) });`;

/** A microphone that hears 1.6 s of voice and 1.4 s of nothing, again and again. */
const SPEAKING = () => {
  navigator.mediaDevices.getUserMedia = async () => {
    const audio = new AudioContext();
    await audio.resume();
    const tone = new OscillatorNode(audio, { type: 'sawtooth', frequency: 180 });
    const volume = new GainNode(audio, { gain: 0 });
    const out = audio.createMediaStreamDestination();
    tone.connect(volume).connect(out);
    tone.start();
    for (let s = 0; s < 600; s += 3) { volume.gain.setValueAtTime(0.2, audio.currentTime + s); volume.gain.setValueAtTime(0, audio.currentTime + s + 1.6); }
    return out.stream;
  };
};

const idOf = (token: string) => String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).id);

async function join(browser: Browser, token: string, serverId: string, channel: string, speaks = true): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ locale: 'tr-TR', permissions: ['microphone'] });
  await context.addInitScript(([t, id]) => {
    localStorage.setItem('token', t);
    localStorage.setItem('bridge_token', t);
    for (const who of [id, 'anon']) localStorage.setItem(`bridge_onboarding_v3:${who}`, 'done');
  }, [token, idOf(token)]);
  if (speaks) await context.addInitScript(SPEAKING);
  await context.route('**/api/v1/transcription-assets/**', (route) => (route.request().url().endsWith('/manifest')
    ? route.fulfill({ json: MANIFEST }) : route.fulfill({ body: FILE })));
  await context.route('**/transcription-worker.js*', (route) => route.fulfill({ contentType: 'text/javascript', body: WORKER }));
  const page = await context.newPage();
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator(`.server-icon[data-id="${serverId}"]`).first().click();
  await page.locator(`[aria-label="Ses kanalı: ${channel}"]`).first().click();
  return { context, page };
}

test('captions say who speaks, cover nobody, stay on this device and end when told to', async ({ browser, request }) => {
  test.setTimeout(180_000);
  const { media1, media2, carol } = getTokens();
  const made = await createTestServer(request, media1, `Altyazı ${Date.now()}`);
  const server = String(made?._id ?? made?.id);
  const channel = `konus-${Date.now()}`;
  expect(await createTestChannel(request, media1, server, channel, 'voice')).not.toBeNull();
  expect(await joinServer(request, media1, media2, server)).toBe(true);
  expect(await joinServer(request, media1, carol, server)).toBe(true);
  const speakers = [await join(browser, media1, server, channel), await join(browser, media2, server, channel)];
  const { context, page } = await join(browser, carol, server, channel, false);
  try {
    await expect(page.locator('audio.remote-audio')).toHaveCount(2, { timeout: 40_000 });
    expect(page.workers()).toHaveLength(0);

    const sent: string[] = [];
    page.on('request', (r) => { if (r.method() !== 'GET') sent.push(`${r.method()} ${r.url()} ${r.postData() ?? ''}`); });
    page.on('websocket', () => sent.push('a new connection'));
    await page.getByTestId('live-captions-toggle').click();
    await page.getByTestId('transcription-enable').click();
    const lines = page.getByTestId('live-captions').getByRole('log');
    await expect(lines).toBeVisible();

    // Both of them, each under their own name, and never more than four lines however long it goes on.
    const names = await page.locator('.voice-peer:not(.local) .voice-peer-name').allInnerTexts();
    expect(names).toHaveLength(2);
    for (const name of names) await expect(lines.locator('strong', { hasText: name.trim() }).first()).toBeVisible({ timeout: 40_000 });
    await expect(lines.locator('p')).toHaveCount(4, { timeout: 60_000 });
    const texts = await lines.locator('p').allInnerTexts();
    expect(new Set(texts).size).toBe(texts.length);

    for (const [width, height] of [[1280, 720], [1920, 1080], [820, 1180], [390, 844], [360, 640], [844, 390]]) {
      await page.setViewportSize({ width, height });
      const look = () => page.evaluate(() => {
        const box = (el: Element) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
        const over = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1;
        const wrong: string[] = [];
        const captions = document.querySelector('[data-testid=live-captions]')!;
        const stage = document.querySelector('.voice-stage-content')!;
        const dock = document.querySelector('.vc-controls')!;
        if (over(box(captions), box(stage))) wrong.push('captions over the people');
        if (over(box(captions), box(dock))) wrong.push('captions over the controls');
        // Drawn on top and not merely somewhere: what is pressed at each button is that button.
        for (const button of [...dock.querySelectorAll('button'), captions.querySelector('button')!]) {
          const b = box(button);
          if (!button.contains(document.elementFromPoint((b.l + b.r) / 2, (b.t + b.b) / 2))) wrong.push(`${button.id || 'captions button'} is covered`);
        }
        if (box(stage).b - box(stage).t < 40) wrong.push('no room for the people');
        const head = [...document.querySelectorAll('.voice-stage-copy, .voice-stage-actions > *')];
        head.forEach((a, i) => head.slice(i + 1).forEach((b) => { if (over(box(a), box(b))) wrong.push('the header lies on itself'); }));
        for (const tile of stage.querySelectorAll('.voice-peer')) for (const el of tile.querySelectorAll('*')) if (el.clientWidth && box(el).r > box(tile).r + 1) wrong.push('something hangs out of a tile');
        const d = box(dock);
        if (d.b > innerHeight + 1 || d.r > innerWidth + 1 || d.l < -1) wrong.push('controls outside the window');
        for (const el of [captions, ...captions.querySelectorAll('*')]) if (box(el).r > innerWidth + 1) wrong.push('captions wider than the window');
        // Everybody can be brought into view whole: the parts of the stage do not lie on each other.
        const parts = [...stage.querySelectorAll('.voice-peer, .spatial-voice')];
        parts.forEach((a, i) => parts.slice(i + 1).forEach((b) => { if (over(box(a), box(b))) wrong.push('two parts of the stage on each other'); }));
        for (const part of parts) {
          stage.scrollTop += box(part).t - box(stage).t;
          const [p, s] = [box(part), box(stage)];
          if (p.t < s.t - 1 || p.l < s.l - 1 || p.r > s.r + 1) wrong.push('somebody cut off');
        }
        return [...new Set(wrong)];
      });
      // The side panels of a phone slide away first.
      await expect.poll(look, { message: `${width}x${height}`, timeout: 10_000 }).toEqual([]);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/cap-${width}.png` });
      await expect(lines.locator('p').last()).toBeInViewport();
    }

    // Nothing of it left this device or is kept on it.
    expect(sent.filter((one) => one.includes('Toplantı') || /transcri|caption/i.test(one) || one === 'a new connection')).toEqual([]);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('Toplantı');

    await page.setViewportSize({ width: 1280, height: 720 });
    expect(page.workers()).toHaveLength(1);
    await page.getByTestId('live-captions-toggle').click();
    await expect(lines).toHaveCount(0);
    expect(page.workers()).toHaveLength(0);

    // And when the room is left while they are on.
    await page.getByTestId('live-captions-toggle').click();
    await expect(lines.locator('strong').first()).toBeVisible({ timeout: 40_000 });
    await page.locator('.vc-btn-danger').click();
    await expect.poll(() => page.workers().length).toBe(0);
    await expect(page.getByTestId('live-captions')).toHaveCount(0);
    // Back in the room, nobody is listened to until it is asked for again.
    await page.locator(`[aria-label="Ses kanalı: ${channel}"]`).first().click();
    await expect(page.locator('audio.remote-audio')).toHaveCount(2, { timeout: 40_000 });
    await expect(page.getByTestId('live-captions-toggle')).toHaveAttribute('aria-pressed', 'false');
    expect(page.workers()).toHaveLength(0);
  } finally {
    for (const one of [...speakers, { context }]) await one.context.close();
  }
});
