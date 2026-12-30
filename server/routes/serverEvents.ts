// server/routes/serverEvents.ts
// Sprint 95 — Sunucu Etkinlikleri (Guild Scheduled Events)
// Sprint 97 — db.query() → ServerEventRepository tam geçiş
// Sprint 105: OpenAPI annotations eklendi

/**
 * @openapi
 * /servers/{sid}/events:
 *   get:
 *     tags: [ServerEvents]
 *     summary: Sunucu etkinliklerini listele
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Etkinlik listesi }
 *   post:
 *     tags: [ServerEvents]
 *     summary: Yeni etkinlik oluştur
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, startTime, type]
 *             properties:
 *               title:       { type: string, maxLength: 100 }
 *               description: { type: string, maxLength: 1000 }
 *               startTime:   { type: string, format: date-time }
 *               endTime:     { type: string, format: date-time }
 *               type:        { type: string, enum: [voice, stage, external] }
 *               location:    { type: string }
 *               channelId:   { type: string }
 *               activity:    { type: string, nullable: true, enum: [watch-together, chess, draw-together], description: "Voice-channel activity (migration 105); requires a voice channelId. New schedules accept chess and draw-together; watch-together is a stored value only (400 ACTIVITY_NOT_AVAILABLE until a client can mount it)" }
 *     responses:
 *       201: { description: Etkinlik oluşturuldu }
 * /servers/{sid}/events/{eid}:
 *   get:
 *     tags: [ServerEvents]
 *     summary: Etkinlik detayı
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Etkinlik detayı }
 *       404: { description: Etkinlik bulunamadı }
 *   patch:
 *     tags: [ServerEvents]
 *     summary: Etkinliği güncelle
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Etkinlik güncellendi }
 *   delete:
 *     tags: [ServerEvents]
 *     summary: Etkinliği iptal et
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Etkinlik silindi }
 * /servers/{sid}/events/{eid}/rsvp:
 *   post:
 *     tags: [ServerEvents]
 *     summary: Etkinliğe katıl (RSVP)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: RSVP kaydedildi }
 *   delete:
 *     tags: [ServerEvents]
 *     summary: Etkinlik katılımını iptal et
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: RSVP iptal edildi }
 */
//
// Uç noktalar:
//   GET    /servers/:sid/events               — Etkinlik listesi (upcoming/past)
//   POST   /servers/:sid/events               — Etkinlik oluştur (admin/mod)
//   GET    /servers/:sid/events/:eid          — Tek etkinlik detayı + katılımcılar
//   PATCH  /servers/:sid/events/:eid          — Etkinlik güncelle
//   DELETE /servers/:sid/events/:eid          — Etkinlik sil
//   POST   /servers/:sid/events/:eid/rsvp     — RSVP: interested / going / not_going
//   DELETE /servers/:sid/events/:eid/rsvp     — RSVP iptal

import express, { Request, Response } from 'express';
import { calendarHost, eventToICalendar } from '../lib/icalendar';
import { IMPORT_MAX_BYTES, readCalendar, type Skipped } from '../lib/icalendarImport';
import { pool } from '../db/postgres/pool';
import { isRecurrence, occurrenceIndexAt, rowRecurrence, type Recurrence } from '../lib/eventRecurrence';
import { ACTIVITY_CHANNEL_TYPE, isSchedulableActivityId, parseScheduledActivity } from '../lib/scheduledActivities';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
const router = express.Router({ mergeParams: true });

import { ServerEvents, type EventWithCreatorRow } from '../db/repositories/ServerEventRepository.js';
import { authMiddleware}    from '../middleware/auth';
import { limits }                        from '../middleware/rateLimit';
import { validate, z }                   from '../middleware/validate';
import { Channels, Members, Social, Users }        from '../db/repositories';
import { isSafeUrl }                     from '../lib/security';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { parseBoundedPositiveIntQuery, parseNonNegativeSafeIntQuery } from '../lib/queryNumbers';

// ── Şemalar ───────────────────────────────────────────────────────────────────

const createEventSchema = z.object({
  title:       z.string().min(1).max(100),
  description: z.string().max(1000).optional(),
  location:    z.string().max(200).optional(),
  channelId:   z.string().min(1).optional(),
  startsAt:    z.string().datetime(),
  endsAt:      z.string().datetime().optional(),
  coverImage:  z.string()
    .refine(isSafeUrl, { message: 'coverImage must be a valid http/https URL' })
    .optional(),
});

