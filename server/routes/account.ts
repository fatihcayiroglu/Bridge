/**
 * @openapi
 * /account/export:
 *   get: { tags: [Account], summary: Export caller account data, responses: { '200': { description: Account export }, '403': { description: 'STEP_UP_REQUIRED (sensitive-export)' } } }
 * /account/deletion-preflight:
 *   get: { tags: [Account], summary: Check account deletion blockers, responses: { '200': { description: Deletion preflight } } }
 * /account:
 *   delete: { tags: [Account], summary: Delete caller account, responses: { '200': { description: Account deleted }, '403': { description: 'STEP_UP_REQUIRED (destructive-admin)' } } }
 */
// server/routes/account.ts — Kişisel veri dışa aktarma + hesap silme
//
// ════════════════════════════════════════════════════════════════════════════
// FAZ 6 — DIŞA AKTARMA  (GET /api/account/export)
// FAZ 5 — HESAP SİLME   (DELETE /api/account)
// ════════════════════════════════════════════════════════════════════════════
// Politika `lib/accountLifecycle.ts` içinde TEK KAYNAKTAN tanımlıdır; burada
// yalnızca uygulanır.
//
// ── SUNUCU SAHİPLİĞİ: SESSİZ DEVİR YOK, ÖKSÜZ SUNUCU YOK ──────────────────
// Canlı veritabanında 2328 sunucu 661 kullanıcıya aitti ve 503 sunucunun
// birden fazla üyesi vardı. Bir hesabı silerken sahipliği sessizce başkasına
// devretmek de, sunucuyu sahipsiz bırakmak da kabul edilemez: ikisi de
// BAŞKA insanların topluluğunu etkiler.
//
// Bu yüzden silme, sınırlı ve açık bir ÖN KOŞULA bağlıdır: kullanıcı, başka
// üyesi olan bir sunucunun sahibiyse önce devretmeli ya da sunucuyu
// silmelidir. Tek üyesi kendisi olan sunucular ise kimseyi etkilemediği için
// hesapla birlikte silinir.

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware, _invalidateTokenCache } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users, Auth } from '../db/repositories';
import db from '../db/loader';
import logger from '../lib/logger';
import { disconnectLiveUserSessions } from '../lib/sessionRevocation';
import * as bcrypt from '../lib/passwordHash';
import { LIFECYCLE } from '../lib/accountLifecycle';
import { getOwnActivity } from '../lib/gameActivity';
import { ACCESS_REQUEST_NOTE } from '../lib/personalExportPolicy';
import { readFilteredPersonalData } from '../lib/personalDataFilters';
import personalDataRequestsRouter from './personalDataRequests';
import accountLookRouter from './accountLook';
import accountSpacesRouter from './accountSpaces';
import accountProfileRouter from './accountProfile';
import accountAiKeyRouter from './accountAiKey';
import accountHandoffRouter from './accountHandoff';
import accountAgeRouter from './accountAge';
import { buildPortableIdentityExport, PortableIdentityValidationError, validatePortableIdentityV1, previewPortableIdentity, validatePortableImportExpectedFields, portableImportProposedFields } from '../lib/portableIdentity';
import { evaluateStepUp, factorsOf, requiredLevel, requireStepUp } from '../lib/stepUp';
import {
  eraseAccountData, existingTables, ownershipBlockers, releaseAfterErasure, tableColumns,
  type TransactionRunner,
} from '../lib/accountDeletion';

const router = express.Router();

type Pool = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
};
function pool(): Pool | null {
  const p = (db as unknown as { _pool?: Pool })._pool;
  return p && typeof p.query === 'function' ? p : null;
}

