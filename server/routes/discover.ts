// server/routes/discover.ts  (Session 10 — refactor)
// Keşif güçlendirmesi:
//   • Haftalık öne çıkan sunucular (GET /api/discover/featured)
//   • Kategori bazlı filtreleme  (?category=gaming)
//   • Gerçek zamanlı aktif üye sayısı Socket.IO push (discover:memberCount)
//
// Geriye dönük uyum: mevcut GET /api/discover tüm parametreleri hâlâ destekler.


import express, { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
const router  = express.Router();
export const adminDiscoverRouter = express.Router();
import { Servers, Members, Channels, ServerEvents } from '../db/repositories';
import { authMiddleware} from '../middleware/auth';
import { capabilityOnly } from '../lib/adminAuthority';
import { joinDiscoverableServer } from '../lib/serverMembership';
import { admitToServerRoom } from '../lib/serverRoom';
import { limits } from '../middleware/rateLimit';
import { isUserOnline } from '../lib/presenceCache';
import { cache } from '../lib/redisAdapter';
import { rankDiscoveryCandidates } from '../lib/discoveryRanking';
import { CreatorDiscovery } from '../db/repositories/CreatorDiscoveryRepository';
import { hasPermission, PERMS, resolveRolePermissionResolution } from '../lib/permissions';
import {
  DISCOVER_EVENTS_DAYS, DISCOVER_EVENTS_SCAN, discoveredEvent, eventsLimitOf,
} from '../lib/eventDiscovery';
import { cursorOf, cursorText, pageSizeOf, queryOf } from '../lib/creatorDiscovery';
const MEMBER_COUNT_TTL  = 120; // saniye — üye sayısı cache
const FEATURED_TTL      = 300; // saniye — öne çıkan liste cache
const DISCOVER_DEFAULT_LIMIT = 50;
const DISCOVER_MAX_LIMIT     = 1000;

export const DISCOVER_CATEGORIES = [
  'gaming', 'music', 'art', 'tech', 'education', 'community', 'anime', 'science', 'social', 'other',
] as const;
export type DiscoverCategory = typeof DISCOVER_CATEGORIES[number];

function normalizeDiscoverCategory(value: unknown): DiscoverCategory {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'edu') return 'education'; // legacy migration value
  return DISCOVER_CATEGORIES.includes(raw as DiscoverCategory)
    ? raw as DiscoverCategory
    : 'other';
}

function requestedLimit(value: unknown): number {
  if (value === undefined) return DISCOVER_DEFAULT_LIMIT;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) return DISCOVER_DEFAULT_LIMIT;
  return Math.min(parsed, DISCOVER_MAX_LIMIT);
}

interface ServerRow {
  _id: string;
  name: string;
  icon?: string;
  iconUrl?: string;
  bannerUrl?: string;
  description?: string;
  tags?: string | string[];
  category?: string;
  discoverable?: number;
  featured?: number;
  featuredAt?: number | null;
  createdAt: number;
  ownerId?: string;
  autoModerate?: boolean;
  _memberCount?: number;
  _onlinePre?: number;
}

interface MemberRow { userId: string; }

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseOptionalBoolean(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined;
  if (value === true || value === false) return value;
  return null;
}

function normalizeTags(tags: string | string[] | undefined): string[] {
  if (Array.isArray(tags)) return tags;
  if (typeof tags === 'string') {
    try { const parsed = JSON.parse(tags); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return tags ? [tags] : []; }
  }
  return [];
}

// ── Cache yardımcıları ────────────────────────────────────────────────────────

async function getMemberCountCached(serverId: string): Promise<number> {
  const key = `discover:memberCount:${serverId}`;
  try {
    const cached = await cache.get(key);
    if (cached !== null && cached !== undefined) return Number(cached);
  } catch { /* fall through */ }

  const members = await Members.findByServer(serverId);
  const count   = members.length;
  try { await cache.set(key, count, MEMBER_COUNT_TTL); } catch { /* ignore */ }
  return count;
}

