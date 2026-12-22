import { randomUUID } from 'node:crypto';
import logger from '../lib/logger';
import { cache, isRedisAvailable } from '../lib/redisAdapter';
import { sendPushToUser, type PushPayload } from '../lib/pushSender';
import { ServerEvents, type EventReminderRow } from '../db/repositories/ServerEventRepository';
import { Channels, Members, Notifications } from '../db/repositories';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { effectiveNotificationPref } from '../lib/notificationMute';

const REMIND_WINDOWS_MIN = [5, 15];
const PAGE_SIZE = 100;
const REMINDER_CLAIM_TTL_SECONDS = 300;
const RETROSPECTIVE_MS = 90_000;
const EARLY_TOLERANCE_MS = 30_000;
const POLL_BUDGET_MS = 45_000;

function remindKey(event: EventReminderRow, windowMin: number, userId: string): string {
  // Share the initial occurrence claim with old workers during rolling upgrades.
  const eventKey = event.occurrence_at.getTime() === event.starts_at.getTime()
    ? event.id : `${event.id}:${event.occurrence_at.toISOString()}`;
  return `evtremind:${eventKey}:${windowMin}:${userId}`;
}

async function sendToRecipient(
  event: EventReminderRow,
  userId: string,
  windowMin: number,
  now: Date,
  deadline: number,
): Promise<void> {
  const context = { userId, eventId: event.id, windowMin };
  try {
    // RSVP state alone never grants access to event metadata.
    if (!await Members.findOne(userId, event.server_id)) return;
    if (event.channel_id) {
      const perms = await resolvePermissions(userId, event.server_id, event.channel_id);
      if (!hasPermission(perms, PERMS.VIEW_CHANNELS)) return;
    }
    const [serverPref, channelPref] = await Promise.all([
      Notifications.findPref(userId, `server:${event.server_id}`),
      event.channel_id ? Notifications.findPref(userId, event.channel_id) : null,
    ]);
    if (effectiveNotificationPref(channelPref, serverPref).level !== 'all') return;
    if (!await ServerEvents.isReminderCurrent(event, userId)) return;
  } catch (err) {
    logger.warn({ ...context, err }, '[EventReminder] Eligibility could not be verified');
    return;
  }

  if (performance.now() >= deadline) return;
  const key = remindKey(event, windowMin, userId);
  const owner = randomUUID();
  try {
    if (!await cache.setIfAbsentAuthoritative(key, { owner }, REMINDER_CLAIM_TTL_SECONDS)) return;
  } catch (err) {
    logger.warn({ ...context, err }, '[EventReminder] Claim unavailable');
    return;
  }

  const minutes = Math.round((event.occurrence_at.getTime() - now.getTime()) / 60_000);
  const eventQuery = new URLSearchParams({ server: event.server_id, event: event.id });
  const payload: PushPayload = {
    title: `🗓️ ${event.title}`,
    body: `Etkinlik ${minutes} dakika içinde başlıyor!`,
    icon: '/icons/icon-192.png',
    data: {
      type: 'event:reminder',
      eventId: event.id,
      serverId: event.server_id,
      channelId: event.channel_id ?? undefined,
      startsAt: event.occurrence_at.toISOString(),
      url: `/app?${eventQuery}`,
    },
  };
  try {
    await sendPushToUser(userId, payload, { retryWhenUndelivered: true });
  } catch (err) {
    // A retryable failure may release only the claim this dispatch acquired.
    try {
      await cache.delAuthoritativeIfField(key, 'owner', owner);
    } catch (releaseErr) {
      logger.warn({ ...context, err: releaseErr }, '[EventReminder] Claim release failed');
    }
    logger.warn({ ...context, err }, '[EventReminder] Push can be retried in the next poll');
  }
}

async function sendForOccurrence(event: EventReminderRow, windowMin: number, now: Date, deadline: number): Promise<void> {
  try {
    // Require a current channel in this server even for administrator recipients.
    if (event.channel_id && !await Channels.findByIdAndServer(event.channel_id, event.server_id)) return;
    let cursor: string | null = null;
    while (performance.now() < deadline) {
      const recipients = await ServerEvents.findAttendees(event.id, cursor, PAGE_SIZE);
      for (const { user_id } of recipients) {
        if (performance.now() >= deadline) return;
        await sendToRecipient(event, user_id, windowMin, now, deadline);
      }
      const lastRecipient = recipients[recipients.length - 1];
      if (recipients.length < PAGE_SIZE || !lastRecipient) return;
      cursor = lastRecipient.user_id;
    }
  } catch (err) {
    logger.warn({ err, eventId: event.id, windowMin }, '[EventReminder] Occurrence could not be scanned');
  }
}

export async function sendEventReminders(now = new Date()): Promise<void> {
  if (process.env.REDIS_URL && !isRedisAvailable()) {
    logger.warn('[EventReminder] Shared claims unavailable');
    return;
  }
  const deadline = performance.now() + POLL_BUDGET_MS;
  for (const windowMin of REMIND_WINDOWS_MIN) {
    const target = now.getTime() + windowMin * 60_000;
    const windowStart = new Date(target - RETROSPECTIVE_MS);
    const windowEnd = new Date(target + EARLY_TOLERANCE_MS);

    let cursor: string | undefined;
    try {
      while (performance.now() < deadline) {
        const events = await ServerEvents.findScheduledInWindow(windowStart, windowEnd, cursor, PAGE_SIZE);
        for (const event of events) {
          if (performance.now() >= deadline) break;
          await sendForOccurrence(event, windowMin, now, deadline);
        }
        const lastEvent = events[events.length - 1];
        if (events.length < PAGE_SIZE || !lastEvent) break;
        cursor = lastEvent.id;
      }
    } catch (err) {
      logger.error({ err, windowMin }, '[EventReminder] Reminder window query failed');
    }
    if (performance.now() >= deadline) {
      logger.warn({ windowMin, cursor }, '[EventReminder] Poll budget exhausted');
      return;
    }
  }
}

let reminderInterval: ReturnType<typeof setInterval> | null = null;
let reminderInitTimer: ReturnType<typeof setTimeout> | null = null;
let pollInFlight = false;

async function pollEventReminders(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    await sendEventReminders();
  } catch (err) {
    logger.error({ err }, '[EventReminder] Poll failed');
  } finally {
    pollInFlight = false;
  }
}

export function startEventReminderJob(): void {
  if (reminderInitTimer !== null || reminderInterval !== null) return;
  reminderInitTimer = setTimeout(() => {
    reminderInitTimer = null;
    void pollEventReminders();
    reminderInterval = setInterval(() => { void pollEventReminders(); }, 60_000);
    reminderInterval.unref?.();
  }, 15_000);
  reminderInitTimer.unref?.();
  logger.info('   ✅ Event Reminder Job (1m interval, windows: 5m + 15m)');
}

export function stopEventReminderJob(): void {
  if (reminderInitTimer !== null) {
    clearTimeout(reminderInitTimer);
    reminderInitTimer = null;
  }
  if (reminderInterval !== null) {
    clearInterval(reminderInterval);
    reminderInterval = null;
    logger.info('[EventReminder] Job durduruldu');
  }
}
