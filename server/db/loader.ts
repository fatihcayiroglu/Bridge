// server/db/loader.ts
// PostgreSQL'i yükler.
// import db from './loader' ile kullanılır.

import logger from '../lib/logger';
import { tryRequire } from '../lib/_optional-require';
import type { PgCollection, DbRecord } from './postgres/pgCollection';
import type {
  User, Server, Member, Channel, ChannelCategory, ChannelOverride, Message,
  Invite, Role, DmConversation, DmMessage, GroupDm, GroupDmMessage,
  Thread, ThreadMessage, Bot, RefreshToken, AccountActivity, E2eeConversationRow, E2eeLogRow, WebAuthnCredential,
  NotificationPref, Friendship, Block, UserConnection, FederationActivity,
  FederationPeer, Poll, ScheduledMessage, AutomodRule, ReactionRole,
  OutgoingWebhook, ChannelWebhook, CustomEmoji, ServerGif, SoundboardSound, SoundboardUserStat,
  Podcast, PodcastEpisode, VoiceMessage, ChannelPermission, Bridge,
  StickerPackRecord, StickerPackItemRecord
} from './repositories/types/entities';

// Tüm bilinen collection'lar — noUncheckedIndexedAccess için explicit property'ler
export interface DbInstance {
  // Core
  users:                  PgCollection<User>;
  servers:                PgCollection<Server>;
  members:                PgCollection<Member>;
  channels:               PgCollection<Channel>;
  channelCategories:      PgCollection<ChannelCategory>;
  channelPermissions:     PgCollection<ChannelPermission>;
  channelOverrides:       PgCollection<ChannelOverride>;
  messages:               PgCollection<Message>;
  invites:                PgCollection<Invite>;
  roles:                  PgCollection<Role>;
  // DMs
  dmConversations:        PgCollection<DmConversation>;
  dmMessages:             PgCollection<DmMessage>;
  groupDmConversations:   PgCollection<GroupDm>;
  groupDmMembers:         PgCollection<DbRecord>;
  groupDmMessages:        PgCollection<GroupDmMessage>;
  // Threads
  threads:                PgCollection<Thread>;
  threadMessages:         PgCollection<ThreadMessage>;
  // Bots
  bots:                   PgCollection<Bot>;
  serverBots:             PgCollection<DbRecord>;
  botCommandRules:        PgCollection<DbRecord>;
  botRatings:             PgCollection<DbRecord>;
  // Auth / security
  refreshTokens:          PgCollection<RefreshToken>;
  accountActivity:        PgCollection<AccountActivity>;
  e2eeConversations:      PgCollection<E2eeConversationRow>;
  e2eeLog:                PgCollection<E2eeLogRow>;
  webauthnCredentials:    PgCollection<WebAuthnCredential>;
  auditLogs:              PgCollection<DbRecord>;
  adminLogs:              PgCollection<DbRecord>;
  // Notifications
  notifications:          PgCollection<DbRecord>;
  notificationPrefs:      PgCollection<NotificationPref>;
  notificationKeywords:   PgCollection<DbRecord>;
  pushSubscriptions:      PgCollection<DbRecord>;
  nativePushTokens:       PgCollection<DbRecord>;
  fcmTokens:              PgCollection<DbRecord>;
  unreadCounts:           PgCollection<DbRecord>;
  channelReadPositions:   PgCollection<DbRecord>;
  savedMessages:          PgCollection<DbRecord>;
  messageReports:         PgCollection<DbRecord>;
  // Social
  friendships:            PgCollection<Friendship>;
  blocks:                 PgCollection<Block>;
  userConnections:        PgCollection<UserConnection>;
  // Federation / ActivityPub
  apActivities:           PgCollection<FederationActivity>;
  apAnnounces:            PgCollection<DbRecord>;
  apDeliveryQueue:        PgCollection<DbRecord>;
  apFollows:              PgCollection<DbRecord>;
  apLikes:                PgCollection<DbRecord>;
  apMessages:             PgCollection<DbRecord>;
  apOutgoingFollows:      PgCollection<DbRecord>;
  userApKeys:             PgCollection<DbRecord>;
  serverFederationKeys:   PgCollection<DbRecord>;
  federationPeers:        PgCollection<FederationPeer>;
  federationBlacklist:    PgCollection<DbRecord>;
  federationWhitelist:    PgCollection<DbRecord>;
  // Misc features
  polls:                  PgCollection<Poll>;
  scheduledMsgs:          PgCollection<ScheduledMessage>;
  automodRules:           PgCollection<AutomodRule>;
  reactionRoles:          PgCollection<ReactionRole>;
  outgoingWebhooks:       PgCollection<OutgoingWebhook>;
  outgoingWebhookDeliveries: PgCollection<DbRecord>;
  webhooks:               PgCollection<ChannelWebhook>;
  serverEmojis:           PgCollection<CustomEmoji>;
  serverGifs:             PgCollection<ServerGif>;
  serverTemplates:        PgCollection<DbRecord>;
  serverOnboarding:       PgCollection<DbRecord>;
  onboardingCompletions:  PgCollection<DbRecord>;
  soundboard:             PgCollection<SoundboardSound>;
  soundboardUserStats:    PgCollection<SoundboardUserStat>;
  // Sticker paketleri (migrations_pg/021) — OLUŞTURMA yolu bu koleksiyonları
  // KULLANMAZ: atomiklik için ServerAssetRepository içinde withTransaction +
  // ham SQL kullanılır. Bunlar okuma/güncelleme/silme içindir.
  stickerPacks:           PgCollection<StickerPackRecord>;
  stickerPackItems:       PgCollection<StickerPackItemRecord>;
  podcastSettings:        PgCollection<Podcast>;
  podcastEpisodes:        PgCollection<PodcastEpisode>;
  voiceMessages:          PgCollection<VoiceMessage>;
  channelBridges:         PgCollection<Bridge>;
  // Boosts / marketplace
  serverAssets?:          PgCollection<DbRecord>;
  boosts?:                PgCollection<DbRecord>;
  serverEvents?:          PgCollection<DbRecord>;
  announcements?:         PgCollection<DbRecord>;
  botMarketplace?:        PgCollection<DbRecord>;
  oauthClients?:          PgCollection<DbRecord>;
  oauthTokens?:           PgCollection<DbRecord>;
  oauthCodes?:            PgCollection<DbRecord>;
  // DB internals
  /**
   * PostgreSQL havuzu — ISTEGE BAGLI.
   *
   * `NODE_ENV=test` altinda loader mock DB dondurur ve mock DB havuzu
   * VARSAYILAN OLARAK KURMAZ (bkz. tests/helpers/mockDb.ts'deki uzun not:
   * urun kodu atomik SQL yolunu `db._pool` VARLIGINA bakarak secer).
   * Zorunlu bildirmek, var olmayan bir garantiyi varmis gibi gosteriyordu.
   */
  _pool?:                 import('pg').Pool;
  _ftsSearch:             (...args: unknown[]) => unknown;
  _unifiedSearch?:        (...args: unknown[]) => unknown;
  _searchContext?:        (...args: unknown[]) => unknown;
  _transaction:           (...args: unknown[]) => unknown;
  _initSchema:            () => Promise<void>;
  /**
   * YALNIZCA `NODE_ENV=test` altinda vardir: loader o modda mock DB
   * dondurur ve mock DB durumu sifirlayabilir. Istege bagli olmasi bu
   * gercegin yazilmasidir — uretimde bu uye YOKTUR.
   */
  _reset?:                () => void;
  _sqlite:                null;
  // Allow other collections without undefined
  [key: string]:          PgCollection<object> | unknown;
}

