// D10-11-05 — a person's own calendar: the events of every community they are in, or only those they said they go to
// or are interested in, in one list and as one iCalendar file. Nothing is shown that the event page would not show
// them: a community they were banned from is left out, and so is an event in a channel they cannot see. Who else
// answered, and who made the event, are never part of it.
import express, { Request, Response } from 'express';
import { calendarHost, eventsToICalendar } from '../lib/icalendar';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { ServerEvents, type PersonalEventRow } from '../db/repositories/ServerEventRepository.js';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Channels, Members } from '../db/repositories';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';

const router = express.Router();

const DAY = 86_400_000;
/** The longest stretch one asks for at once, and how many events come back at most. */
export const CALENDAR_MAX_DAYS = 92;
export const CALENDAR_MAX_EVENTS = 300;

interface Window { from: Date; until: Date; mine: boolean }

/** From the query: `from` and `until` as ISO times (now and 31 days on when left out), `all=1` for every event. */
export function windowOf(query: Record<string, unknown>, now = new Date()): Window | null {
  const at = (raw: unknown, fallback: Date): Date | null => {
    if (raw === undefined || raw === '') return fallback;
    if (typeof raw !== 'string' || raw.length > 40) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const from = at(query.from, now);
  const until = from ? at(query.until, new Date(from.getTime() + 31 * DAY)) : null;
  if (!from || !until || until <= from || until.getTime() - from.getTime() > CALENDAR_MAX_DAYS * DAY) return null;
  const all = query.all;
  if (all !== undefined && all !== '0' && all !== '1') return null;
  return { from, until, mine: all !== '1' };
}

async function canSee(userId: string, serverId: string, channelId: string | null): Promise<boolean> {
  if (!channelId) return true;
  const channel = await Channels.findByIdAndServer(channelId, serverId);
  if (!channel) return false;
  const perms = await resolvePermissions(userId, serverId, channelId).catch(() => 0);
  return hasPermission(perms, PERMS.VIEW_CHANNELS);
}

/** The events of the person's calendar in `window`, in time order, each checked against what they may see. */
export async function calendarOf(userId: string, window: Window): Promise<PersonalEventRow[]> {
  const memberships = await Members.findByUser(userId) as Array<{ serverId?: unknown; banned?: unknown }>;
  const serverIds = [...new Set(memberships.filter((m) => m.banned !== true).map((m) => String(m.serverId ?? '')).filter(Boolean))];
  const rows = await ServerEvents.findForPerson(userId, serverIds, window.from, window.until, CALENDAR_MAX_EVENTS, window.mine);
  const seen = new Map<string, boolean>();
  const out: PersonalEventRow[] = [];
  for (const row of rows) {
    const key = `${row.server_id}\u0000${row.channel_id ?? ''}`;
    if (!seen.has(key)) seen.set(key, await canSee(userId, row.server_id, row.channel_id));
    if (seen.get(key)) out.push(row);
  }
  return out;
}

const shown = (row: PersonalEventRow) => ({
  id: row.id, serverId: row.server_id, serverName: row.server_name, channelId: row.channel_id, title: row.title,
  description: row.description, location: row.location, startsAt: row.starts_at, endsAt: row.ends_at,
  nextAt: row.next_occurrence_at, repeats: row.recurrence_freq ?? null, activity: row.activity ?? null, myRsvp: row.my_rsvp,
});

/**
 * @openapi
 * /account/calendar:
 *   get:
 *     tags: [ServerEvents]
 *     summary: The person's own calendar across their communities
 *     description: Events they said they go to or are interested in, or with all=1 every event of their communities, in channels they can see. The next occurrence of each between from and until (at most 92 days).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: from, in: query, required: false, schema: { type: string, format: date-time } }
 *       - { name: until, in: query, required: false, schema: { type: string, format: date-time } }
 *       - { name: all, in: query, required: false, schema: { type: string, enum: ['0', '1'] } }
 *     responses:
 *       200: { description: The events, in time order }
 *       400: { description: The stretch of time is not valid }
 *       401: { description: Not signed in }
 */
router.get('/', authMiddleware, limits.serverEvents(), async (req: Request, res: Response) => {
  const window = windowOf(req.query as Record<string, unknown>);
  if (!window) return res.status(400).json({ error: 'Invalid calendar window', code: 'CALENDAR_WINDOW' });
  const events = await calendarOf(castAuthed(req).user.id, window);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ from: window.from, until: window.until, mine: window.mine, events: events.map(shown), max: CALENDAR_MAX_EVENTS });
});

/**
 * @openapi
 * /account/calendar/ics:
 *   get:
 *     tags: [ServerEvents]
 *     summary: Download the person's own calendar as one iCalendar (.ics) file
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: from, in: query, required: false, schema: { type: string, format: date-time } }
 *       - { name: until, in: query, required: false, schema: { type: string, format: date-time } }
 *       - { name: all, in: query, required: false, schema: { type: string, enum: ['0', '1'] } }
 *     responses:
 *       200: { description: text/calendar body }
 *       400: { description: The stretch of time is not valid }
 *       401: { description: Not signed in }
 */
router.get('/ics', authMiddleware, limits.serverEvents(), async (req: Request, res: Response) => {
  const window = windowOf(req.query as Record<string, unknown>);
  if (!window) return res.status(400).json({ error: 'Invalid calendar window', code: 'CALENDAR_WINDOW' });
  const events = await calendarOf(castAuthed(req).user.id, window);
  const body = eventsToICalendar(events, { host: calendarHost(), now: new Date(), name: 'Bridge' });
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="bridge-calendar.ics"');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.send(body);
});

export default router;
