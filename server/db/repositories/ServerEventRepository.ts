// server/db/repositories/ServerEventRepository.ts
// Sprint 96 — server_events + server_event_rsvp repository katmanı.
// Sprint 97 — serverEvents route db.query() çağrıları bu repository'e taşındı.
//
// Tüm server_events / server_event_rsvp DB erişimi tek noktada toplanır.
// eventReminders job ve serverEvents route bu sınıfı kullanır.

import { pool } from '../postgres/pool';
import { LAST_OCCURRENCE_SQL, occurrenceStartSql, skippedSql } from '../../lib/eventRecurrence';
import type { ScheduledActivityId } from '../../lib/scheduledActivities';

// ── Tip tanımları ─────────────────────────────────────────────────────────────

export interface EventRow {
  id:          string;
  server_id:   string;
  creator_id:  string | null;
  title:       string;
  description: string | null;
  location:    string | null;
  channel_id:  string | null;
  starts_at:   Date;
  ends_at:     Date | null;
  status:      'scheduled' | 'active' | 'ended' | 'cancelled';
  cover_image: string | null;
  created_at:  Date;
  updated_at:  Date;
  /** Migration 099: both null = one-off event. */
  recurrence_freq?:  'daily' | 'weekly' | 'monthly' | null;
  recurrence_count?: number | null;
  /** Migration 101: 0-based indexes of cancelled occurrences, NULL when none. */
  recurrence_skips?: number[] | null;
  /** Migration 105: voice-channel activity the event is for, NULL for none. */
  activity?: ScheduledActivityId | null;
}

export interface EventWithCreatorRow extends EventRow {
  creator_username:     string | null;
  creator_display_name: string | null;
  creator_avatar:       string | null;
  rsvp_count?:          string; // COUNT() → string
  my_rsvp?:             string | null;
  next_occurrence_at?:  Date | null;
  server_name?:         string;
  my_invitation?:       EventInvitationStatus | null;
}

export interface DiscoverableEventRow extends Pick<EventRow,
  'id' | 'server_id' | 'channel_id' | 'title' | 'description' | 'starts_at' | 'ends_at' | 'status' | 'cover_image'
  | 'recurrence_freq' | 'recurrence_count' | 'activity'> {
  next_occurrence_at: Date;
  rsvp_count: number;
}

/** D10-11-05: an event in a person's own calendar, with the community it is in and what they answered. */
export interface PersonalEventRow extends Pick<EventRow,
  'id' | 'server_id' | 'channel_id' | 'title' | 'description' | 'location' | 'starts_at' | 'ends_at' | 'status'
  | 'updated_at' | 'recurrence_freq' | 'recurrence_count' | 'recurrence_skips' | 'activity'> {
  server_name: string;
  next_occurrence_at: Date;
  my_rsvp: string | null;
}

export type EventInvitationStatus = 'pending' | 'accepted' | 'declined';
type InvitationEvent = Pick<EventRow, 'id' | 'server_id' | 'channel_id'>;

export interface EventReminderRow extends Pick<EventRow, 'id' | 'server_id' | 'title' | 'starts_at' | 'channel_id'> {
  occurrence_at: Date;
  revision: string;
}

export interface RsvpRow {
  user_id: string;
}

export interface RsvpDetailRow {
  status:       string;
  created_at:   Date;
  user_id:      string;
  username:     string;
  display_name: string | null;
  avatar:       string | null;
}

export interface CreateEventInput {
  serverId:    string;
  creatorId:   string;
  title:       string;
  description: string | null;
  location:    string | null;
  channelId:   string | null;
  startsAt:    Date;
  endsAt:      Date | null;
  coverImage:  string | null;
  recurrenceFreq?:  'daily' | 'weekly' | 'monthly' | null;
  recurrenceCount?: number | null;
  activity?: ScheduledActivityId | null;
}

export type EventStatus = 'scheduled' | 'active' | 'ended' | 'cancelled';