/**
 * Migration 099: `recurrence` is validated here (the shared validator has no nullable/integer support).
 * undefined = not given, null = one-off, otherwise exactly { freq, count } with freq daily|weekly|monthly and
 * count 2..52; anything else is refused.
 */
function parseRecurrenceInput(raw: unknown): { ok: true; value: Recurrence | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => k !== 'freq' && k !== 'count')) return { ok: false };
  return isRecurrence(raw) ? { ok: true, value: { freq: raw.freq, count: raw.count } } : { ok: false };
}

const isDateTime = (value: string) => z.string().datetime().safeParse(value).success;

const updateEventSchema = createEventSchema.partial().extend({
  // Empty: the event has no end any longer.
  endsAt: z.string().refine((value) => value === '' || isDateTime(value), { message: 'Invalid datetime' }).optional(),
  status: z.enum(['scheduled', 'active', 'ended', 'cancelled']).optional(),
});

const rsvpSchema = z.object({
  status: z.enum(['interested', 'going', 'not_going']),
});

const inviteSchema = z.object({ username: z.string().min(1).max(64) });
const inviteResponseSchema = z.object({ status: z.enum(['accepted', 'declined']) });

// Migration 105: scheduled voice-channel activity.
const INVALID_ACTIVITY = { error: 'activity must be null or one of watch-together, chess, draw-together', code: 'INVALID_ACTIVITY' };
const ACTIVITY_NEEDS_VOICE_CHANNEL = { error: 'An event with an activity must be in a voice channel', code: 'ACTIVITY_NEEDS_VOICE_CHANNEL' };
// Valid stored value, but no client can join it yet (lib/scheduledActivities.ts SCHEDULABLE_ACTIVITY_IDS).
const ACTIVITY_NOT_AVAILABLE = { error: 'This activity cannot be scheduled yet', code: 'ACTIVITY_NOT_AVAILABLE' };
function isActivityChannel(channel: unknown): boolean {
  return Boolean(channel) && (channel as { type?: unknown }).type === ACTIVITY_CHANNEL_TYPE;
}

// ── İzin / görünürlük yardımcıları ──────────────────────────────────────────

async function canViewEventChannel(userId: string, serverId: string, channelId: string | null | undefined): Promise<boolean> {
  if (!channelId) return true;
  const channel = await Channels.findByIdAndServer(String(channelId), serverId);
  if (!channel) return false;
  const perms = await resolvePermissions(userId, serverId, String(channelId)).catch(() => 0);
  return hasPermission(perms, PERMS.VIEW_CHANNELS);
}

/**
 * Server-wide events are a server-management action.  Channel-bound events may
 * also be managed by a channel manager, but only while the actor can actually
 * see that channel.  This deliberately uses the canonical bitmask resolver;
 * legacy `member.permissions.MANAGE_EVENTS` is not an authorization owner.
 */
async function requireEventPerm(userId: string, serverId: string, channelId?: string | null): Promise<boolean> {
  const member = await Members.findOne(userId, serverId);
  if (!member) return false;
  const perms = await resolvePermissions(userId, serverId, channelId ?? null).catch(() => 0);
  if (!channelId) return hasPermission(perms, PERMS.MANAGE_SERVER);
  return hasPermission(perms, PERMS.VIEW_CHANNELS)
    && (hasPermission(perms, PERMS.MANAGE_CHANNELS) || hasPermission(perms, PERMS.MANAGE_SERVER));
}

function eventRoom(serverId: string, channelId?: string | null): string {
  return channelId ? `channel:${channelId}` : `server:${serverId}`;
}

async function visibleEventChannelIds(userId: string, serverId: string): Promise<string[]> {
  const ids = await ServerEvents.findReferencedChannelIds(serverId);
  const visible: string[] = [];
  for (const channelId of ids) {
    if (await canViewEventChannel(userId, serverId, channelId)) visible.push(channelId);
  }
  return visible;
}

