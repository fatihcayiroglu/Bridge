// e2e/tests/scheduled-activity.voice-media.spec.ts
//
// X-P10-C browser acceptance: an event scheduled for a voice-channel activity (server migration 105) is joined
// from the events panel. The file name ends in `voice-media.spec.ts` ON PURPOSE: playwright.config.ts runs it in
// the `voice-media` project (fake media device, real WebRTC) and the `chromium` project ignores it.
//
//   npx playwright test --project=voice-media tests/scheduled-activity.voice-media.spec.ts
//
// The event action opens the linked voice room, closes the event panel, and loads the activity board.
// A second room member observes the session and joins it with the same session ID.
// New Watch Together events are refused while the embedding decision is pending.
//
// Unit coverage of every branch lives in client/tests/activity-host-scheduled-start.test.ts and
// client/tests/server-events-activity-picker.test.ts; this spec only checks the integration.

import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { apiRequest, createTestServer, createTestChannel, joinServer, getTokens } from '../helpers/bridge';
import { openSocket, waitForEvent, closeSockets } from '../helpers/socket';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3000';

type ActivitySession = { activityId: string; channelId: string; serverId: string; sessionId: string; participants: string[] };
type SignallingTrace = { sockets: number; events: Array<{ socket: number; direction: 'sent' | 'received'; event: string }> };
const TRACE_EVENTS = new Set([
  'userAuthenticated', 'channel:join', 'voice:join', 'voice:joined', 'sfu:join', 'sfu:joined',
  'activity:list', 'activity:list_result', 'activity:start', 'activity:started', 'activity:join', 'activity:join_ok', 'activity:error',
]);

function userIdFromToken(token: string): string {
  try {
    const body = token.split('.')[1] ?? '';
    return String(JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).id ?? '');
  } catch { return ''; }
}