// ════════════════════════════════════════════════════════════════════════════
// FAZ 6 — KİŞİSEL VERİ DIŞA AKTARMA
// ════════════════════════════════════════════════════════════════════════════
// ASLA DIŞA AKTARILMAZ: parola hash'i, 2FA sırrı/yedek kodları, e-posta
// doğrulama jetonu, yenileme jetonları, OAuth jetonları, WebAuthn kayıtları,
// ActivityPub ÖZEL anahtarı, push abonelik anahtarları, webhook/bot sırları.
//
// Bu liste POZİTİF'tir: hangi sütunların çıkacağı tek tek yazılır. Negatif
// bir kara liste, şemaya yeni bir sır sütunu eklendiğinde SESSİZCE sızdırır.
const PROFILE_FIELDS = [
  '_id', 'username', 'displayName', 'avatarColor', 'avatarUrl', 'status',
  'presenceVisibility', 'bio', 'website', 'location', 'pronouns',
  'bannerColor', 'bannerUrl', 'statusText', 'statusEmoji', 'email',
  'emailVerified', 'emailPending', 'twoFactorEnabled', 'isAdmin', 'dmPrivacy', 'createdAt',
  // Migration 102: the user's own friend-suggestion choice (X-P10-B / X-P10-I portability).
  'friendSuggestions',
  // Migration 107: the user's avatar in the social world.
  'worldAppearance',
  // Migration 122: the look they keep for their other devices.
  'savedLook',
  // Migration 128: the spaces they keep for their other devices.
  'savedSpaces',
  // Migration 129: what they are open to, and when their status goes.
  'intent', 'statusExpiresAt',
  // Migration 130: the Labs channel and features they chose.
  'labs',
  // Migration 132: the other faces of the profile and who may see its fields.
  'facets', 'profileAudience',
  // Migration 133: whether clipboard text may go to another device.
  'continuity',
  // Migration 134: pages the person showed to be theirs.
  'verifiedLinks',
  // Migration 138: since when they are listed as a creator in Discover, and whether staff took the listing out.
  'creatorListedAt', 'creatorHeldAt',
] as const;

type PollRow = Record<string, unknown> & { _id: string; options?: unknown };
type PollOption = { id?: unknown; text?: unknown; votes?: unknown };
const pollOptions = (row: PollRow): PollOption[] =>
  (Array.isArray(row.options) ? row.options : []).filter((o): o is PollOption => !!o && typeof o === 'object');
const voters = (o: PollOption): unknown[] => (Array.isArray(o.votes) ? o.votes : []);

/** A poll the caller created, with vote counts instead of the voters' ids (other people's data). */
export function exportOwnPoll(row: PollRow): Record<string, unknown> {
  return { ...row, options: pollOptions(row).map(o => ({ id: o.id, text: o.text, voteCount: voters(o).length })) };
}

/** The caller's own vote in a poll: which options they chose, without anyone else's choices. */
export function exportOwnPollVote(row: PollRow, userId: string): Record<string, unknown> {
  return {
    pollId: row._id, serverId: row.serverId ?? null, channelId: row.channelId ?? null, question: row.question ?? null,
    optionIds: pollOptions(row).filter(o => voters(o).includes(userId)).map(o => o.id),
  };
}