// ── GET /servers/events/upcoming ──────────────────────────────────────────────
// X-P10-C permission-aware discovery: upcoming events from every community the caller belongs to, each filtered by
// exactly the same channel-visibility rule as that community's own event list. Nothing from a community the caller
// is not a member of; nothing bound to a channel the caller cannot see. Bounded: at most MAX_DISCOVERY_SERVERS
// memberships are scanned (the response says when more exist).
const MAX_DISCOVERY_SERVERS = 100;
/**
 * @openapi
 * /servers/events/upcoming:
 *   get:
 *     tags: [ServerEvents]
 *     summary: Upcoming events across the caller's own communities (visibility-filtered)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 50 } }
 *     responses:
 *       200: { description: "events (soonest first) and truncatedServers" }
 *       400: { description: Invalid limit }
 */
router.get(
  '/events/upcoming',
  authMiddleware,
  limits.serverEvents(),
  async (req: Request, res: Response) => {
    const u = castAuthed(req).user;
    const limit = parseBoundedPositiveIntQuery(req.query.limit, 20, 50);
    if (limit === null) return res.status(400).json({ error: 'limit must be a positive safe integer' });
    const memberships = (await Members.findByUser(u.id)) as Array<{ serverId?: unknown }>;
    const serverIds = [...new Set(memberships.map((m) => String(m.serverId ?? '')).filter(Boolean))];
    const scanned = serverIds.slice(0, MAX_DISCOVERY_SERVERS);
    const all: EventWithCreatorRow[] = [];
    for (const sid of scanned) {
      const visibleChannelIds = await visibleEventChannelIds(u.id, sid);
      const { events } = await ServerEvents.findByServer(sid, u.id, 'upcoming', limit, 0, visibleChannelIds);
      for (const e of events) all.push({ ...e, server_id: sid });
    }
    all.sort((a, b) => new Date(a.next_occurrence_at ?? a.starts_at).getTime()
      - new Date(b.next_occurrence_at ?? b.starts_at).getTime() || a.id.localeCompare(b.id));
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ events: all.slice(0, limit), truncatedServers: serverIds.length > scanned.length });
  },
);

// ── GET /servers/:sid/events ──────────────────────────────────────────────────

router.get(
  '/:sid/events',
  authMiddleware,
  limits.serverEvents(),
  async (req: Request, res: Response) => {
    const u      = castAuthed(req).user;
    const sid    = String(String(req.params.sid ?? '') ?? "");
    const member = await Members.findOne({ userId: u.id, serverId: sid });
    if (!member) return res.status(403).json({ error: 'Not a member' });

    const rawFilter = req.query.filter;
    if (rawFilter !== undefined && (typeof rawFilter !== 'string' || !['upcoming', 'past', 'all'].includes(rawFilter))) {
      return res.status(400).json({ error: 'filter must be upcoming | past | all' });
    }
    const filter = (rawFilter ?? 'upcoming') as 'upcoming' | 'past' | 'all';
    const limit  = parseBoundedPositiveIntQuery(req.query.limit, 20, 100);
    const offset = parseNonNegativeSafeIntQuery(req.query.offset, 0);
    if (limit === null || offset === null) {
      return res.status(400).json({ error: 'limit/offset must be safe non-negative integers' });
    }

    const visibleChannelIds = await visibleEventChannelIds(u.id, sid);
    const { events, total } = await ServerEvents.findByServer(sid, u.id, filter, limit, offset, visibleChannelIds);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ events, total, limit, offset });
  },
);

// ── POST /servers/:sid/events ─────────────────────────────────────────────────

