// server/lib/personalDataFilters.ts
//
// P10 (2026-12-10): privacy-filtered export records for client error reports, federation records and received
// notifications. Every function builds its output from an explicit field allowlist; a raw database row is never
// returned. Removed: credentials, tokens, session secrets, infrastructure details (worker claims, retry errors,
// file paths, IP addresses) and other people's content. What is withheld is named in `withheld` so the person can
// ask for it through the separate access request (routes/personalDataRequests.ts).
//
// The SQL column lists below are the only columns the export reads from these tables: IP address, user agent, page
// URL, stack trace, retry errors and worker claims are never selected, only whether they are present.

type Row = Record<string, unknown>;

const str = (v: unknown, max = 2048): string | null => (typeof v === 'string' && v.length ? v.slice(0, max) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d{1,16}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const bool = (v: unknown): boolean => v === true;

/**
 * Removes secrets and infrastructure details from free diagnostic text: JSON Web Tokens, bearer/basic credentials,
 * URLs (which carry query tokens and hosts), key=value secrets, e-mail addresses, IP addresses, absolute file paths
 * and long opaque strings. Control characters are dropped and the result is bounded.
 */
export function redactDiagnosticText(value: unknown, max = 500): string {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, '[token]')
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [token]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()[\]{}]+/gi, '[url]')
    .replace(/\b(access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|session(?:[_-]?id)?|sid|auth(?:orization)?|cookie|set-cookie|csrf(?:[_-]?token)?|code|signature|sig|private[_-]?key|key)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&;,]+)/gi, '$1$2[redacted]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi, '[ip]')
    .replace(/(?:\b[A-Za-z]:\\|\\\\|\/(?:home|Users|var|opt|srv|usr|etc|tmp|root|app|mnt|proc|run|data|workspace|build|node_modules)\/)[^\s"'<>()]*/g, '[path]')
    .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/g, '[token]')
    .slice(0, max);
}

/** An http(s) URL without user info, query or fragment; anything else becomes null. */
export function safePublicUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

// ── Client error reports ────────────────────────────────────────────────────

/** The stable diagnostic kinds routes/client-error.ts keeps; anything else is 'other'. */
const ERROR_SOURCE_KINDS = new Set(['ui', 'window', 'script', 'resource', 'worker', 'network', 'manual', 'promise']);

/** Columns read for client error reports (values), and columns whose presence only is reported. */
export const CLIENT_ERROR_VALUE_COLUMNS = ['_id', 'type', 'message', 'source', 'lang', 'created_at'] as const;
export const CLIENT_ERROR_PRESENCE_COLUMNS = { ip: 'ip', user_agent: 'userAgent', url: 'pageUrl', stack: 'stack' } as const;

export interface ClientErrorExport {
  id: string | null; type: string | null; source: string; message: string; language: string | null;
  createdAt: number | null; withheld: string[];
}

export function exportClientErrorReport(row: Row): ClientErrorExport {
  const withheld = Object.entries(CLIENT_ERROR_PRESENCE_COLUMNS)
    .filter(([column]) => row[`has_${column}`] === true)
    .map(([, label]) => label);
  const lang = str(row.lang, 35);
  return {
    id: str(row._id, 128),
    type: str(row.type, 24),
    source: typeof row.source === 'string' && ERROR_SOURCE_KINDS.has(row.source) ? row.source : 'other',
    message: redactDiagnosticText(row.message),
    language: lang && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(lang) ? lang : null,
    createdAt: num(row.created_at),
    withheld,
  };
}

// ── Federation ──────────────────────────────────────────────────────────────

/** ap_activities columns read; `activity` is read only to copy the person's own note fields out of it. */
export const AP_ACTIVITY_COLUMNS = ['_id', 'type', 'activityId', 'noteId', 'actorUrl', 'actorUserId', 'targetUserId',
  'activity', 'publishedAt', 'createdAt'] as const;

/** The ActivityStreams public audience; its fragment is its meaning, so it is kept as is. */
const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const audience = (x: unknown): string | null => (x === AS_PUBLIC || x === 'as:Public' || x === 'Public' ? AS_PUBLIC : safePublicUrl(x));
const strList = (v: unknown): string[] => (Array.isArray(v) ? v : [])
  .map(audience).filter((x): x is string => x !== null).slice(0, 50);