async function openApp(context: BrowserContext, token: string, signalling: SignallingTrace): Promise<Page> {
  await context.addInitScript(({ origin, accessToken, userId }) => {
    if (window.location.origin !== origin) return;
    localStorage.setItem('token', accessToken);
    localStorage.setItem('bridge_token', accessToken);
    localStorage.setItem(`bridge_onboarding_v3:${userId}`, 'done');
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
  }, { origin: new URL(BASE_URL).origin, accessToken: token, userId: userIdFromToken(token) });
  const page = await context.newPage();
  page.on('websocket', ws => {
    if (!new URL(ws.url()).pathname.startsWith('/socket.io/')) return;
    const socket = ++signalling.sockets;
    const record = (payload: string | Buffer, direction: 'sent' | 'received') => {
      if (typeof payload !== 'string' || signalling.events.length >= 128) return;
      const event = /^42\["([\w:-]+)"/.exec(payload)?.[1];
      if (event && TRACE_EVENTS.has(event)) signalling.events.push({ socket, direction, event });
    };
    ws.on('framesent', ({ payload }) => record(payload, 'sent'));
    ws.on('framereceived', ({ payload }) => record(payload, 'received'));
  });
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('#app').waitFor({ state: 'visible', timeout: 25_000 });
  return page;
}

for (const { activity, board } of [
  { activity: 'chess', board: '#board' },
  { activity: 'draw-together', board: '#canvas-main' },
]) {
  test(`scheduled activity opens one ${activity} session with the right members`, async ({ request, browser }, testInfo) => {
    test.setTimeout(110_000);
    const tokens = getTokens();
    const hostId = userIdFromToken(tokens.media1);
    const guestId = userIdFromToken(tokens.media2);
    expect(hostId).toBeTruthy();
    expect(guestId).toBeTruthy();
    expect(hostId).not.toBe(guestId);
    const unique = Date.now().toString(36);
    const title = `${activity} ${unique}`;
    const srv = await createTestServer(request, tokens.media1, `Scheduled Activity ${unique}`);
    const serverId = String(srv?._id ?? srv?.id ?? '');
    expect(serverId, 'server fixture').toBeTruthy();
    const ch = await createTestChannel(request, tokens.media1, serverId, `etkinlik-${unique}`, 'voice');
    const voiceId = String(ch?._id ?? ch?.id ?? '');
    expect(voiceId, 'voice channel fixture').toBeTruthy();
    expect(await joinServer(request, tokens.media1, tokens.media2, serverId), 'member fixture').toBe(true);

    const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const eventsUrl = `${BASE_URL}/api/servers/${serverId}/events`;
    if (activity === 'chess') {
      const refused = await apiRequest(request, 'POST', eventsUrl,
        { title: 'Film', startsAt, channelId: voiceId, activity: 'watch-together' }, tokens.media1);
      expect(refused.status()).toBe(400);
      expect((await refused.json()).code).toBe('ACTIVITY_NOT_AVAILABLE');
    }
    const created = await apiRequest(request, 'POST', eventsUrl,
      { title, startsAt, channelId: voiceId, activity }, tokens.media1);
    expect(created.status(), await created.text()).toBe(201);
    const { event } = await created.json();
    expect(event).toMatchObject({ server_id: serverId, channel_id: voiceId, title, activity, status: 'scheduled' });
    expect(event.id).toBeTruthy();
    const nonMember = await apiRequest(request, 'GET', `${eventsUrl}/${event.id}`, undefined, tokens.carol);
    expect(nonMember.status()).toBe(403);

    const signalling: SignallingTrace = { sockets: 0, events: [] };
    const context = await browser.newContext();
    try {
      const watcher = await openSocket(tokens.media2);
      try {
        const denied = waitForEvent<{ message: string }>(watcher, 'activity:error', 15_000);
        watcher.emit('activity:start', { activityId: activity, channelId: voiceId, serverId });
        expect(await denied).toEqual({ message: 'Bu kanala bağlanma izniniz yok.' });

        const joined = waitForEvent<{ channelId: string }>(watcher, 'voice:joined', 15_000, v => v?.channelId === voiceId);
        watcher.emit('voice:join', { channelId: voiceId, serverId });
        await joined;

        const page = await openApp(context, tokens.media1, signalling);
        await page.locator(`.server-icon[data-id="${serverId}"]`).first().click({ timeout: 25_000 });
        await page.locator('[data-bridge-action="openServerMenu"], #server-header-btn').first().click({ timeout: 20_000 });
        const [listedEvents] = await Promise.all([
          page.waitForResponse(response => {
            const url = new URL(response.url());
            return response.request().method() === 'GET' && url.origin === new URL(eventsUrl).origin &&
              url.pathname === new URL(eventsUrl).pathname && url.searchParams.get('filter') === 'upcoming';
          }, { timeout: 15_000 }),
          page.locator('[role="menuitem"]').filter({ hasText: /etkinlik|events/i }).first().click({ timeout: 10_000 }),
        ]);
        expect(listedEvents.status(), 'community event list must complete').toBe(200);
        expect((await listedEvents.json()).events).toEqual([expect.objectContaining({ id: event.id, title, activity, channel_id: voiceId })]);

        const card = page.locator('.event-card').filter({ hasText: title });
        await expect(card).toHaveCount(1, { timeout: 15_000 });
        await expect(card.locator('[data-testid="event-activity"]')).toHaveAttribute('data-activity', activity);
        const button = card.locator('[data-testid="event-open-channel"]');
        await expect(button).toHaveText(/Aktiviteye katıl|Join activity/);
        await button.click();

        await expect(page.locator('.events-panel')).toHaveCount(0, { timeout: 10_000 });
        await expect(page.locator(`.ch-item[data-id="${voiceId}"] .ch-open`)).toHaveAttribute('aria-current', 'page');
        const frame = `[data-activity-host="${activity}"] iframe`;
        await expect(page.locator(frame)).toHaveCount(1, { timeout: 30_000 });
        await expect(page.frameLocator(frame).locator(board)).toBeVisible({ timeout: 30_000 });

        const listed = waitForEvent<ActivitySession | null>(watcher, 'activity:list_result', 15_000);
        watcher.emit('activity:list', { channelId: voiceId });
        const session = await listed;
        expect(session).toMatchObject({ activityId: activity, channelId: voiceId, serverId, participants: [hostId] });
        if (!session?.sessionId) throw new Error('The activity did not expose a session ID');

        const duplicate = waitForEvent<{ message: string }>(watcher, 'activity:error', 15_000);
        watcher.emit('activity:start', { activityId: activity, channelId: voiceId, serverId });
        expect(await duplicate).toEqual({ message: 'Bu kanalda zaten bir aktivite aktif.' });

        const accepted = waitForEvent<ActivitySession>(watcher, 'activity:join_ok', 15_000);
        watcher.emit('activity:join', { channelId: voiceId, sessionId: session.sessionId });
        const membership = await accepted;
        expect(membership).toMatchObject({ activityId: activity, channelId: voiceId, sessionId: session.sessionId });
        expect([...membership.participants].sort()).toEqual([hostId, guestId].sort());
      } finally {
        watcher.emit('activity:leave', { channelId: voiceId });
        closeSockets(watcher);
      }
    } finally {
      await context.close();
      await testInfo.attach('activity-signalling', { body: JSON.stringify(signalling), contentType: 'application/json' });
    }
  });
}