router.post(
  '/:sid/events',
  authMiddleware,
  limits.write(),
  validate(createEventSchema),
  async (req: Request, res: Response) => {
    const u   = castAuthed(req).user;
    const sid = String(String(req.params.sid ?? '') ?? "");

    const { title, description, location, channelId, startsAt, endsAt, coverImage } =
      req.body as z.infer<typeof createEventSchema>;
    const parsedRecurrence = parseRecurrenceInput((req.body as { recurrence?: unknown }).recurrence);
    if (!parsedRecurrence.ok) return res.status(400).json({ error: 'recurrence must be null or { freq: daily|weekly|monthly, count: 2..52 }' });
    const recurrence = parsedRecurrence.value;
    const parsedActivity = parseScheduledActivity((req.body as { activity?: unknown }).activity);
    if (!parsedActivity.ok) return res.status(400).json(INVALID_ACTIVITY);
    const activity = parsedActivity.value ?? null;

    if (!(await requireEventPerm(u.id, sid, channelId ?? null))) {
      return res.status(403).json({ error: 'Event management permission required' });
    }

    if (coverImage !== undefined && !isSafeUrl(String(coverImage))) {
      return res.status(400).json({ error: 'coverImage must be a valid http/https URL' });
    }

    const startsDate = new Date(startsAt);
    const endsDate   = endsAt ? new Date(endsAt) : null;
    if (isNaN(startsDate.getTime())) return res.status(400).json({ error: 'Invalid startsAt' });
    if (endsDate && endsDate <= startsDate) {
      return res.status(400).json({ error: 'endsAt must be after startsAt' });
    }

    if (channelId) {
      const channel = await Channels.findByIdAndServer(String(channelId), sid);
      if (!channel) return res.status(400).json({ error: 'channelId does not belong to this server' });
      if (activity && !isActivityChannel(channel)) return res.status(400).json(ACTIVITY_NEEDS_VOICE_CHANNEL);
    } else if (activity) {
      return res.status(400).json(ACTIVITY_NEEDS_VOICE_CHANNEL);
    }
    if (activity && !isSchedulableActivityId(activity)) return res.status(400).json(ACTIVITY_NOT_AVAILABLE);

    const event = await ServerEvents.create({
      serverId:    sid,
      creatorId:   u.id,
      title,
      description: description ?? null,
      location:    location    ?? null,
      channelId:   channelId   ?? null,
      startsAt:    startsDate,
      endsAt:      endsDate,
      coverImage:  coverImage  ?? null,
      recurrenceFreq:  recurrence?.freq ?? null,
      recurrenceCount: recurrence?.count ?? null,
      activity,
    });

    req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:created', { event });
    return res.status(201).json({ event });
  },
);

// ── POST /servers/:sid/events/import ──────────────────────────────────────────
/**
 * @openapi
 * /servers/{sid}/events/import:
 *   post:
 *     tags: [ServerEvents]
 *     summary: Make events from an iCalendar file (D10-19-06)
 *     description: The title, description, place, times and a repetition Bridge has are read; attendees, organizers and alarms never. An event that is already here (same title and start), has ended or cannot be read whole is left out with its reason.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "created events and skipped ones with their reasons" }
 *       400: { description: Not a calendar, too large, or not a time zone }
 *       403: { description: Event management permission required }
 */
router.post(
  '/:sid/events/import',
  authMiddleware,
  limits.write(),
  async (req: Request, res: Response) => {
    const u = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { ics?: unknown; channelId?: unknown; timeZone?: unknown };
    const channelId = typeof body.channelId === 'string' && body.channelId ? body.channelId : null;
    if (!(await requireEventPerm(u.id, sid, channelId))) return res.status(403).json({ error: 'Event management permission required' });
    if (typeof body.ics !== 'string' || !body.ics.trim() || Buffer.byteLength(body.ics) > IMPORT_MAX_BYTES) {
      return res.status(400).json({ error: 'ics must be the text of a calendar file of at most 512 KiB', code: 'CALENDAR_INVALID' });
    }
    if (!/BEGIN:VCALENDAR/i.test(body.ics)) return res.status(400).json({ error: 'Not an iCalendar file', code: 'CALENDAR_INVALID' });
    const zone = typeof body.timeZone === 'string' && body.timeZone ? body.timeZone : 'UTC';
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { return res.status(400).json({ error: 'Unknown time zone', code: 'TIMEZONE_INVALID' }); }
    if (channelId && !await Channels.findByIdAndServer(channelId, sid)) return res.status(400).json({ error: 'channelId does not belong to this server' });

    const { events, skipped } = readCalendar(body.ics, zone);
    const made: unknown[] = [];
    const left: Skipped[] = [...skipped];
    for (const e of events) {
      // The same file again, or an event made here by hand: one with this title and start is already here.
      const { rows } = await pool.query('SELECT 1 FROM server_events WHERE server_id = $1 AND title = $2 AND starts_at = $3 LIMIT 1', [sid, e.title, e.startsAt]);
      if (rows.length) { left.push({ uid: e.uid, title: e.title, reason: 'ALREADY_HERE' }); continue; }
      const event = await ServerEvents.create({
        serverId: sid, creatorId: u.id, title: e.title, description: e.description, location: e.location, channelId,
        startsAt: e.startsAt, endsAt: e.endsAt, coverImage: null,
        recurrenceFreq: e.recurrence?.freq ?? null, recurrenceCount: e.recurrence?.count ?? null, activity: null,
      });
      req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:created', { event });
      made.push(event);
    }
    return res.json({ created: made.length, events: made, skipped: left });
  },
);