/** Üye ekleme/çıkarmadan sonra cache'i geçersiz kıl */
export async function invalidateMemberCount(serverId: string): Promise<void> {
  try { await cache.del(`discover:memberCount:${serverId}`); } catch {}
}

async function getOnlineCountFromPresence(serverId: string): Promise<number> {
  try {
    const members = await Members.findByServer(serverId);
    if (!members.length) return 0;
    const checks = await Promise.all(members.map((m: MemberRow) => isUserOnline(m.userId)));
    return checks.filter(Boolean).length;
  } catch {
    return 0;
  }
}

// ── Sunucu serileştirici (paylaşılan) ────────────────────────────────────────
async function serializeServer(s: ServerRow) {
  const [channels, onlineCount] = await Promise.all([
    Channels.findWhere({ serverId: s._id, type: 'text' }),
    getOnlineCountFromPresence(s._id),
  ]);
  return {
    _id:          s._id,
    name:         s.name,
    icon:         s.icon,
    iconUrl:      s.iconUrl,
    bannerUrl:    s.bannerUrl,
    description:  s.description  || '',
    tags:         normalizeTags(s.tags),
    category:     normalizeDiscoverCategory(s.category),
    memberCount:  s._memberCount  || 0,
    onlineCount,
    channelCount: channels.length,
    createdAt:    s.createdAt,
    featured:     Boolean(s.featured),
    featuredAt:   s.featuredAt    || null,
  };
}

/** Relevance ordering is off unless an operator sets BRIDGE_DISCOVERY_RELEVANCE=1. */
function discoveryRelevanceEnabled(): boolean {
  return process.env.BRIDGE_DISCOVERY_RELEVANCE === '1';
}

type SearchMatch = 'name' | 'description' | 'tag';

function searchMatch(server: ServerRow, query: string): SearchMatch | undefined {
  if (server.name.toLowerCase().includes(query)) return 'name';
  if ((server.description || '').toLowerCase().includes(query)) return 'description';
  if (normalizeTags(server.tags).some((tag) => tag.toLowerCase().includes(query))) return 'tag';
  return undefined;
}

/** At most this many interests, each this long; they are used for one search and kept nowhere on the server. */
export const INTERESTS_MAX = 8;
export const INTEREST_CHARS = 32;

/** The interests a viewer chose to share for this search (D10-14-04, -06): words or short tags, each once. */
export function interestsOf(raw: unknown): string[] {
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').join(',') : '';
  const out: string[] = [];
  for (const piece of text.split(',')) {
    const interest = piece.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!interest || interest.length > INTEREST_CHARS || !/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(interest) || out.includes(interest)) continue;
    out.push(interest);
    if (out.length === INTERESTS_MAX) break;
  }
  return out;
}

/** Why a community ranks where it does (D10-14-05): the signals that counted, and the interests it shares. */
interface RelevanceWhy {
  score: number;
  signals: Array<{ name: string; points: number }>;
  interests: string[];
}

interface DiscoverQuery {
  text: string;
  interests?: string[];
  tag?: string;
  sort: unknown;
  category?: string;
  limit: number;
  explain?: boolean;
}

// ── GET /api/discover — ana liste ─────────────────────────────────────────────
/**
 * @openapi
 * /discover:
 *   get:
 *     tags: [Discover]
 *     summary: Sunucu keşif listesi
 *     parameters:
 *       - in: query
 *         name: category
 *         schema: { type: string, enum: [gaming, music, art, tech, education, community, anime, science, social, other] }
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Arama sorgusu
 *     responses:
 *       200:
 *         description: Keşif listesi
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items: { $ref: '#/components/schemas/Server' }
 */
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  const { q, tag, sort = 'members', category, limit } = req.query;
  const result = await listDiscoverable({
    text: queryString(q), tag: queryString(tag), sort, category: queryString(category), limit: requestedLimit(limit),
    interests: interestsOf(req.query.interests),
  });
  res.json(result);
});