let db: DbInstance;

if (process.env.NODE_ENV === 'test') {
  // Jest/unit tests must never try to connect to a real database.
  const mockFactory = tryRequire<{ createMockDb: () => DbInstance }>('../tests/helpers/mockDb', require);
  if (!mockFactory) {
    throw new Error('[DB] Test mock DB could not be loaded');
  }
  db = mockFactory.createMockDb();
} else if (process.env.DATABASE_URL) {
  logger.info(
    { event: 'db.mode.postgres' },
    `[DB] PostgreSQL -> ${process.env.DATABASE_URL.replace(/:[^@]+@/, ':***@')}`
  );
  type PgModule = DbInstance | { default?: DbInstance; db?: DbInstance };
  let pgModule: PgModule | null = null;

  try {
    // Bu require burada kalmalı: './postgres' yolu dist/db/loader.js konumuna göre çözülür.
    // tryRequire() lib klasöründen çalıştığı için relative path'i dist/lib/postgres olarak arar.
    pgModule = require('./postgres') as PgModule;
  } catch (err) {
    if (process.env.NODE_ENV === 'e2e' || process.env.DEBUG_OPTIONAL_REQUIRE === '1') {
      console.error('[db.loader] failed to load ./postgres', err);
    }
  }

  const pg = (pgModule as { default?: DbInstance; db?: DbInstance } | null)?.default
    ?? (pgModule as { default?: DbInstance; db?: DbInstance } | null)?.db
    ?? (pgModule as DbInstance | null);

  if (!pg || typeof pg._initSchema !== 'function' || !pg._pool) {
    logger.fatal({ event: 'db.postgres.load_failed' }, '[DB] postgres modülü yüklenemedi veya geçersiz export döndürdü.');
    process.exit(1);
  }
  db = pg;
} else {
  logger.fatal(
    { event: 'db.missing_url' },
    '[DB] HATA: DATABASE_URL tanımlı değil.\n' +
    '     .env dosyasına ekle: DATABASE_URL=postgresql://user:pass@localhost:5432/bridge\n' +
    '     Docker için: docker-compose.yml içinde otomatik ayarlanır.'
  );
  process.exit(1);
}

export default db;