/** Yalnızca ÇAĞIRANIN kendi satırlarını çeken dışa aktarma kaynakları. */
const EXPORT_SOURCES: Array<{ key: string; table: string; column: string; columns?: string[] }> = [
  { key: 'memberships',        table: 'members',            column: 'userId' },
  { key: 'messages',           table: 'messages',           column: 'userId' },
  { key: 'directMessages',     table: 'dm_messages',        column: 'userId' },
  { key: 'groupDmMessages',    table: 'group_dm_messages',  column: 'userId' },
  { key: 'threadMessages',     table: 'thread_messages',    column: 'userId' },
  { key: 'savedMessages',      table: 'saved_messages',     column: 'userId' },
  { key: 'securityActivity',   table: 'account_activity',   column: 'userId' },
  // Migration 145: the sessions the person marked as their own device, with the names they gave them.
  { key: 'trustedDevices',     table: 'trusted_sessions',   column: 'userId', columns: ['family', 'name', 'trustedAt'] },
  { key: 'notificationPrefs',  table: 'notification_prefs', column: 'userId' },
  { key: 'notificationKeywords', table: 'notification_keywords', column: 'userId' },
  { key: 'channelReadPositions', table: 'channel_read_positions', column: 'userId' },
  { key: 'uploads',            table: 'uploads',            column: 'userId' },
  { key: 'badges',             table: 'user_badges',        column: 'userId' },
  { key: 'boosts',             table: 'server_boosts',      column: 'userId' },
  { key: 'ownedServers',       table: 'servers',            column: 'ownerId' },
  { key: 'scheduledMessages',  table: 'scheduled_msgs',     column: 'userId' },
  // X-P10-C: the user's own event answers and invitations (the events themselves belong to the community).
  { key: 'eventRsvps',         table: 'server_event_rsvp',  column: 'user_id' },
  // Game SDK grants without the token hash.
  { key: 'gameGrants',         table: 'game_sdk_grants',    column: 'userId',
    columns: ['_id', 'gameId', 'scopes', 'visibility', 'createdAt', 'expiresAt', 'lastUsedAt'] },
  // Packages of the marketplace: what the person installed, published and reported.
  { key: 'marketplaceInstalls', table: 'marketplace_installs', column: 'userId',
    columns: ['_id', 'packageId', 'permissions', 'createdAt', 'updatedAt'] },
  { key: 'marketplacePublisher', table: 'marketplace_publishers', column: 'userId',
    columns: ['_id', 'handle', 'name', 'publicKey', 'domain', 'verifiedAt', 'suspendedAt', 'reason', 'createdAt'] },
  { key: 'marketplaceReports', table: 'marketplace_reports', column: 'reporterId',
    columns: ['_id', 'packageId', 'version', 'reason', 'detail', 'createdAt', 'closedAt'] },
  { key: 'eventInvitations',   table: 'server_event_invitations', column: 'user_id' },
  // P10 (2026-12-09): the caller's own voice messages, group-DM memberships and the podcast episodes they
  // published were missing. Polls are handled below: their options hold other people's votes.
  { key: 'voiceMessages',      table: 'voice_messages',     column: 'userId' },
  { key: 'groupDmMemberships', table: 'group_dm_members',   column: 'userId' },
  { key: 'podcastEpisodes',    table: 'podcast_episodes',   column: 'createdBy' },
  // P10 (2026-12-10): the person's own rows that had no export decision (lib/personalExportPolicy.ts lists what
  // stays out and why). Tables that could gain a secret column are read through a fixed column list.
  { key: 'linkedAccounts',     table: 'user_connections',   column: 'userId',
    columns: ['_id', 'platform', 'handle', 'verified', 'createdAt'] },
  { key: 'ownedGroupDms',      table: 'group_dm_conversations', column: 'ownerId',
    columns: ['_id', 'name', 'ownerId', 'iconUrl', 'createdAt'] },
  { key: 'threadsCreated',     table: 'threads',            column: 'createdBy' },
  { key: 'eventsCreated',      table: 'server_events',      column: 'creator_id' },
  { key: 'federatedFollowRequests', table: 'ap_outgoing_follows', column: 'fromUserId',
    columns: ['_id', 'targetActorUrl', 'accepted', 'acceptedAt', 'createdAt'] },
  { key: 'botRatings',         table: 'bot_ratings',        column: 'userId' },
  { key: 'onboardingAnswers',  table: 'onboarding_completions', column: 'userId' },
  { key: 'unreadCounts',       table: 'unread_counts',      column: 'userId' },
  { key: 'soundboardStats',    table: 'soundboard_user_stats', column: 'userId' },
  { key: 'channelFollowsCreated', table: 'channel_follows', column: 'followedByUserId' },
  { key: 'canvasStrokes',      table: 'canvas_strokes',     column: 'userId' },
  // The person's own access requests (migration 106), without the operator who closed them.
  { key: 'personalDataRequests', table: 'personal_data_requests', column: 'userId',
    columns: ['_id', 'categories', 'status', 'resolution', 'createdAt', 'dueAt', 'closedAt'] },
  // Appeals against moderation, without who decided them.
  { key: 'moderationAppeals',  table: 'moderation_appeals', column: 'appellantId',
    columns: ['_id', 'serverId', 'decisionId', 'action', 'statement', 'appealState', 'decidedAt', 'submittedAt', 'resolvedAt',
              'reasonCode', 'answer'] },
  // Of the pages of channels what the person wrote last: the words that are there now, and earlier versions.
  { key: 'channelPages',       table: 'channel_pages',      column: 'updatedBy',
    columns: ['_id', 'serverId', 'channelId', 'title', 'body', 'tags', 'version', 'updatedAt'] },
  { key: 'channelPageVersions', table: 'channel_page_versions', column: 'savedBy' },
  { key: 'channelTasks',       table: 'channel_tasks',      column: 'createdBy',
    columns: ['_id', 'serverId', 'channelId', 'title', 'done', 'status', 'dueAt', 'createdAt', 'updatedAt'] },
  // Migration 131: the person's own notes, whole.
  { key: 'personalNotes',      table: 'personal_notes',     column: 'ownerId',
    columns: ['_id', 'title', 'body', 'tags', 'version', 'createdAt', 'updatedAt'] },
  // Migration 135: the forms the person made, and their own answers to any form.
  { key: 'channelForms',       table: 'channel_forms',      column: 'createdBy',
    columns: ['_id', 'serverId', 'channelId', 'title', 'description', 'questions', 'anonymous', 'closed', 'createdAt', 'updatedAt'] },
  { key: 'channelFormResponses', table: 'channel_form_responses', column: 'userId',
    columns: ['formId', 'answers', 'createdAt', 'updatedAt'] },
  // Migration 136: the person's own playlists and albums, their play history setting and the history itself.
  { key: 'mediaCollections',   table: 'media_collections',  column: 'userId',
    columns: ['_id', 'kind', 'name', 'items', 'channelId', 'createdAt', 'updatedAt'] },
  { key: 'mediaSettings',      table: 'media_settings',     column: 'userId', columns: ['history'] },
  { key: 'mediaHistory',       table: 'media_history',      column: 'userId', columns: ['source', 'ref', 'title', 'at'] },
  // Migration 137: whether the person asked to be told of incidents.
  { key: 'incidentSubscription', table: 'incident_subscriptions', column: 'userId', columns: ['createdAt'] },
  // Migration 139: the person's own AI key: which provider and model, and its last four characters, never the key.
  { key: 'personalAiKey',      table: 'personal_ai_keys',   column: 'userId', columns: ['provider', 'model', 'lastFour', 'createdAt'] },
  // Migration 133: offers between the person's own devices that still wait (each lasts a minute).
  { key: 'handoffs',           table: 'handoffs',           column: 'userId',
    columns: ['_id', 'kind', 'fromClient', 'payload', 'createdAt', 'expiresAt'] },
  { key: 'gameResults',        table: 'game_result_players', column: 'userId' },
  { key: 'gameTournaments',    table: 'game_tournament_players', column: 'userId' },
  { key: 'gameTournamentWins', table: 'game_tournament_wins', column: 'winnerId' },
  { key: 'gameTournamentsCreated', table: 'game_tournaments', column: 'createdBy' },
  // Feedback the person sent and allowed to be answered about (without an answer allowed it has no account).
  { key: 'feedback', table: 'feedback', column: 'userId',
    columns: ['_id', 'kind', 'area', 'body', 'diagnostics', 'createdAt', 'closedAt'] },
  { key: 'feedbackReplies', table: 'feedback_replies', column: 'authorId',
    columns: ['_id', 'feedbackId', 'fromSupport', 'body', 'createdAt'] },
  // Parental controls: the links where the person is the teen, and where they are the guardian.
  { key: 'guardianLinksAsTeen', table: 'guardian_links', column: 'teenId',
    columns: ['_id', 'guardianId', 'linkState', 'lockDmFriends', 'lockSuggestionsOff', 'createdAt', 'activeAt', 'endedAt'] },
  { key: 'guardianLinksAsGuardian', table: 'guardian_links', column: 'guardianId',
    columns: ['_id', 'teenId', 'linkState', 'lockDmFriends', 'lockSuggestionsOff', 'createdAt', 'activeAt', 'endedAt'] },
  { key: 'platformRoles',      table: 'platform_role_grants', column: 'userId',
    columns: ['roleId', 'grantedAt', 'expiresAt'] },
  // Encrypted conversations: when and where the person wrote. Only their own devices can read what.
  { key: 'encryptionDevices',  table: 'e2ee_devices',       column: 'userId',
    columns: ['_id', 'client', 'createdAt'] },
  { key: 'encryptedMessages',  table: 'e2ee_log',           column: 'senderUser',
    columns: ['conversationId', 'position', 'change', 'createdAt'] },
  { key: 'encryptedFiles',     table: 'e2ee_files',         column: 'senderUser',
    columns: ['_id', 'conversationId', 'createdAt'] },
  // P7 B5: an allowlist. A report's evidence snapshot (migration 085) is the
  // REPORTED author's message and name — another person's data, shown only to
  // the channel's moderators — so it is not part of the reporter's export.
  { key: 'messageReports',     table: 'message_reports',    column: 'reporterId',
    columns: ['_id', 'serverId', 'channelId', 'messageId', 'threadId', 'reporterId', 'reason', 'detail',
              'status', 'createdAt', 'resolvedAt', 'resolvedBy', 'resolution'] },
];