/**
 * @openapi
 * /discover/options:
 *   get:
 *     tags: [Discover]
 *     summary: What this installation's discovery offers
 *     description: '`relevance` is true where the operator turned on ordering by relevance (BRIDGE_DISCOVERY_RELEVANCE=1).'
 *     responses:
 *       200: { description: '{ relevance }' }
 */
router.get('/options', authMiddleware, (_req: Request, res: Response) => {
  res.json({ relevance: discoveryRelevanceEnabled() });
});

/**
 * @openapi
 * /discover/search:
 *   post:
 *     tags: [Discover]
 *     summary: Search listed communities by name, description or tags
 *     description: The query travels in the body. Results are capped at 1000 and identify the first matching field.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [query]
 *             properties:
 *               query: { type: string, minLength: 1, maxLength: 120 }
 *               category: { type: string, enum: [gaming, music, art, tech, education, community, anime, science, social, other] }
 *               sort: { type: string, enum: [members, name, newest], default: members }
 *     responses:
 *       200: { description: 'Server records with a searchMatch field (name, description, or tag)' }
 *       400: { description: Invalid search parameters }
 *       401: { description: Authentication required }
 *       403: { description: CSRF check failed }
 *       429: { description: Search rate limit reached }
 */
router.post('/search', authMiddleware, limits.search(), async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const { query, sort = 'members', category } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof query !== 'string' || query.length > 120 || !query.trim()
    || (sort !== 'members' && sort !== 'name' && sort !== 'newest')
    || (category !== undefined && !DISCOVER_CATEGORIES.includes(category as DiscoverCategory))) {
    res.status(400).json({ error: 'Invalid search parameters' });
    return;
  }
  const result = await listDiscoverable({
    text: query, sort, category: category as DiscoverCategory | undefined, limit: DISCOVER_MAX_LIMIT, explain: true,
  });
  res.json(result);
});

