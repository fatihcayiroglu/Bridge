// Voice between two people, in an engine that is not Chromium.
//
// voice-media.spec.ts proves the call in Chromium with its own fake devices. Firefox is given a made-up microphone by
// its project (playwright.config.ts: media.navigator.streams.fake), and in CI a silent sound card to play into. What
// is measured is the same: packets that really arrive on each side, read from getStats(), and one remote sound per
// person, so that nobody hears anyone twice.
import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { createTestServer, createTestChannel, joinServer, getTokens } from '../helpers/bridge';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3000';

/** Every connection the page makes, collected before it loads. */
const INSTRUMENT = () => {
  const w = window as unknown as { __pcs?: unknown[]; RTCPeerConnection: unknown };
  w.__pcs = [];
  const Orig = w.RTCPeerConnection as new (...a: unknown[]) => unknown;
  const Wrapped = function (this: unknown, ...args: unknown[]) {
    const pc = new Orig(...args);
    (w.__pcs as unknown[]).push(pc);
    return pc;
  } as unknown as new (...a: unknown[]) => unknown;
  Wrapped.prototype = Orig.prototype;
  w.RTCPeerConnection = Wrapped;
};

interface Heard { open: number; sent: number; received: number; bytes: number; incoming: number }

/** What the open connections say they sent and received, by getStats(). */
function heard(page: Page): Promise<Heard> {
  return page.evaluate(async () => {
    const pcs = ((window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []);
    const open = pcs.filter(pc => pc.connectionState !== 'closed');
    const out = { open: open.length, sent: 0, received: 0, bytes: 0, incoming: 0 };
    for (const pc of open) {
      // A receiver that was closed keeps its frozen numbers in getStats(): only those still live count, where the
      // engine names the media section the numbers belong to.
      const live = new Set(pc.getTransceivers()
        .filter(t => t.receiver.track.readyState === 'live' && t.currentDirection !== 'sendonly' && t.currentDirection !== 'inactive')
        .map(t => t.mid));
      const stats = await Promise.race<RTCStatsReport | null>([
        pc.getStats(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
      ]);
      if (!stats) continue;
      stats.forEach((r: Record<string, unknown>) => {
        if (r.type === 'outbound-rtp' && r.kind === 'audio') out.sent += Number(r.packetsSent ?? 0);
        if (r.type === 'inbound-rtp' && r.kind === 'audio' && (r.mid === undefined || live.has(r.mid as string))) {
          out.incoming += 1;
          out.received += Number(r.packetsReceived ?? 0);
          out.bytes += Number(r.bytesReceived ?? 0);
        }
      });
    }
    return out;
  }) as Promise<Heard>;
}

function userIdFromToken(token: string): string {
  try {
    const body = token.split('.')[1] ?? '';
    return String(JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).id ?? '');
  } catch { return ''; }
}

async function openApp(context: BrowserContext, token: string): Promise<Page> {
  await context.addInitScript(INSTRUMENT);
  await context.addInitScript((t: string) => {
    localStorage.setItem('token', t);
    localStorage.setItem('bridge_token', t);
  }, token);
  await context.addInitScript((uid: string) => {
    if (uid) localStorage.setItem(`bridge_onboarding_v3:${uid}`, 'done');
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
  }, userIdFromToken(token));
  const page = await context.newPage();
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('#app').waitFor({ state: 'visible', timeout: 25_000 });
  return page;
}

async function enter(page: Page, serverId: string, channel: string): Promise<void> {
  const server = page.locator(`.server-icon[data-id="${serverId}"]`).first();
  await server.waitFor({ state: 'visible', timeout: 25_000 });
  await server.click();
  const voice = page.locator(`[aria-label="Ses kanalı: ${channel}"]`).first();
  await voice.waitFor({ state: 'visible', timeout: 25_000 });
  await voice.click();
}

test.describe('voice between two people', () => {
  let serverId = '';
  let channel = '';

  test.beforeAll(async ({ request }) => {
    const tokens = getTokens();
    const server = await createTestServer(request, tokens.media1, `Engine voice ${Date.now()}`);
    serverId = String(server?._id ?? server?.id ?? '');
    expect(serverId, 'no server for the call').toBeTruthy();
    channel = `voice-${Date.now().toString(36)}`;
    expect(await createTestChannel(request, tokens.media1, serverId, channel, 'voice'), 'no voice channel').toBeTruthy();
    expect(await joinServer(request, tokens.media1, tokens.media2, serverId), 'the second person cannot join').toBe(true);
  });

  test('each hears the other once', async ({ browser }) => {
    test.setTimeout(90_000);
    const tokens = getTokens();
    const one = await browser.newContext();
    const two = await browser.newContext();
    try {
      const a = await openApp(one, tokens.media1);
      const b = await openApp(two, tokens.media2);
      const logsA: string[] = [];
      const logsB: string[] = [];
      a.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' || m.text().includes('SFU')) logsA.push(`[${m.type()}] ${m.text()}`); });
      b.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' || m.text().includes('SFU')) logsB.push(`[${m.type()}] ${m.text()}`); });
      const diag = async (page: Page, label: string, logs: string[]) => {
        const snapshot = (async () => {
          const info = await page.evaluate(async () => {
            const pcs = ((window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []);
            const pcStates = pcs.map((pc) => ({
              conn: pc.connectionState,
              ice: pc.iceConnectionState,
              gather: pc.iceGatheringState,
              sig: pc.signalingState,
              senders: pc.getSenders().map((s) => ({ kind: s.track?.kind ?? null, ready: s.track?.readyState ?? null })),
              receivers: pc.getReceivers().map((r) => ({ kind: r.track?.kind ?? null, ready: r.track?.readyState ?? null })),
            }));
            return { pcCount: pcs.length, pcStates };
          });
          return `${label}: info=${JSON.stringify(info)} logs=${JSON.stringify(logs.slice(-10))}`;
        })();
        return Promise.race([
          snapshot,
          new Promise<string>((resolve) => setTimeout(() => resolve(`${label}: diag-timeout logs=${JSON.stringify(logs.slice(-10))}`), 5_000)),
        ]);
      };

      await enter(a, serverId, channel);
      await expect(a.locator('audio.remote-audio')).toHaveCount(0);
      await enter(b, serverId, channel);

      // Wait until both peers have completed SFU join/produce/consume and attached the remote audio track
      // before polling RTCPeerConnection.getStats() (avoids hammering getStats mid-handshake in Firefox).
      await expect(a.locator('audio.remote-audio')).toHaveCount(1, { timeout: 20_000 });
      await expect(b.locator('audio.remote-audio')).toHaveCount(1, { timeout: 20_000 });

      const arrived = (f: Heard) => f.received > 0 && f.bytes > 0 && f.sent > 0;
      try {
        await expect.poll(async () => arrived(await heard(a)), { message: 'the second one is not heard by the first', timeout: 30_000, intervals: [500, 1000, 1000] }).toBe(true);
        await expect.poll(async () => arrived(await heard(b)), { message: 'the first one is not heard by the second', timeout: 30_000, intervals: [500, 1000, 1000] }).toBe(true);
      } catch (err) {
        const detail = [
          `${await diag(a, 'A', logsA)} heard=${JSON.stringify(await heard(a).catch(() => null))}`,
          `${await diag(b, 'B', logsB)} heard=${JSON.stringify(await heard(b).catch(() => null))}`,
        ].join('\n');
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- WebRTC diagnostics ---\n${detail}`);
      }

      // One sound from the other person, on each side.
      expect((await heard(a)).incoming, 'the first one receives more than one sound').toBe(1);
      expect((await heard(b)).incoming, 'the second one receives more than one sound').toBe(1);
      await expect(a.locator('audio.remote-audio')).toHaveCount(1);
      await expect(b.locator('audio.remote-audio')).toHaveCount(1);
    } finally {
      await one.close();
      await two.close();
    }
  });
});