// GET /api/account/portable-export — P7 C1 (identity subset only).
// The existing /export is the comprehensive personal-data archive; it is not
// safe to import it wholesale into a different Bridge installation.
// Reuse the exact sensitive-export step-up action for both download routes.
/**
 * @openapi
 * /account/portable-export:
 *   get: { tags: [Account], summary: Export versioned portable identity subset (not yet importable), responses: { '200': { description: Portable profile with SHA-256 digest }, '403': { description: 'STEP_UP_REQUIRED (sensitive-export)' } } }
 */
router.get('/portable-export', authMiddleware, limits.write(), requireStepUp('account.export'), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  try {
    const user = await Users.findById(userId) as Record<string, unknown> | null;
    if (!user) return res.status(404).json({ error: 'User not found' });
    const portable = buildPortableIdentityExport(userId, user);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment; filename="bridge-portable-identity-v1.json"');
    logger.info({ userId, event: 'account.portable_export.generated' }, 'Taşınabilir kimlik dosyası oluşturuldu.');
    return res.status(200).json(portable);
  } catch (err) {
    logger.error({ err, userId, event: 'account.portable_export.failed' }, 'Taşınabilir kimlik dışa aktarımı başarısız.');
    return res.status(500).json({ error: 'Portable identity export failed' });
  }
});