// ── GET /servers/:sid/events/:eid ─────────────────────────────────────────────

router.get(
  '/:sid/events/:eid',
  authMiddleware,
  limits.serverEvents(),
  async (req: Request, res: Response) => {
    const u            = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
  const eid = String(req.params.eid ?? '');

    const member = await Members.findOne({ userId: u.id, serverId: sid });
    if (!member) return res.status(403).json({ error: 'Not a member' });

    const event = await ServerEvents.findOne(eid, sid);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!(await canViewEventChannel(u.id, sid, event.channel_id))) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const [rsvps, myRsvp] = await Promise.all([
      ServerEvents.findRsvpList(eid),
      ServerEvents.findMyRsvp(eid, u.id),
    ]);

    return res.json({ event, rsvps, myRsvp });
  },
);

// ── GET /servers/:sid/events/:eid/ics ─────────────────────────────────────────
// X-P10-C: iCalendar export for the member's own calendar. Same membership and channel-visibility rules as the
// event detail; only fields the member already sees (no attendees, no creator).
/**
 * @openapi
 * /servers/{sid}/events/{eid}/ics:
 *   get:
 *     tags: [ServerEvents]
 *     summary: Download one event as an iCalendar (.ics) file
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: text/calendar body }
 *       403: { description: Not a member }
 *       404: { description: Event not found or not visible }
 */
router.get(
  '/:sid/events/:eid/ics',
  authMiddleware,
  limits.serverEvents(),
  async (req: Request, res: Response) => {
    const u = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
    const eid = String(req.params.eid ?? '');
    const member = await Members.findOne({ userId: u.id, serverId: sid });
    if (!member) return res.status(403).json({ error: 'Not a member' });
    const event = await ServerEvents.findOne(eid, sid);
    if (!event || !(await canViewEventChannel(u.id, sid, event.channel_id))) {
      return res.status(404).json({ error: 'Event not found' });
    }
    const body = eventToICalendar(event, { host: calendarHost(), now: new Date() });
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="event.ics"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(body);
  },
);

// ── PATCH /servers/:sid/events/:eid ──────────────────────────────────────────