async function listDiscoverable({ text, tag = '', sort, category = '', limit, explain, interests = [] }: DiscoverQuery) {
  let servers = await Servers.find({ discoverable: 1 }) as ServerRow[];
  const query = text.trim().toLowerCase();
  const matches = new Map<string, SearchMatch>();
  const relevance = new Map<string, RelevanceWhy>();
  if (query) {
    servers = servers.filter((server) => {
      const match = searchMatch(server, query);
      if (!match) return false;
      if (explain) matches.set(server._id, match);
      return true;
    });
  }

  if (tag.trim()) {
    const lt = tag.trim().toLowerCase();
    servers = servers.filter((s: ServerRow) =>
      normalizeTags(s.tags).some((t: string) => t.toLowerCase() === lt)
    );
  }

  const rawCategory = category.trim().toLowerCase();
  if (rawCategory && (rawCategory === 'edu' || DISCOVER_CATEGORIES.includes(rawCategory as DiscoverCategory))) {
    const wanted = normalizeDiscoverCategory(rawCategory);
    servers = servers.filter((s: ServerRow) => normalizeDiscoverCategory(s.category) === wanted);
  }

  const counts = await Promise.all(servers.map((server) => getMemberCountCached(server._id)));
  servers.forEach((server, index) => { server._memberCount = counts[index]; });
  servers = servers.filter((server) => (server._memberCount ?? 0) > 0);

  if      (sort === 'members') servers.sort((a: ServerRow, b: ServerRow) => (b._memberCount || 0) - (a._memberCount || 0));
  else if (sort === 'newest')  servers.sort((a: ServerRow, b: ServerRow) => b.createdAt - a.createdAt);
  else if (sort === 'name')    servers.sort((a: ServerRow, b: ServerRow) => a.name.localeCompare(b.name));
  else if (sort === 'online') {
    const online = await Promise.all(servers.map((s: ServerRow) => getOnlineCountFromPresence(s._id)));
    servers.forEach((s: ServerRow, i: number) => { s._onlinePre = online[i]; });
    servers.sort((a: ServerRow, b: ServerRow) => (b._onlinePre || 0) - (a._onlinePre || 0));
  }
  else if (sort === 'relevance' && discoveryRelevanceEnabled()) {
    // Opt-in, explainable ordering (lib/discoveryRanking.ts). OFF unless
    // BRIDGE_DISCOVERY_RELEVANCE=1; with the flag off `sort=relevance` is an
    // unknown sort value and behaves exactly as before (no re-ordering).
    // No viewer data is used beyond what this request carries: the query typed and the interests the viewer chose to
    // share for this search (D10-14-06). Neither is kept.
    const online = await Promise.all(servers.map((s: ServerRow) => getOnlineCountFromPresence(s._id)));
    const ranking = rankDiscoveryCandidates(servers.map((s: ServerRow, i: number) => ({
      id: s._id,
      name: s.name,
      description: s.description || '',
      tags: normalizeTags(s.tags),
      // The list was loaded with `discoverable: 1`; re-checked so a ranking bug cannot list a private server.
      listed: Boolean(s.discoverable),
      // No moderation hold exists in the schema yet; when one does, it belongs here.
      safetyHold: false,
      memberCount: s._memberCount || 0,
      onlineCount: online[i] || 0,
    })), { query: text, interests });
    const position = new Map(ranking.ranked.map((entry, index) => [entry.id, index]));
    for (const entry of ranking.ranked) {
      const server = servers.find((s: ServerRow) => s._id === entry.id);
      const tags = new Set(normalizeTags(server?.tags).map((t) => t.trim().toLowerCase()));
      relevance.set(entry.id, {
        score: Math.round(entry.score * 1000) / 1000,
        signals: entry.signals.filter((x) => x.contribution > 0).map((x) => ({ name: x.name, points: Math.round(x.contribution * 1000) / 1000 })),
        interests: interests.filter((i) => tags.has(i)),
      });
    }
    servers = servers
      .filter((s: ServerRow) => position.has(s._id))
      .sort((a: ServerRow, b: ServerRow) => (position.get(a._id) ?? 0) - (position.get(b._id) ?? 0));
  }

  return Promise.all(servers.slice(0, limit).map(async (server) => {
    const result = await serializeServer(server);
    const match = matches.get(server._id);
    const why = relevance.get(server._id);
    return { ...result, ...(match ? { searchMatch: match } : {}), ...(why ? { relevance: why } : {}) };
  }));
}

// ── POST /api/discover/:serverId/join ────────────────────────────────────────
router.post('/:serverId/join', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const serverId = String(req.params.serverId ?? '');
  const result = await joinDiscoverableServer(
    { id: _u.id, username: _u.username, displayName: _u.displayName },
    serverId,
  );

  // Legacy discover endpoint keeps its historical 404 for private servers,
  // but authorization semantics are now identical to /servers/:sid/join.
  if (result.status === 'not_found' || result.status === 'invite_required') {
    return res.status(404).json({ error: 'Discoverable server not found' });
  }
  if (result.status === 'banned') return res.status(403).json({ error: 'BANNED' });
  if (result.status === 'raid_lockdown') {
    const retryAfterMs = Math.max(1, result.retryAfterMs ?? 1_000);
    res.set('Retry-After', String(Math.ceil(retryAfterMs / 1_000)));
    return res.status(429).json({
      error: 'RAID_LOCKDOWN',
      retryAfterMs,
      lockdownUntil: result.lockdownUntil ?? null,
      level: result.raidLevel,
    });
  }
  if (result.status === 'raid_authority_unavailable') {
    const retryAfterMs = Math.max(1, result.retryAfterMs ?? 1_000);
    res.set('Retry-After', String(Math.ceil(retryAfterMs / 1_000)));
    return res.status(503).json({
      error: 'RAID_PROTECTION_UNAVAILABLE',
      retryAfterMs,
    });
  }
  if (result.status === 'already_member') return res.status(400).json({ error: 'Already a member' });
  if (result.status === 'mfa_required') {
    return res.status(403).json({
      error: 'MFA_REQUIRED',
      message: 'Bu sunucuya katılmak için bir güvenlik anahtarı (passkey) kaydetmeniz gerekiyor.',
      mfaLevel: result.mfaLevel,
    });
  }
  await admitToServerRoom(req.app.get('io'), _u.id, serverId);
  return res.status(201).json({ ok: true });
});