// POST /api/account/portable-import/preview — P7 C3 read-only migration preflight.
/**
 * @openapi
 * /account/portable-import/preview:
 *   post: { tags: [Account], summary: Validate portable identity JSON v1 and preview a target-account mapping without changing anything, responses: { '200': { description: Read-only mapping and field differences }, '403': { description: 'STEP_UP_REQUIRED (sensitive-export)' }, '422': { description: Invalid format or checksum } } }
 */
router.post('/portable-import/preview', authMiddleware, limits.write(), requireStepUp('account.export'), async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const userId = castAuthed(req).user.id;
  try {
    // Parsing and validation must happen before reading target profile state.
    const portable = validatePortableIdentityV1(req.body);
    const target = await Users.findById(userId) as Record<string, unknown> | null;
    if (!target) return res.status(404).json({ error: 'User not found' });
    // There are deliberately no write calls and no imported identifiers
    // accepted by this endpoint. Only a field-by-field preview is returned.
    return res.status(200).json(previewPortableIdentity(portable, userId, target));
  } catch (err) {
    if (err instanceof PortableIdentityValidationError) {
      return res.status(422).json({ code: err.code, error: err.message });
    }
    logger.error({ err, userId, event: 'account.portable_import_preview.failed' }, 'Taşınabilir profil önizlemesi başarısız.');
    return res.status(500).json({ error: 'Portable identity preview failed' });
  }
});

// POST /api/account/portable-import/apply — P7 C3 strict profile-only import.
// The single conditional UPDATE is atomic on PostgreSQL. Concurrent edits and
// accounts deleted since preview cannot be silently overwritten. No username,
// sourceUserId, memberships, credentials, media or messaging are ever written.
/**
 * @openapi
 * /account/portable-import/apply:
 *   post: { tags: [Account], summary: Explicitly apply a validated portable profile to the signed-in account with stale-preview detection, responses: { '200': { description: Applied positive-listed profile fields }, '400': { description: Confirmation or request shape missing }, '403': { description: 'STEP_UP_REQUIRED (account-security)' }, '409': { description: Destination profile changed since preview }, '422': { description: Invalid portable v1 document or expected-state schema } } }
 */
router.post('/portable-import/apply', authMiddleware, limits.write(), requireStepUp('account.import'), async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const userId = castAuthed(req).user.id;
  const requestBody = req.body as unknown;
  if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
    return res.status(400).json({ error: 'Portable import requires a document, expected fields and explicit confirmation' });
  }
  const body = requestBody as Record<string, unknown>;
  if (Object.keys(body).length !== 4 ||
      !['document', 'expected', 'confirm', 'targetUserId'].every(key => Object.prototype.hasOwnProperty.call(body, key)) ||
      typeof body.targetUserId !== 'string' || body.targetUserId.length === 0 ||
      body.confirm !== 'APPLY_PORTABLE_PROFILE') {
    return res.status(400).json({ error: 'Explicit targetUserId, APPLY_PORTABLE_PROFILE confirmation and exact request shape required' });
  }
  // A step-up challenge can outlive the initiating login. apiFetch may retry
  // after token refresh; the fresh bearer may then belong to ANOTHER account.
  // Never reinterpret a preview for A as permission to update account B, even
  // if B's six profile fields coincidentally match A's expected snapshot.
  if (body.targetUserId !== userId) {
    return res.status(409).json({
      code: 'PORTABLE_TARGET_ACCOUNT_CHANGED',
      error: 'The signed-in target account changed; reselect and preview the file',
    });
  }

  try {
    const portable = validatePortableIdentityV1(body.document);
    const expected = validatePortableImportExpectedFields(body.expected);
    const proposed = portableImportProposedFields(portable, expected);
    const p = pool();
    if (!p) return res.status(503).json({ error: 'Portable import requires PostgreSQL' });

    // PostgreSQL rechecks the six predicates while acquiring the row lock.
    // A changed/deleted profile produces 0 rows and NO PARTIAL WRITE. Avoid
    // select-then-write races and forbid request-controlled SQL identifiers.
    const fields = ['displayName', 'bio', 'website', 'pronouns', 'avatarColor', 'bannerColor'] as const;
    const names = fields.map(name => `"${name}"`);
    const setSql = names.map((name, index) => `${name}=$${index + 2}`).join(', ');
    const matchSql = names.map((name, index) => `COALESCE(${name}, '')=$${index + 8}`).join(' AND ');
    const values: unknown[] = [
      userId,
      ...fields.map(name => proposed[name]),
      ...fields.map(name => expected[name]),
    ];
    const changed = fields.filter(name => proposed[name] !== expected[name]);
    const result = await p.query<{ _id: string }>(
      `UPDATE users SET ${setSql} WHERE _id=$1 AND ${matchSql} RETURNING _id`, values,
    );
    if (result.rows.length !== 1) {
      return res.status(409).json({ code: 'PORTABLE_PROFILE_CONFLICT', error: 'The target profile changed; preview the file again before applying' });
    }
    logger.info({ userId, event: 'account.portable_import.applied', changedFields: changed },
      'Taşınabilir profil alanları hedef hesaba uygulandı.');
    return res.status(200).json({
      ok: true, applied: true, format: portable.format, version: portable.version,
      targetUserId: userId, appliedFields: changed,
      preserved: ['username', 'sourceUserId', 'email', 'credentials', 'memberships', 'media', 'messages'],
    });
  } catch (err) {
    if (err instanceof PortableIdentityValidationError) {
      return res.status(422).json({ code: err.code, error: err.message });
    }
    logger.error({ err, userId, event: 'account.portable_import.failed' },
      'Taşınabilir profil içe aktarılamadı.');
    return res.status(500).json({ error: 'Portable profile import failed without partial writes' });
  }
});