router.patch(
  '/:sid/events/:eid',
  authMiddleware,
  limits.write(),
  validate(updateEventSchema),
  async (req: Request, res: Response) => {
    const u            = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
  const eid = String(req.params.eid ?? '');

    const existing = await ServerEvents.findOne(eid, sid);
    if (!existing) return res.status(404).json({ error: 'Event not found' });
    if (!(await requireEventPerm(u.id, sid, existing.channel_id))) {
      return res.status(403).json({ error: 'Event management permission required' });
    }

    const patchBody = req.body as Record<string, string>;
    const parsedPatchActivity = parseScheduledActivity((req.body as { activity?: unknown }).activity);
    if (!parsedPatchActivity.ok) return res.status(400).json(INVALID_ACTIVITY);
    let targetChannel: unknown = null;
    if (patchBody.channelId) {
      const channel = await Channels.findByIdAndServer(String(patchBody.channelId), sid);
      if (!channel) return res.status(400).json({ error: 'channelId does not belong to this server' });
      targetChannel = channel;
      if (!(await requireEventPerm(u.id, sid, String(patchBody.channelId)))) {
        return res.status(403).json({ error: 'Event management permission required for target channel' });
      }
    }

    // Partial updates must preserve the same temporal invariant as CREATE.
    // Validate against the resulting event, not merely against fields present
    // in the patch (e.g. moving startsAt beyond an existing endsAt).
    const nextStart = patchBody.startsAt !== undefined
      ? new Date(patchBody.startsAt)
      : new Date(existing.starts_at);
    const nextEnd = patchBody.endsAt !== undefined
      ? (patchBody.endsAt ? new Date(patchBody.endsAt) : null)
      : (existing.ends_at ? new Date(existing.ends_at) : null);
    if (!Number.isFinite(nextStart.getTime()) || (nextEnd && !Number.isFinite(nextEnd.getTime()))) {
      return res.status(400).json({ error: 'Invalid event date' });
    }
    if (nextEnd && nextEnd <= nextStart) {
      return res.status(400).json({ error: 'endsAt must be after startsAt' });
    }

    // The resulting event must still be in a voice channel when it names an activity.
    const editsActivityChannel = parsedPatchActivity.value !== undefined || patchBody.channelId !== undefined;
    const nextActivity = parsedPatchActivity.value !== undefined ? parsedPatchActivity.value : (existing.activity ?? null);
    if (nextActivity && editsActivityChannel) {
      const nextChannelId = patchBody.channelId ? String(patchBody.channelId) : existing.channel_id;
      const channel = targetChannel ?? (nextChannelId ? await Channels.findByIdAndServer(nextChannelId, sid) : null);
      if (!isActivityChannel(channel)) return res.status(400).json(ACTIVITY_NEEDS_VOICE_CHANNEL);
    }
    // Only SETTING an activity is limited; a stored one an edit leaves alone stays as it is.
    if (parsedPatchActivity.value && !isSchedulableActivityId(parsedPatchActivity.value)) {
      return res.status(400).json(ACTIVITY_NOT_AVAILABLE);
    }

    const canonicalPatch: Record<string, unknown> = { ...patchBody };
    // recurrence is one value in the API and two columns in storage; null clears it. Both columns are always
    // written together so the CHECK (both null or both valid) can never be violated by a partial patch.
    delete canonicalPatch.recurrence;
    // The validator passes unknown keys through. The storage-level keys below are written ONLY from validated input
    // (recurrence) or by the occurrence endpoint; a body must not set them directly (it bypassed parseRecurrenceInput
    // and reached the CHECK as a 500).
    delete canonicalPatch.recurrenceFreq;
    delete canonicalPatch.recurrenceCount;
    delete canonicalPatch.recurrenceSkips;
    delete canonicalPatch.activity;
    if (parsedPatchActivity.value !== undefined) canonicalPatch.activity = parsedPatchActivity.value;
    const parsedPatchRecurrence = parseRecurrenceInput((req.body as { recurrence?: unknown }).recurrence);
    if (!parsedPatchRecurrence.ok) return res.status(400).json({ error: 'recurrence must be null or { freq: daily|weekly|monthly, count: 2..52 }' });
    const patchRecurrence = parsedPatchRecurrence.value;
    if (patchRecurrence !== undefined) {
      canonicalPatch.recurrenceFreq = patchRecurrence?.freq ?? null;
      canonicalPatch.recurrenceCount = patchRecurrence?.count ?? null;
    }
    if (patchBody.startsAt !== undefined) canonicalPatch.startsAt = nextStart;
    if (patchBody.endsAt !== undefined) canonicalPatch.endsAt = nextEnd;
    // Cancelled occurrences are stored by index. A new start or rule would make an index name another date, so
    // any schedule change restores every occurrence (migration 101).
    const scheduleChanged = patchRecurrence !== undefined
      || (patchBody.startsAt !== undefined && nextStart.getTime() !== new Date(existing.starts_at).getTime());
    if (scheduleChanged && existing.recurrence_skips) canonicalPatch.recurrenceSkips = null;

    const updated = editsActivityChannel
      ? await ServerEvents.update(eid, sid, canonicalPatch, { channelId: existing.channel_id, activity: existing.activity ?? null })
      : await ServerEvents.update(eid, sid, canonicalPatch);
    if (!updated) {
      if (editsActivityChannel) {
        return res.status(409).json({ error: 'The event changed. Reload it before retrying.', code: 'EVENT_EDIT_CONFLICT' });
      }
      return res.status(400).json({ error: 'No fields to update' });
    }

    const io = req.app.get('io');
    const oldRoom = eventRoom(sid, existing.channel_id);
    const newRoom = eventRoom(sid, updated.channel_id);
    if (oldRoom !== newRoom) io?.to(oldRoom).emit('server:event:deleted', { eventId: eid });
    io?.to(newRoom).emit('server:event:updated', { event: updated });
    return res.json({ event: updated });
  },
);