/** Only the fields of the person's OWN outbound note; no signature, key, @context or unknown field is copied. */
function ownNote(activity: unknown): Row | null {
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return null;
  const object = (activity as Row).object;
  if (typeof object === 'string') return { id: safePublicUrl(object) };
  if (!object || typeof object !== 'object' || Array.isArray(object)) return null;
  const o = object as Row;
  return {
    id: safePublicUrl(o.id),
    type: str(o.type, 32),
    content: str(o.content, 20000),
    summary: str(o.summary, 2000),
    sensitive: bool(o.sensitive),
    inReplyTo: safePublicUrl(o.inReplyTo),
    published: str(o.published, 40),
    updated: str(o.updated, 40),
    to: strList(o.to),
    cc: strList(o.cc),
  };
}

export function exportFederatedActivity(row: Row, userId: string): Row {
  const sent = row.actorUserId === userId;
  const base = {
    id: str(row._id, 128),
    direction: sent ? 'sent' : 'received',
    type: str(row.type, 32),
    activityId: safePublicUrl(row.activityId),
    noteId: safePublicUrl(row.noteId),
  };
  if (sent) return { ...base, publishedAt: num(row.publishedAt) ?? num(row.createdAt), note: ownNote(row.activity) };
  // Received: who sent it and when. The remote document itself is someone else's content.
  return { ...base, remoteActorUrl: safePublicUrl(row.actorUrl), receivedAt: num(row.createdAt), withheld: ['activityDocument'] };
}

export const AP_FOLLOW_COLUMNS = ['_id', 'actorUrl', 'activityId', 'accepted', 'createdAt'] as const;

export function exportFederatedFollower(row: Row): Row {
  return {
    id: str(row._id, 128),
    remoteActorUrl: safePublicUrl(row.actorUrl),
    activityId: safePublicUrl(row.activityId),
    accepted: row.accepted === undefined ? null : bool(row.accepted),
    followedAt: num(row.createdAt),
  };
}

export const AP_REACTION_COLUMNS = ['_id', 'actorUrl', 'fromUserId', 'targetUserId', 'activityId', 'objectUrl', 'createdAt'] as const;

export function exportFederatedReaction(row: Row, userId: string): Row {
  const sent = row.fromUserId === userId;
  return {
    id: str(row._id, 128),
    direction: sent ? 'sent' : 'received',
    objectUrl: safePublicUrl(row.objectUrl),
    activityId: safePublicUrl(row.activityId),
    ...(sent ? {} : { remoteActorUrl: safePublicUrl(row.actorUrl) }),
    createdAt: num(row.createdAt),
  };
}

export const AP_MESSAGE_COLUMNS = ['_id', 'actorUrl', 'apId', 'inReplyTo', 'visibility', 'published', 'createdAt'] as const;

/** A remote note addressed to the person: who sent it and when; the text is the sender's and is withheld. */
export function exportFederatedMessageReceived(row: Row): Row {
  const visibility = row.visibility === 'direct' || row.visibility === 'public' ? row.visibility : null;
  return {
    id: str(row._id, 128),
    remoteActorUrl: safePublicUrl(row.actorUrl),
    noteId: safePublicUrl(row.apId),
    inReplyTo: safePublicUrl(row.inReplyTo),
    visibility,
    published: num(row.published),
    receivedAt: num(row.createdAt),
    withheld: ['content'],
  };
}

// ── Received notifications ──────────────────────────────────────────────────

export const NOTIFICATION_COLUMNS = ['_id', 'type', 'read', 'serverId', 'channelId', 'dmId', 'messageId', 'createdAt'] as const;
export const NOTIFICATION_PRESENCE_COLUMNS = { actorId: 'actor', actorUrl: 'actor', noteUrl: 'remoteNote' } as const;