// ── GET /api/discover/featured — öne çıkan sunucular ─────────────────────────
/**
 * @openapi
 * /discover/featured:
 *   get:
 *     tags: [Discover]
 *     summary: Öne çıkan sunucular
 *     responses:
 *       200:
 *         description: Öne çıkan liste (max 12)
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items: { $ref: '#/components/schemas/Server' }
 */
router.get('/featured', authMiddleware, async (req: Request, res: Response) => {
  const CACHE_KEY = 'discover:featured:list:v2';
  try {
    const cached = await cache.get(CACHE_KEY);
    if (typeof cached === 'string') return res.json(JSON.parse(cached));
  } catch { /* cache miss */ }

  const servers = await Servers.find({ featured: true, discoverable: 1 }) as ServerRow[];
  const counts = await Promise.all(servers.map((s: ServerRow) => getMemberCountCached(s._id)));
  servers.forEach((s: ServerRow, i: number) => { s._memberCount = counts[i]; });
  servers.sort((a: ServerRow, b: ServerRow) => (b.featuredAt || 0) - (a.featuredAt || 0));

  const result = await Promise.all(servers.slice(0, 12).map(serializeServer));
  try { await cache.set(CACHE_KEY, JSON.stringify(result), FEATURED_TTL); } catch {}
  res.json(result);
});

// ── GET /api/discover/events ─────────────────────────────────────────────────
// D10-14-02: upcoming events across the communities listed in Discover (lib/eventDiscovery.ts says what is shown).
/**
 * @openapi
 * /discover/events:
 *   get:
 *     tags: [Discover]
 *     summary: Upcoming events of the communities listed in Discover
 *     description: >
 *       Only events for the whole community or for a channel that everyone in it may see, in communities that are
 *       listed and have members, where the caller is not banned. The next occurrence in the next 60 days, soonest
 *       first. No place, picture, channel, organiser or attendee is given.
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 100, default: 30 } }
 *       - { in: query, name: category, schema: { type: string, enum: [gaming, music, art, tech, education, community, anime, science, social, other] } }
 *     responses:
 *       200: { description: '{ events } soonest first' }
 *       400: { description: limit is not a positive integer }
 *       401: { description: Authentication required }
 *       429: { description: Search rate limit reached }
 */
router.get('/events', authMiddleware, limits.search(), async (req: Request, res: Response) => {
  const viewer = castAuthed(req).user.id;
  const limit = eventsLimitOf(req.query.limit);
  if (limit === null) return res.status(400).json({ error: 'limit must be a positive integer' });
  const rawCategory = queryString(req.query.category).trim().toLowerCase();
  const category = rawCategory && (rawCategory === 'edu' || DISCOVER_CATEGORIES.includes(rawCategory as DiscoverCategory))
    ? normalizeDiscoverCategory(rawCategory) : '';

  const banned = new Set((await Members.findWhere({ userId: viewer, banned: true }) as Array<{ serverId?: unknown }>)
    .map((m) => String(m.serverId ?? '')));
  const memberOf = new Set((await Members.findByUser(viewer) as Array<{ serverId?: unknown }>).map((m) => String(m.serverId ?? '')));
  let servers = (await Servers.find({ discoverable: 1 }) as ServerRow[])
    .filter((s) => Boolean(s.discoverable) && !banned.has(s._id))
    .filter((s) => !category || normalizeDiscoverCategory(s.category) === category);
  const counts = await Promise.all(servers.map((s) => getMemberCountCached(s._id)));
  servers.forEach((s, i) => { s._memberCount = counts[i]; });
  servers = servers.filter((s) => (s._memberCount ?? 0) > 0);
  const byId = new Map(servers.map((s) => [s._id, s]));

  const now = new Date();
  const until = new Date(now.getTime() + DISCOVER_EVENTS_DAYS * 86_400_000);
  const rows = await ServerEvents.findDiscoverable([...byId.keys()], now, until, DISCOVER_EVENTS_SCAN);

  const open = new Map<string, boolean>();
  const openToEveryone = async (serverId: string, channelId: string): Promise<boolean> => {
    const key = `${serverId}:${channelId}`;
    let seen = open.get(key);
    if (seen === undefined) {
      const channel = await Channels.findByIdAndServer(channelId, serverId);
      const everyone = channel ? await resolveRolePermissionResolution('__everyone__', serverId, channelId).catch(() => null) : null;
      seen = Boolean(everyone && hasPermission(everyone.permissions, PERMS.VIEW_CHANNELS));
      open.set(key, seen);
    }
    return seen;
  };

  const events = [];
  for (const row of rows) {
    if (events.length === limit) break;
    const server = byId.get(row.server_id);
    if (!server) continue;
    if (row.channel_id && !await openToEveryone(row.server_id, row.channel_id)) continue;
    events.push(discoveredEvent(row, {
      _id: server._id, name: server.name, iconUrl: server.iconUrl || null,
      category: normalizeDiscoverCategory(server.category), memberCount: server._memberCount ?? 0,
    }, memberOf.has(server._id)));
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ events });
});