// GET /api/account/export
// P7 B2: the export is the whole account history — a `sensitive-export` step-up
// proof is required, so a stolen session cannot exfiltrate it.
router.get('/export', authMiddleware, limits.write(), requireStepUp('account.export'), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Export requires PostgreSQL' });

  try {
    const user = await Users.findById(_u.id) as Record<string, unknown> | null;
    if (!user) return res.status(404).json({ error: 'User not found' });

    const profile: Record<string, unknown> = {};
    for (const f of PROFILE_FIELDS) profile[f] = user[f] ?? null;

    const present = await existingTables(p);
    const data: Record<string, unknown> = {};

    for (const src of EXPORT_SOURCES) {
      if (!present.has(src.table)) { data[src.key] = []; continue; }
      const cols = await tableColumns(p, src.table);
      if (!cols.has(src.column)) { data[src.key] = []; continue; }
      // KAPSAM: her sorgu ÇAĞIRANIN kimliğiyle daraltılır. `columns` varsa yalnızca
      // o sütunlar seçilir (sabit liste; kullanıcı girdisi değil).
      const projection = src.columns
        ? src.columns.filter(c => cols.has(c)).map(c => `"${c}"`).join(', ')
        : '*';
      // None of the listed columns exists on this schema: nothing safe to select (never fall back to '*').
      if (!projection) { data[src.key] = []; continue; }
      const { rows } = await p.query(
        `SELECT ${projection} FROM "${src.table}" WHERE "${src.column}" = $1 LIMIT 50000`, [_u.id],
      );
      data[src.key] = rows;
    }

    // Sosyal graf: iki yönlü olduğu için ayrı ele alınır.
    if (present.has('friendships')) {
      const { rows } = await p.query(
        `SELECT * FROM friendships WHERE "userId"=$1 OR "friendId"=$1 LIMIT 50000`, [_u.id]);
      data.friendships = rows;
    }
    if (present.has('blocks')) {
      // Yalnızca ÇAĞIRANIN kurduğu engeller. Kimin ONU engellediği BAŞKA
      // kullanicilarin verisidir ve sizdirilmaz.
      const { rows } = await p.query(
        `SELECT * FROM blocks WHERE "blockerId"=$1 LIMIT 50000`, [_u.id]);
      data.blocksCreated = rows;
    }
    // P10 (2026-12-09): polls. Each option lists every voter's id, so whole rows would disclose other people's
    // votes: the caller's own polls are exported with counts, and the caller's own votes as option ids.
    if (present.has('polls')) {
      const { rows: created } = await p.query<PollRow>(
        `SELECT * FROM polls WHERE "createdBy"=$1 LIMIT 50000`, [_u.id]);
      data.pollsCreated = created.map(exportOwnPoll);
      const { rows: voted } = await p.query<PollRow>(
        `SELECT * FROM polls WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(options) o WHERE o->'votes' ? $1) LIMIT 50000`,
        [_u.id]);
      data.pollVotes = voted.map(row => exportOwnPollVote(row, _u.id));
    }

    // P10 (2026-12-10): client error reports, federation records and received notifications, privacy-filtered
    // through explicit field allowlists (lib/personalDataFilters.ts). Withheld fields are named per record.
    Object.assign(data, await readFilteredPersonalData(p, present, t => tableColumns(p, t), _u.id));

    // X-P8-D / P10-04: the user's current game and listening activity (short-lived cache, 6 h TTL). The export
    // does not fail if that cache is unavailable; it says so instead.
    let activityNote: string | null = null;
    try {
      data.activity = { game: await getOwnActivity(_u.id, 'game'), listening: await getOwnActivity(_u.id, 'listening') };
    } catch {
      data.activity = null;
      activityNote = 'Current game/listening activity could not be read (presence store unavailable); it expires within 6 hours.';
    }

    logger.info({ userId: _u.id, event: 'account.export.generated' }, 'Kişisel veri dışa aktarıldı.');

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="bridge-export-${_u.id}.json"`);
    return res.status(200).json({
      format: 'bridge-personal-export',
      version: 1,
      generatedAt: new Date().toISOString(),
      userId: _u.id,
      profile,
      data,
      notes: {
        excluded: [
          'password hash', 'two-factor secret and backup codes',
          'email verification token', 'refresh tokens', 'OAuth tokens',
          'WebAuthn credentials', 'ActivityPub private key',
          'push subscription keys', 'webhook and bot secrets',
        ],
        scope: 'Only data belonging to the requesting user is included.',
        withheld: ACCESS_REQUEST_NOTE,
        encrypted: 'What was said in encrypted conversations is not here: the server cannot read it. '
          + 'The desktop app makes a backup of it on a device that can.',
        ...(activityNote ? { activity: activityNote } : {}),
      },
    });
  } catch (err) {
    logger.error({ err, userId: _u.id, event: 'account.export.failed' }, 'Dışa aktarma başarısız.');
    return res.status(500).json({ error: 'Export failed' });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// FAZ 5 — HESAP SİLME
// ════════════════════════════════════════════════════════════════════════════

// Politikanın uygulayıcısı `lib/accountDeletion.ts`tir; yönetici silmesi de AYNI kodu
// kullanır (Final21 Faz 19). Burada yalnızca kişinin kendi isteğinin koşulları vardır.

// GET /api/account/deletion-preflight — silmeden ÖNCE ne olacağını göster.
router.get('/deletion-preflight', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Requires PostgreSQL' });
  try {
    const blockers = await ownershipBlockers(p, _u.id);
    return res.json({
      canDelete: blockers.length === 0,
      blockers,
      policy: LIFECYCLE.map(r => ({ table: r.table, disposition: r.disposition, why: r.why })),
    });
  } catch (err) {
    logger.error({ err, userId: _u.id, event: 'account.preflight.failed' }, 'Preflight başarısız.');
    return res.status(500).json({ error: 'Preflight failed' });
  }
});

// DELETE /api/account
router.delete('/', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const _u = castAuthed(req).user;
  const p = pool();
  if (!p) return res.status(503).json({ error: 'Requires PostgreSQL' });

  const { password, confirm } = (req.body ?? {}) as { password?: string; confirm?: string };

  // ── Açık onay ────────────────────────────────────────────────────────────
  // Yanlışlıkla tetiklenen bir DELETE geri alınamaz. Niyet ACIKÇA belirtilir.
  if (confirm !== 'DELETE') {
    return res.status(400).json({ error: 'Confirmation required', expected: { confirm: 'DELETE' } });
  }

  // ── Yakın kimlik doğrulama ───────────────────────────────────────────────
  // Çalınmış/ödünç alınmış bir oturum, hesabı silmeye YETMEMELİDİR.
  // P7 B2: a password that is SUPPLIED is always verified, exactly as before —
  // a step-up grant never makes a wrong one acceptable. Then:
  //   · a `destructive-admin` grant at the account's level is a fresh proof;
  //   · without one, the correct inline password suffices where a password IS
  //     the account's sign-in strength (no 2FA);
  //   · an account with 2FA needs a level-2 grant (its password alone never was
  //     its full strength);
  //   · an SSO-only account — no password, unable to delete itself before B2 —
  //     sends no password and uses the grant its sign-in returned.
  const user = await Users.findById(_u.id) as { password?: string; twoFactorEnabled?: unknown; tokenVersion?: unknown } | null;
  if (!user) return res.status(404).json({ error: 'User not found' });
  const suppliedPassword = typeof password === 'string' && password.length > 0;
  if (suppliedPassword && !(await bcrypt.compare(password, String(user.password ?? '')))) {
    logger.warn({ userId: _u.id, event: 'account.delete.bad_password' }, 'Silme reddedildi: parola hatalı.');
    // 400, 401 DEĞİL (Final21 Faz 19): 401 "oturum geçersiz" demektir. İstemcinin apiFetch'i
    // 401'de jetonu yeniler, isteği (parolayla birlikte) TEKRAR gönderir, yine 401 alınca
    // yenilemeyi kapatıp OTURUMU KAPATIR — yanlış yazılan bir parola kişiyi dışarı atardı.
    // Parola değişimi ve 2FA uçları da yanlış parolayı 400 ile bildirir.
    return res.status(400).json({ error: 'Password incorrect' });
  }
  let decision: Awaited<ReturnType<typeof evaluateStepUp>>;
  try {
    decision = await evaluateStepUp(req, _u.id, 'account.delete');
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), userId: _u.id, event: 'step_up.check_failed' }, 'Step-up check unavailable');
    return res.status(503).json({ error: 'STEP_UP_UNAVAILABLE', action: 'account.delete' });
  }
  if (!decision.allowed) {
    if (decision.status === 401) return res.status(401).json(decision.body);
    const factors = factorsOf(user);
    if (!factors.password || requiredLevel(factors) > 1) return res.status(403).json(decision.body);
    if (!suppliedPassword) return res.status(400).json({ error: 'Password confirmation required' });
  }

  try {
    const blockers = await ownershipBlockers(p, _u.id);
    if (blockers.length > 0) {
      // SESSİZ DEVİR YOK. Kullanıcıya tam olarak ne yapması gerektiği söylenir.
      return res.status(409).json({
        error: 'Ownership transfer required before deletion',
        blockers,
        remedy: 'Transfer ownership or delete these first, then retry.',
      });
    }

    const transaction = (db as unknown as { _transaction: TransactionRunner })._transaction;
    const { applied, plan } = await eraseAccountData(p, transaction, _u.id);

    // ── Yetki iptali ─────────────────────────────────────────────────────
    // Kullanıcı satırı artık yok: erişim jetonu `tokenVersion` bulunamadığı
    // için reddedilir — ANCAK yalnızca süreç içi sürüm önbelleği de
    // boşaltılırsa. Tek düğümde (REDIS_URL yok) önbellek 30 sn tutulur ve
    // silinmiş hesabın jetonu bu süre boyunca kimlik doğrulamaya devam
    // ediyordu (P3: `GET /api/me` silmeden hemen sonra 401 yerine 404).
    _invalidateTokenCache(_u.id);
    await Auth.revokeAllForUser(_u.id).catch(() => { /* satırlar zaten silindi */ });
    await disconnectLiveUserSessions(_u.id, 'account_deleted');

    // ── Profil görselleri ve önbellek ────────────────────────────────────
    // İşlem tamamlandı: kişinin artık hiçbir kaydın başvurmadığı profil görselleri silinir.
    // Dosya silinemezse hesap silme GERİ ALINMAZ (veritabanı yetkilidir); olay kaydedilir.
    const assets = await releaseAfterErasure(p, plan, (url, err) => {
      logger.error({ err, userId: _u.id, url, event: 'account.delete.asset_release_failed' },
        'Hesap silindi ama bir profil görseli silinemedi.');
    });

    logger.info(
      { userId: _u.id, tables: applied.length, repliesScrubbed: plan.repliesScrubbed, assets, event: 'account.deleted' },
      'Hesap silindi.',
    );
    return res.status(200).json({ ok: true, deleted: true, applied, profileAssets: assets });
  } catch (err) {
    logger.error({ err, userId: _u.id, event: 'account.delete.failed' }, 'Hesap silme başarısız.');
    return res.status(500).json({ error: 'Deletion failed' });
  }
});

// P10 (2026-12-10): personal-data access requests for what the export withholds.
router.use('/data-requests', personalDataRequestsRouter);
router.use('/look', accountLookRouter);
router.use('/spaces', accountSpacesRouter);
router.use('/profile-faces', accountProfileRouter);
// D10-13-03: a person's own AI key (routes/accountAiKey.ts).
router.use('/ai-key', accountAiKeyRouter);
router.use('/handoff', accountHandoffRouter);
router.use('/age', accountAgeRouter);

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
// The assignment above replaces the exports object: re-attach the named export helpers (P10, 2026-12-09).
module.exports.exportOwnPoll = exportOwnPoll;
module.exports.exportOwnPollVote = exportOwnPollVote;