/** What the person was notified about and whether they read it; who caused it is withheld. */
export function exportNotificationReceived(row: Row): Row {
  const withheld = [...new Set(Object.entries(NOTIFICATION_PRESENCE_COLUMNS)
    .filter(([column]) => row[`has_${column}`] === true).map(([, label]) => label))];
  return {
    id: str(row._id, 128),
    type: str(row.type, 40),
    read: bool(row.read),
    serverId: str(row.serverId, 128),
    channelId: str(row.channelId, 128),
    dmId: str(row.dmId, 128),
    messageId: str(row.messageId, 128),
    createdAt: num(row.createdAt),
    withheld,
  };
}

/**
 * SELECT list for a filtered export: the allowlisted value columns that exist, plus `has_<column>` flags for
 * presence-only columns that exist. Column names come from the constants above, never from a request.
 */
export function filteredSelect(
  present: ReadonlySet<string>, valueColumns: readonly string[], presenceColumns: readonly string[] = [],
): string {
  const values = valueColumns.filter(c => present.has(c)).map(c => `"${c}"`);
  const flags = presenceColumns.filter(c => present.has(c))
    .map(c => `(nullif(btrim("${c}"::text), '') IS NOT NULL) AS "has_${c}"`);
  return [...values, ...flags].join(', ');
}

// ── Reading ─────────────────────────────────────────────────────────────────

type Queryable = { query: <T = Row>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };

interface FilteredSource {
  key: string;
  table: string;
  /** Identity columns; a row matches when ANY present one equals the caller's id. */
  scope: readonly string[];
  values: readonly string[];
  presence?: readonly string[];
  map: (row: Row, userId: string) => unknown;
}

/** Export key per table; tests/personal-export-coverage.test.ts reads the table list from here. */
export const FILTERED_EXPORT_SOURCES: readonly FilteredSource[] = [
  { key: 'clientErrorReports', table: 'client_error_events', scope: ['user_id'],
    values: CLIENT_ERROR_VALUE_COLUMNS, presence: Object.keys(CLIENT_ERROR_PRESENCE_COLUMNS),
    map: row => exportClientErrorReport(row) },
  { key: 'federatedActivities', table: 'ap_activities', scope: ['actorUserId', 'targetUserId'],
    values: AP_ACTIVITY_COLUMNS, map: (row, userId) => exportFederatedActivity(row, userId) },
  { key: 'federatedFollowers', table: 'ap_follows', scope: ['targetUserId'],
    values: AP_FOLLOW_COLUMNS, map: row => exportFederatedFollower(row) },
  { key: 'federatedLikes', table: 'ap_likes', scope: ['fromUserId', 'targetUserId'],
    values: AP_REACTION_COLUMNS, map: (row, userId) => exportFederatedReaction(row, userId) },
  { key: 'federatedAnnounces', table: 'ap_announces', scope: ['fromUserId', 'targetUserId'],
    values: AP_REACTION_COLUMNS, map: (row, userId) => exportFederatedReaction(row, userId) },
  { key: 'federatedMessagesReceived', table: 'ap_messages', scope: ['targetUserId'],
    values: AP_MESSAGE_COLUMNS, map: row => exportFederatedMessageReceived(row) },
  { key: 'notificationsReceived', table: 'notifications', scope: ['userId'],
    values: NOTIFICATION_COLUMNS, presence: Object.keys(NOTIFICATION_PRESENCE_COLUMNS),
    map: row => exportNotificationReceived(row) },
];

/**
 * Reads every filtered source for the caller. Absent tables, or tables without any scope column, export an empty
 * list. Only allowlisted columns (and presence flags) are selected, and every row goes through its mapper.
 */
export async function readFilteredPersonalData(
  p: Queryable, present: ReadonlySet<string>, columnsOf: (table: string) => Promise<Set<string>>, userId: string,
): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const src of FILTERED_EXPORT_SOURCES) {
    out[src.key] = [];
    if (!present.has(src.table)) continue;
    const cols = await columnsOf(src.table);
    const scope = src.scope.filter(c => cols.has(c));
    const select = filteredSelect(cols, src.values, src.presence);
    if (!scope.length || !select) continue;
    const where = scope.map(c => `"${c}" = $1`).join(' OR ');
    const { rows } = await p.query<Row>(`SELECT ${select} FROM "${src.table}" WHERE ${where} LIMIT 50000`, [userId]);
    out[src.key] = rows.map(row => src.map(row, userId));
  }
  return out;
}