// ── GET /api/discover/creators ───────────────────────────────────────────────
// D10-14-03: people who asked to be found as creators (lib/creatorDiscovery.ts says who and what is shown).
/**
 * @openapi
 * /discover/creators:
 *   get:
 *     tags: [Discover]
 *     summary: People listed as creators, newest listing first
 *     description: >
 *       Only people who asked to be listed, whose creator facet everyone may see, who are not teens, whose listing staff
 *       did not take out, and who neither blocked nor were blocked by the caller. Each card is the creator facet, the
 *       name and picture, and up to three communities they own that are listed in Discover.
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 80 } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 24 } }
 *       - { in: query, name: after, description: The next cursor of the previous page, schema: { type: string } }
 *     responses:
 *       200: { description: '{ creators, next }' }
 *       400: { description: limit or cursor is not valid }
 *       401: { description: Authentication required }
 *       429: { description: Search rate limit reached }
 */
router.get('/creators', authMiddleware, limits.search(), async (req: Request, res: Response) => {
  const viewer = castAuthed(req).user.id;
  const limit = pageSizeOf(req.query.limit);
  const after = cursorOf(req.query.after);
  if (limit === null || after === undefined) return res.status(400).json({ error: 'limit or cursor is not valid' });
  const page = await CreatorDiscovery.page(viewer, { after, limit, query: queryOf(req.query.q) });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ creators: page.creators, next: cursorText(page.next) });
});

// ── GET /api/discover/categories ─────────────────────────────────────────────
/**
 * @openapi
 * /discover/categories:
 *   get:
 *     tags: [Discover]
 *     summary: Kategori listesi
 *     security: []
 *     responses:
 *       200:
 *         description: Kategoriler
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 required: [id, label]
 *                 properties:
 *                   id: { type: string, enum: [gaming, music, art, tech, education, community, anime, science, social, other] }
 *                   label: { type: string }
 */
router.get('/categories', (req: Request, res: Response) => {
  const LABELS: Record<string, string> = {
    gaming: '🎮 Oyun', music: '🎵 Müzik', art: '🎨 Sanat',
    tech: '💻 Teknoloji', education: '📚 Eğitim', community: '👥 Topluluk',
    anime: '⛩️ Anime', science: '🔬 Bilim', social: '💬 Sosyal', other: '🌐 Diğer',
  };
  res.json(DISCOVER_CATEGORIES.map(id => ({ id, label: LABELS[id] || id })));
});