// ── PUT /servers/:sid/events/:eid/occurrences ────────────────────────────────
// X-P10-C (migration 101): cancel or restore ONE occurrence of a recurring event. The client names the occurrence by
// the start it shows; the server maps it to an index with the same arithmetic it uses everywhere. Same permission as
// editing the event. At least one occurrence always remains. Reminders follow automatically: the occurrence leaves
// the reminder query and updated_at changes, so reminders already queued for it are dropped.
const occurrenceSchema = z.object({ at: z.string().min(1).max(40), cancelled: z.boolean() });
/**
 * @openapi
 * /servers/{sid}/events/{eid}/occurrences:
 *   put:
 *     tags: [ServerEvents]
 *     summary: Cancel or restore one occurrence of a recurring event (event managers)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [at, cancelled]
 *             properties:
 *               at: { type: string, format: date-time, description: "Start of the occurrence as shown" }
 *               cancelled: { type: boolean }
 *     responses:
 *       200: { description: The updated event (recurrence_skips lists cancelled indexes) }
 *       400: { description: "Not recurring (NOT_RECURRING) or not an occurrence (NOT_AN_OCCURRENCE)" }
 *       403: { description: Event management permission required }
 *       404: { description: Event not found or not visible }
 *       409: { description: "Last remaining occurrence (LAST_OCCURRENCE), event changed (EVENT_CHANGED) or not scheduled" }
 */

router.put(
  '/:sid/events/:eid/occurrences',
  authMiddleware,
  limits.write(),
  validate(occurrenceSchema),
  async (req: Request, res: Response) => {
    const u = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
    const eid = String(req.params.eid ?? '');
    const { at, cancelled } = req.body as { at: string; cancelled: boolean };

    const existing = await ServerEvents.findOne(eid, sid);
    if (!existing || !(await canViewEventChannel(u.id, sid, existing.channel_id))) {
      return res.status(404).json({ error: 'Event not found' });
    }
    if (!(await requireEventPerm(u.id, sid, existing.channel_id))) {
      return res.status(403).json({ error: 'Event management permission required' });
    }
    const rec = rowRecurrence(existing);
    if (!rec) return res.status(400).json({ error: 'Only a recurring event has occurrences', code: 'NOT_RECURRING' });
    if (existing.status !== 'scheduled') return res.status(409).json({ error: 'Event is not scheduled', code: 'EVENT_NOT_SCHEDULED' });
    const when = new Date(at);
    const start = new Date(existing.starts_at);
    const index = Number.isFinite(when.getTime()) ? occurrenceIndexAt(start, rec, when) : null;
    if (index === null) return res.status(400).json({ error: 'at is not an occurrence of this event', code: 'NOT_AN_OCCURRENCE' });

    const result = await ServerEvents.setOccurrenceCancelled(eid, sid, index, cancelled, { startsAt: start, freq: rec.freq, count: rec.count });
    if (result === 'last') return res.status(409).json({ error: 'At least one occurrence must remain', code: 'LAST_OCCURRENCE' });
    if (result === 'stale') return res.status(409).json({ error: 'The event changed; reload and try again', code: 'EVENT_CHANGED' });

    req.app.get('io')?.to(eventRoom(sid, result.channel_id)).emit('server:event:updated', { event: result });
    return res.json({ event: result });
  },
);

// ── DELETE /servers/:sid/events/:eid ─────────────────────────────────────────

router.delete(
  '/:sid/events/:eid',
  authMiddleware,
  limits.write(),
  async (req: Request, res: Response) => {
    const u            = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
  const eid = String(req.params.eid ?? '');

    const event = await ServerEvents.findOne(eid, sid);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!(await requireEventPerm(u.id, sid, event.channel_id))) {
      return res.status(403).json({ error: 'Event management permission required' });
    }

    await ServerEvents.delete(eid, sid);
    req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:deleted', { eventId: eid });
    return res.json({ ok: true });
  },
);

// ── POST /servers/:sid/events/:eid/rsvp ──────────────────────────────────────

router.post(
  '/:sid/events/:eid/rsvp',
  authMiddleware,
  limits.write(),
  validate(rsvpSchema),
  async (req: Request, res: Response) => {
    const u            = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
  const eid = String(req.params.eid ?? '');
    const { status }   = req.body as { status: 'interested' | 'going' | 'not_going' };
    if (!['interested', 'going', 'not_going'].includes(status)) {
      return res.status(400).json({ error: 'Invalid RSVP status' });
    }

    const member = await Members.findOne({ userId: u.id, serverId: sid });
    if (!member) return res.status(403).json({ error: 'Not a member' });

    const event = await ServerEvents.findOne(eid, sid);
    if (!event || !(await canViewEventChannel(u.id, sid, event.channel_id))) {
      return res.status(404).json({ error: 'Event not found' });
    }

    await ServerEvents.upsertRsvp(eid, u.id, status);
    const count = await ServerEvents.countAttendees(eid);

    req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:rsvp', {
      eventId: eid, userId: u.id, status, count,
    });
    return res.json({ ok: true, status });
  },
);