function assertSafePage(limit: number, offset: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('event limit must be a safe integer between 1 and 100');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('event offset must be a non-negative safe integer');
  }
}

function assertValidWindow(windowStart: Date, windowEnd: Date, afterId: string | undefined, limit: number): void {
  if (!(windowStart instanceof Date) || !Number.isFinite(windowStart.getTime())
      || !(windowEnd instanceof Date) || !Number.isFinite(windowEnd.getTime())) {
    throw new TypeError('event reminder window must contain valid Date values');
  }
  if (windowEnd < windowStart) throw new RangeError('event reminder windowEnd must not precede windowStart');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new RangeError('event reminder limit must be a safe integer between 1 and 1000');
  }
  if (afterId !== undefined && (typeof afterId !== 'string' || afterId.trim().length === 0)) {
    throw new TypeError('event reminder cursor must be a non-empty string');
  }
}

// ── Repository ────────────────────────────────────────────────────────────────

class ServerEventRepository {
  // ── LIST ───────────────────────────────────────────────────────────────────

  /**
   * Sunucudaki etkinlikleri filtre + sayfalama ile döner.
   * @param filter  'upcoming' | 'past' | 'all'
   */
  async findByServer(
    serverId: string,
    userId:   string,
    filter:   'upcoming' | 'past' | 'all',
    limit:    number,
    offset:   number,
    visibleChannelIds: string[] = [],
  ): Promise<{ events: EventWithCreatorRow[]; total: number }> {
    if (!['upcoming', 'past', 'all'].includes(filter)) throw new TypeError('invalid event filter');
    assertSafePage(limit, offset);
    // Sprint 98: Sabit $1-$7 indeks — whereExtra dinamik parametre kırılganlığı giderildi.
    // Filter durumu null/not-null ile yönetiliyor; PostgreSQL $N::timestamptz IS NULL
    // short-circuit ile verimli çalışır.
    const now = new Date();
    const filterStart = filter === 'upcoming' ? now : null;
    const filterEnd   = filter === 'past'     ? now : null;

    const countRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM server_events e
        WHERE e.server_id = $1
          AND e.status    != $2
          AND ($3::timestamptz IS NULL OR ${LAST_OCCURRENCE_SQL} >= $3)
          AND ($4::timestamptz IS NULL OR ${LAST_OCCURRENCE_SQL} <  $4)
          AND (e.channel_id IS NULL OR e.channel_id = ANY($5::text[]))`,
      [serverId, 'cancelled', filterStart, filterEnd, visibleChannelIds],
    );
    const total = parseInt(countRes.rows[0]?.count ?? '0', 10);

    const eventsRes = await pool.query<EventWithCreatorRow>(
      `SELECT e.*,
              s.name AS server_name,
              CASE WHEN $3::timestamptz IS NULL THEN NULL
                   WHEN e.starts_at >= $3 AND NOT ${skippedSql('0')} THEN e.starts_at
                   ELSE (SELECT ${occurrenceStartSql('g.n')}
                           FROM generate_series(1, e.recurrence_count - 1) AS g(n)
                          WHERE ${occurrenceStartSql('g.n')} >= $3 AND NOT ${skippedSql('g.n')}
                          ORDER BY g.n LIMIT 1)
              END AS next_occurrence_at,
              u.username     AS creator_username,
              u."displayName" AS creator_display_name,
              u."avatarUrl"   AS creator_avatar,
              (SELECT COUNT(*)
                 FROM server_event_rsvp r
                WHERE r.event_id = e.id
                  AND r.status IN ('going','interested')) AS rsvp_count,
              (SELECT r2.status
                 FROM server_event_rsvp r2
                WHERE r2.event_id = e.id AND r2.user_id = $5) AS my_rsvp,
              (SELECT i.status FROM server_event_invitations i
                WHERE i.event_id = e.id AND i.user_id = $5
                  AND e.status = 'scheduled' AND ${LAST_OCCURRENCE_SQL} >= NOW()) AS my_invitation
         FROM server_events e
         JOIN servers s ON s._id = e.server_id
         LEFT JOIN users u ON u._id = e.creator_id
        WHERE e.server_id = $1
          AND e.status    != $2
          AND ($3::timestamptz IS NULL OR ${LAST_OCCURRENCE_SQL} >= $3)
          AND ($4::timestamptz IS NULL OR ${LAST_OCCURRENCE_SQL} <  $4)
          AND (e.channel_id IS NULL OR e.channel_id = ANY($8::text[]))
        ORDER BY next_occurrence_at ASC, CASE WHEN $3::timestamptz IS NULL THEN e.starts_at END ASC, e.id ASC
        LIMIT $6 OFFSET $7`,
      [serverId, 'cancelled', filterStart, filterEnd, userId, limit, offset, visibleChannelIds],
    );

    return { events: eventsRes.rows, total };
  }

  /**
   * D10-14-02: the next occurrences, between `from` and `until`, of events in the given communities (which the route
   * has already checked are listed in Discover). Cancelled events and cancelled occurrences are left out. The route
   * then keeps only events that are for the whole community or for a channel everyone in it can see.
   */
  async findDiscoverable(serverIds: string[], from: Date, until: Date, limit: number): Promise<DiscoverableEventRow[]> {
    if (!serverIds.length) return [];
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('invalid discovery limit');
    const { rows } = await pool.query<DiscoverableEventRow>(
      `SELECT * FROM (
         SELECT e.id, e.server_id, e.channel_id, e.title, e.description, e.starts_at, e.ends_at, e.status,
                e.cover_image, e.recurrence_freq, e.recurrence_count, e.activity,
                CASE WHEN e.starts_at >= $2 AND NOT ${skippedSql('0')} THEN e.starts_at
                     ELSE (SELECT ${occurrenceStartSql('g.n')}
                             FROM generate_series(1, e.recurrence_count - 1) AS g(n)
                            WHERE ${occurrenceStartSql('g.n')} >= $2 AND NOT ${skippedSql('g.n')}
                            ORDER BY g.n LIMIT 1)
                END AS next_occurrence_at,
                (SELECT COUNT(*) FROM server_event_rsvp r
                  WHERE r.event_id = e.id AND r.status IN ('going','interested'))::int AS rsvp_count
           FROM server_events e
          WHERE e.server_id = ANY($1::text[])
            AND e.status <> 'cancelled'
            AND ${LAST_OCCURRENCE_SQL} >= $2
            AND e.starts_at <= $3
       ) d
       WHERE d.next_occurrence_at IS NOT NULL AND d.next_occurrence_at <= $3
       ORDER BY d.next_occurrence_at ASC, d.id ASC
       LIMIT $4`,
      [serverIds, from, until, limit],
    );
    return rows;
  }

  /**
   * D10-11-05: a person's own calendar. The next occurrence, between `from` and `until`, of each event in the
   * communities given (the route passes only those the person is a member of and not banned from). With `mine`, only
   * events they said they go to or are interested in (an accepted invitation is such an answer). Cancelled events and
   * occurrences are left out. The route then drops events in channels the person cannot see.
   */
  async findForPerson(userId: string, serverIds: string[], from: Date, until: Date, limit: number, mine: boolean): Promise<PersonalEventRow[]> {
    if (!serverIds.length) return [];
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('invalid calendar limit');
    const { rows } = await pool.query<PersonalEventRow>(
      `SELECT * FROM (
         SELECT e.id, e.server_id, e.channel_id, e.title, e.description, e.location, e.starts_at, e.ends_at, e.status,
                e.updated_at, e.recurrence_freq, e.recurrence_count, e.recurrence_skips, e.activity, s.name AS server_name,
                CASE WHEN e.starts_at >= $3 AND NOT ${skippedSql('0')} THEN e.starts_at
                     ELSE (SELECT ${occurrenceStartSql('g.n')}
                             FROM generate_series(1, e.recurrence_count - 1) AS g(n)
                            WHERE ${occurrenceStartSql('g.n')} >= $3 AND NOT ${skippedSql('g.n')}
                            ORDER BY g.n LIMIT 1)
                END AS next_occurrence_at,
                (SELECT r.status FROM server_event_rsvp r WHERE r.event_id = e.id AND r.user_id = $1) AS my_rsvp
           FROM server_events e
           JOIN servers s ON s._id = e.server_id
          WHERE e.server_id = ANY($2::text[])
            AND e.status <> 'cancelled'
            AND ${LAST_OCCURRENCE_SQL} >= $3
            AND e.starts_at <= $4
       ) d
       WHERE d.next_occurrence_at IS NOT NULL AND d.next_occurrence_at <= $4
         AND ($6::boolean = FALSE OR d.my_rsvp IN ('going', 'interested'))
       ORDER BY d.next_occurrence_at ASC, d.id ASC
       LIMIT $5`,
      [userId, serverIds, from, until, limit, mine],
    );
    return rows;
  }

  /**
   * Only channel ids actually referenced by events in this server.  The route
   * resolves VIEW_CHANNELS for this bounded set before asking PostgreSQL to
   * paginate/rank events, so private events never enter the result window.
   */
  async findReferencedChannelIds(serverId: string): Promise<string[]> {
    const res = await pool.query<{ channel_id: string }>(
      `SELECT DISTINCT channel_id
         FROM server_events
        WHERE server_id = $1 AND channel_id IS NOT NULL`,
      [serverId],
    );
    return res.rows.map(row => String(row.channel_id)).filter(Boolean);
  }

  // ── FIND ONE ───────────────────────────────────────────────────────────────

  /**
   * Tek etkinlik — creator bilgileriyle birlikte.
   */
  async findOne(eventId: string, serverId: string): Promise<EventWithCreatorRow | null> {
    const res = await pool.query<EventWithCreatorRow>(
      `SELECT e.*,
              u.username     AS creator_username,
              u."displayName" AS creator_display_name,
              u."avatarUrl"   AS creator_avatar
         FROM server_events e
         LEFT JOIN users u ON u._id = e.creator_id
        WHERE e.id = $1 AND e.server_id = $2`,
      [eventId, serverId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Etkinlik var mı kontrol (sadece id gerektiğinde).
   */
  async exists(eventId: string, serverId: string): Promise<boolean> {
    const res = await pool.query<{ id: string }>(
      'SELECT id FROM server_events WHERE id=$1 AND server_id=$2',
      [eventId, serverId],
    );
    return res.rows.length > 0;
  }

  // ── RSVP ──────────────────────────────────────────────────────────────────

  /**
   * Etkinliğin RSVP listesi — kullanıcı detaylarıyla (max 50).
   */
  async findRsvpList(eventId: string): Promise<RsvpDetailRow[]> {
    const res = await pool.query<RsvpDetailRow>(
      `SELECT r.status, r.created_at,
              u._id AS user_id, u.username, u."displayName" AS display_name, u."avatarUrl" AS avatar
         FROM server_event_rsvp r
         JOIN users u ON u._id = r.user_id
        WHERE r.event_id = $1
        ORDER BY r.created_at ASC
        LIMIT 50`,
      [eventId],
    );
    return res.rows;
  }

  /**
   * Tek kullanıcının RSVP durumu.
   */
  async findMyRsvp(eventId: string, userId: string): Promise<string | null> {
    const res = await pool.query<{ status: string }>(
      'SELECT status FROM server_event_rsvp WHERE event_id=$1 AND user_id=$2',
      [eventId, userId],
    );
    return res.rows[0]?.status ?? null;
  }

  /**
   * RSVP upsert.
   */
  async upsertRsvp(eventId: string, userId: string, status: string): Promise<void> {
    await pool.query(
      `INSERT INTO server_event_rsvp (event_id, user_id, status)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id, user_id) DO UPDATE SET status=$3, updated_at=NOW()`,
      [eventId, userId, status],
    );
  }

  /**
   * RSVP sil.
   */
  async deleteRsvp(eventId: string, userId: string): Promise<void> {
    await pool.query(
      'DELETE FROM server_event_rsvp WHERE event_id=$1 AND user_id=$2',
      [eventId, userId],
    );
  }

  async invite(event: InvitationEvent, userId: string): Promise<'created' | 'exists' | 'unavailable'> {
    const { rows: [result] } = await pool.query<{ eligible: boolean; created: boolean }>(
      `WITH eligible AS (
         SELECT e.id, m."userId" FROM server_events e JOIN members m ON m."serverId" = e.server_id
          WHERE e.id = $1 AND e.server_id = $2 AND e.channel_id IS NOT DISTINCT FROM $3::text
            AND m."userId" = $4 AND m.banned = FALSE
            AND e.status = 'scheduled' AND ${LAST_OCCURRENCE_SQL} >= NOW()
       ), created AS (
         INSERT INTO server_event_invitations (event_id, user_id) SELECT id, "userId" FROM eligible
           ON CONFLICT (event_id, user_id) DO NOTHING RETURNING event_id
       ) SELECT EXISTS (SELECT FROM eligible) AS eligible, EXISTS (SELECT FROM created) AS created`,
      [event.id, event.server_id, event.channel_id, userId],
    );
    // EXISTS() aggregates always yield exactly one row; a missing row is a driver fault, never eligibility.
    if (!result) throw new Error('Event invitation query returned no row');
    if (result.created) return 'created';
    return result.eligible ? 'exists' : 'unavailable';
  }

  async respondToInvite(event: InvitationEvent, userId: string, status: Exclude<EventInvitationStatus, 'pending'>): Promise<boolean> {
    // The response and its RSVP commit together. An already answered invitation cannot overwrite a later RSVP.
    const result = await pool.query(
      `WITH response AS (
         UPDATE server_event_invitations i SET status = $5
           FROM server_events e JOIN members m ON m."serverId" = e.server_id
          WHERE i.event_id = e.id AND i.user_id = m."userId"
            AND e.id = $1 AND e.server_id = $2 AND e.channel_id IS NOT DISTINCT FROM $3::text
            AND i.user_id = $4 AND m.banned = FALSE AND i.status = 'pending'
            AND e.status = 'scheduled' AND ${LAST_OCCURRENCE_SQL} >= NOW()
        RETURNING i.event_id, i.user_id
       ) INSERT INTO server_event_rsvp (event_id, user_id, status)
           SELECT event_id, user_id, $6 FROM response
           ON CONFLICT (event_id, user_id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()
         RETURNING user_id`,
      [event.id, event.server_id, event.channel_id, userId, status, status === 'accepted' ? 'going' : 'not_going'],
    );
    return result.rows.length === 1;
  }

  /**
   * RSVP'si olan kullanıcı sayısı (going + interested).
   */
  async countAttendees(eventId: string): Promise<number> {
    const res = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM server_event_rsvp
        WHERE event_id=$1 AND status IN ('going','interested')`,
      [eventId],
    );
    return parseInt(res.rows[0]?.count ?? '0', 10);
  }

  // ── CREATE / UPDATE / DELETE ───────────────────────────────────────────────

  async create(input: CreateEventInput): Promise<EventRow> {
    const res = await pool.query<EventRow>(
      `INSERT INTO server_events
         (server_id, creator_id, title, description, location,
          channel_id, starts_at, ends_at, cover_image, status,
          recurrence_freq, recurrence_count, activity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'scheduled',$10,$11,$12)
       RETURNING *`,
      [
        input.serverId, input.creatorId, input.title,
        input.description, input.location, input.channelId,
        input.startsAt, input.endsAt, input.coverImage,
        input.recurrenceFreq ?? null, input.recurrenceCount ?? null,
        input.activity ?? null,
      ],
    );
    const created = res.rows[0];
    // `RETURNING *` bir satır vermek ZORUNDADIR; vermiyorsa sürücü/şema
    // sözleşmesi bozulmuştur ve bunu `undefined` olarak yukarı taşımak
    // çağıranı sessizce bozardı.
    if (!created) throw new Error('server_events INSERT returned no row');
    return created;
  }

  /**
   * Kısmi güncelleme — sadece verilen alanlar SET edilir.
   * fieldMap: { camelCase key → snake_case DB column }
   */
  async update(
    eventId:  string,
    serverId: string,
    fields:   Record<string, unknown>,
    expectedActivityChannel?: { channelId: string | null; activity: ScheduledActivityId | null },
  ): Promise<EventRow | null> {
    const FIELD_MAP: Record<string, string> = {
      title:       'title',
      description: 'description',
      location:    'location',
      channelId:   'channel_id',
      startsAt:    'starts_at',
      endsAt:      'ends_at',
      coverImage:  'cover_image',
      status:      'status',
      recurrenceFreq:  'recurrence_freq',
      recurrenceCount: 'recurrence_count',
      recurrenceSkips: 'recurrence_skips',
      activity:        'activity',
    };

    const sets: string[] = [];
    const vals: unknown[] = [];

    for (const [key, col] of Object.entries(FIELD_MAP)) {
      if (key in fields) {
        sets.push(`${col} = $${vals.length + 1}`);
        vals.push(fields[key]);
      }
    }
    if (!sets.length) return null; // hiç alan yok

    sets.push('updated_at = NOW()');
    vals.push(eventId, serverId);
    const where = [`id = $${vals.length - 1}`, `server_id = $${vals.length}`];
    if (expectedActivityChannel) {
      // Compare the pair the route validated, including NULL on either side.
      vals.push(expectedActivityChannel.channelId, expectedActivityChannel.activity);
      where.push(`channel_id IS NOT DISTINCT FROM $${vals.length - 1}`, `activity IS NOT DISTINCT FROM $${vals.length}`);
    }

    const res = await pool.query<EventRow>(
      `UPDATE server_events
          SET ${sets.join(', ')}
        WHERE ${where.join(' AND ')}
        RETURNING *`,
      vals,
    );
    return res.rows[0] ?? null;
  }

  /**
   * X-P10-C (migration 101): cancel or restore occurrence `index` of a recurring event in one statement, so two
   * concurrent changes cannot overwrite each other. Applies only while the schedule is the one the caller looked
   * at (`expected`): an edit of the date or rule in between clears the list and makes this a no-op ('stale').
   * Cancelling the last remaining occurrence is refused by the CHECK and reported as 'last'.
   */
  async setOccurrenceCancelled(
    eventId: string, serverId: string, index: number, cancelled: boolean,
    expected: { startsAt: Date; freq: string; count: number },
  ): Promise<EventRow | 'stale' | 'last'> {
    if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('invalid occurrence index');
    // Two complete statements (not a shared fragment) so the production-SQL gate can verify each one as written.
    const sql = cancelled
      ? `UPDATE server_events
            SET recurrence_skips = (SELECT array_agg(DISTINCT x ORDER BY x)
                                      FROM unnest(COALESCE(recurrence_skips, '{}'::integer[]) || $3::integer) AS x),
                updated_at = NOW()
          WHERE id = $1 AND server_id = $2 AND status = 'scheduled'
            AND starts_at = $4 AND recurrence_freq = $5 AND recurrence_count = $6 AND $3 < recurrence_count
          RETURNING *`
      : `UPDATE server_events
            SET recurrence_skips = NULLIF(array_remove(recurrence_skips, $3::integer), '{}'::integer[]),
                updated_at = NOW()
          WHERE id = $1 AND server_id = $2 AND status = 'scheduled'
            AND starts_at = $4 AND recurrence_freq = $5 AND recurrence_count = $6 AND $3 < recurrence_count
          RETURNING *`;
    try {
      const res = await pool.query<EventRow>(sql, [eventId, serverId, index, expected.startsAt, expected.freq, expected.count]);
      return res.rows[0] ?? 'stale';
    } catch (err) {
      const pgErr = err as { code?: unknown; constraint?: unknown };
      if (pgErr.code === '23514' && pgErr.constraint === 'server_events_recurrence_skips_valid') return 'last';
      throw err;
    }
  }

  async delete(eventId: string, serverId: string): Promise<void> {
    await pool.query(
      'DELETE FROM server_events WHERE id=$1 AND server_id=$2',
      [eventId, serverId],
    );
  }

  // ── JOB (Sprint 96) ───────────────────────────────────────────────────────

  /**
   * Cursor-based sayfalı tarama: belirtilen zaman aralığında başlayacak
   * 'scheduled' etkinlikleri döner. eventReminders job'u kullanır.
   */
  async findScheduledInWindow(
    windowStart: Date,
    windowEnd:   Date,
    afterId?:    string,
    limit = 100,
  ): Promise<EventReminderRow[]> {
    assertValidWindow(windowStart, windowEnd, afterId, limit);
    const params: unknown[] = [
      windowStart.toISOString(),
      windowEnd.toISOString(),
    ];

    let cursorClause = '';
    if (afterId !== undefined) {
      params.push(afterId);
      cursorClause = `AND e.id > $${params.length}`;
    }

    params.push(limit);
    const limitPlaceholder = `$${params.length}`;

    // Each job window is shorter than a day and can match at most one start per event.
    const result = await pool.query<EventReminderRow>(
      `SELECT e.id, e.server_id, e.title, e.starts_at, occ.at AS occurrence_at, e.channel_id,
              e.updated_at::text AS revision
         FROM server_events e
         CROSS JOIN LATERAL (
           SELECT ${occurrenceStartSql('g.n')} AS at
             FROM generate_series(0, COALESCE(e.recurrence_count, 1) - 1) AS g(n)
            WHERE NOT ${skippedSql('g.n')}
         ) occ
        WHERE e.status = 'scheduled'
          AND ((e.recurrence_freq IS NULL AND e.starts_at >= $1 AND e.starts_at < $2)
            OR (e.recurrence_freq IS NOT NULL AND e.starts_at < $2 AND ${LAST_OCCURRENCE_SQL} >= $1))
          AND occ.at >= $1 AND occ.at < $2
          ${cursorClause}
        ORDER BY e.id
        LIMIT ${limitPlaceholder}`,
      params,
    );

    return result.rows;
  }

  /**
   * Bir etkinliğe 'going' veya 'interested' RSVP'si olan kullanıcıları döner.
   * eventReminders job'u kullanır.
   */
  async findAttendees(eventId: string, afterUserId: string | null = null, limit = 100): Promise<RsvpRow[]> {
    assertSafePage(limit, 0);
    const result = await pool.query<RsvpRow>(
      `SELECT user_id
         FROM server_event_rsvp
        WHERE event_id = $1
          AND status IN ('going', 'interested')
          AND ($2::text IS NULL OR user_id > $2)
        ORDER BY user_id
        LIMIT $3`,
      [eventId, afterUserId, limit],
    );
    return result.rows;
  }

  async isReminderCurrent(event: EventReminderRow, userId: string): Promise<boolean> {
    const result = await pool.query(
      `SELECT 1 FROM server_events e JOIN server_event_rsvp r ON r.event_id = e.id
        WHERE e.id = $1 AND e.server_id = $2 AND e.status = 'scheduled'
          AND e.updated_at = $3::timestamptz AND r.user_id = $4 AND r.status IN ('going', 'interested')`,
      [event.id, event.server_id, event.revision, userId],
    );
    return result.rows.length > 0;
  }
}

export const ServerEvents = new ServerEventRepository();