// ── PATCH /api/discover/settings ─────────────────────────────────────────────
/**
 * @openapi
 * /discover/settings:
 *   patch:
 *     tags: [Discover]
 *     summary: Sunucu keşif ayarları güncelle
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               serverId: { type: string }
 *               category: { type: string, enum: [gaming, music, art, tech, education, community, anime, science, social, other] }
 *               discoverable: { type: boolean }
 *               description: { type: string, maxLength: 500 }
 *               tags:
 *                 type: array
 *                 maxItems: 10
 *                 items: { type: string }
 *     responses:
 *       200: { description: Ayarlar güncellendi }
 */
router.patch('/settings', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const { serverId, discoverable, description, tags, category } = req.body as { serverId?: unknown; discoverable?: unknown; description?: unknown; tags?: unknown; category?: unknown };
  if (typeof serverId !== 'string' || !serverId.trim()) return res.status(400).json({ error: 'serverId required' });
  const discoverableBool = parseOptionalBoolean(discoverable);
  if (discoverableBool === null) return res.status(400).json({ error: 'discoverable must be boolean' });
  if (description !== undefined && typeof description !== 'string') return res.status(400).json({ error: 'description must be string' });
  if (tags !== undefined && (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')))
    return res.status(400).json({ error: 'tags must be an array of strings' });
  if (category !== undefined) {
    if (typeof category !== 'string') return res.status(400).json({ error: 'Invalid category' });
    const rawCategory = category.trim().toLowerCase();
    if (rawCategory !== 'edu' && !DISCOVER_CATEGORIES.includes(rawCategory as DiscoverCategory))
      return res.status(400).json({ error: 'Invalid category' });
  }

  const server = await Servers.findById(serverId);
  if (!server)                  return res.status(404).json({ error: 'Server not found' });
  if (server.ownerId !== _u.id) return res.status(403).json({ error: 'Only owner can update discovery' });

  const update: Record<string, unknown> = {};
  if (discoverableBool !== undefined) update.discoverable = discoverableBool;
  if (description !== undefined) update.description = description.trim().slice(0, 500);
  if (tags !== undefined) update.tags = tags.slice(0, 10).map((t) => t.trim().toLowerCase().slice(0, 30));
  if (category !== undefined) update.category = normalizeDiscoverCategory(category);

  await Servers.update(serverId, update);
  // Featured sonucu sunucu metadata'sını içerir; discoverable/description/category
  // değişikliği eski private/public durumunu cache'te tutmamalı.
  try { await cache.del('discover:featured:list:v2'); } catch {}
  res.json({ ok: true });
});

// ── POST /api/admin/discover/feature — admin öne çıkar ───────────────────────
// Not: bu router /api/discover altına mount edilir; tam yol /api/discover/admin/feature olur.
/**
 * @openapi
 * /discover/admin/feature:
 *   post:
 *     tags: [Discover, Admin]
 *     summary: Sunucuyu öne çıkar / kaldır
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [serverId, featured]
 *             properties:
 *               serverId: { type: string }
 *               featured: { type: boolean }
 *     responses:
 *       200: { description: Öne çıkarma durumu güncellendi }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
async function updateFeaturedServer(req: Request, res: Response): Promise<Response | void> {
  const { serverId } = req.body as { serverId?: unknown };
  const featured = parseOptionalBoolean((req.body as { featured?: unknown }).featured);
  if (typeof serverId !== 'string' || !serverId.trim()) return res.status(400).json({ error: 'serverId gerekli' });
  if (featured === undefined || featured === null) return res.status(400).json({ error: 'featured must be boolean' });

  const server = await Servers.findById(serverId);
  if (!server) return res.status(404).json({ error: 'Sunucu bulunamadı' });

  await Servers.update(serverId, {
    featured,
    featuredAt: featured ? Date.now() : null,
  });
  try { await cache.del('discover:featured:list:v2'); } catch {}
  res.json({ ok: true, serverId, featured });
}

router.post('/admin/feature', authMiddleware, capabilityOnly('servers.feature'), limits.write(), updateFeaturedServer);
adminDiscoverRouter.post('/feature', authMiddleware, capabilityOnly('servers.feature'), limits.write(), updateFeaturedServer);

export default router;