// ── DELETE /servers/:sid/events/:eid/rsvp ────────────────────────────────────

router.delete(
  '/:sid/events/:eid/rsvp',
  authMiddleware,
  limits.write(),
  async (req: Request, res: Response) => {
    const u            = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
  const eid = String(req.params.eid ?? '');

    const member = await Members.findOne({ userId: u.id, serverId: sid });
    if (!member) return res.status(403).json({ error: 'Not a member' });
    const event = await ServerEvents.findOne(eid, sid);
    if (!event || !(await canViewEventChannel(u.id, sid, event.channel_id))) {
      return res.status(404).json({ error: 'Event not found' });
    }

    await ServerEvents.deleteRsvp(eid, u.id);
    req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:rsvp', {
      eventId: eid, userId: u.id, status: null,
    });
    return res.json({ ok: true });
  },
);

/**
 * @openapi
 * /servers/{sid}/events/{eid}/invitations:
 *   post:
 *     tags: [ServerEvents]
 *     summary: Invite a visible member of this community to an event
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [username], properties: { username: { type: string, maxLength: 64 } } }
 *     responses:
 *       201: { description: Invitation created }
 *       200: { description: Existing invitation left intact }
 *       404: { description: Event or recipient unavailable }
 */
router.post(
  '/:sid/events/:eid/invitations', authMiddleware, limits.write(), validate(inviteSchema),
  async (req: Request, res: Response) => {
    const actor = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
    const eid = String(req.params.eid ?? '');
    const unavailable = () => res.status(404).json({ error: 'Event or recipient unavailable' });
    if (!await Members.findOne(actor.id, sid)) return unavailable();
    const event = await ServerEvents.findOne(eid, sid);
    if (!event || !await requireEventPerm(actor.id, sid, event.channel_id)) return unavailable();
    const username = (req.body as { username: string }).username.trim();
    if (!username) return res.status(400).json({ error: 'Recipient username required' });
    const user = await Users.findByUsername(username);
    if (!user || user._id === actor.id || !await Members.findOne(user._id, sid) ||
        !await canViewEventChannel(user._id, sid, event.channel_id)) return unavailable();
    if (await Social.findBlock(actor.id, user._id) || await Social.findBlock(user._id, actor.id)) return unavailable();

    const outcome = await ServerEvents.invite(event, user._id);
    if (outcome === 'unavailable') return unavailable();
    if (outcome === 'created') req.app.get('io')?.to(`user:${user._id}`).emit('server:event:invitation');
    return res.status(outcome === 'created' ? 201 : 200).json({ created: outcome === 'created' });
  },
);

/**
 * @openapi
 * /servers/{sid}/events/{eid}/invitations/me:
 *   patch:
 *     tags: [ServerEvents]
 *     summary: Accept or decline the caller's pending event invitation
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: eid, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [status], properties: { status: { type: string, enum: [accepted, declined] } } }
 *     responses:
 *       200: { description: Invitation response and RSVP saved }
 *       404: { description: Pending invitation unavailable }
 */
router.patch(
  '/:sid/events/:eid/invitations/me', authMiddleware, limits.write(), validate(inviteResponseSchema),
  async (req: Request, res: Response) => {
    const user = castAuthed(req).user;
    const sid = String(req.params.sid ?? '');
    const eid = String(req.params.eid ?? '');
    const unavailable = () => res.status(404).json({ error: 'Pending invitation unavailable' });
    if (!await Members.findOne(user.id, sid)) return unavailable();
    const event = await ServerEvents.findOne(eid, sid);
    if (!event || !await canViewEventChannel(user.id, sid, event.channel_id)) return unavailable();
    const { status } = req.body as { status: 'accepted' | 'declined' };
    if (!await ServerEvents.respondToInvite(event, user.id, status)) return unavailable();
    const count = await ServerEvents.countAttendees(eid);
    req.app.get('io')?.to(eventRoom(sid, event.channel_id)).emit('server:event:rsvp', {
      eventId: eid, userId: user.id, status: status === 'accepted' ? 'going' : 'not_going', count,
    });
    return res.json({ ok: true, status });
  },
);

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
