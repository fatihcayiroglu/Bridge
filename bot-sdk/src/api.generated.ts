// bot-sdk/src/api.generated.ts — made by scripts/generate-api-sdk.mjs from docs/api/openapi.yaml. Do not edit:
// change the description and run `node scripts/generate-api-sdk.mjs` (npm run generate:openapi-runtime does too).
/* eslint-disable */

/** The API version this was made from. */
export const API_VERSION = "1.125.0";

/** The shared shapes of the description (components/schemas). */
export interface Schemas {
  AiPreview: { purpose: "summary" | "translation" | "reply-suggestions" | "community-suggestions" | "question" | "pages-question" | "assistant"; provider: string; parts: Array<{ label: "messages" | "question" | "text" | "pages" | "history" | "interests" | "about-you" | "communities"; text: string }>; chars: number; digest: string };
  ErrorResponse: { error: string; code?: string; details?: { [key: string]: unknown } };
  RegisterRequest: { birthDate: string; username: string; password: string; email?: string; captchaToken?: string };
  LoginRequest: { username: string; password: string; totp_code?: string };
  AuthResponse: { token?: string; user?: Schemas["User"]; stepUp?: Schemas["StepUpSignIn"] };
  StepUpScope: "account-security" | "sensitive-export" | "destructive-admin" | "moderation-burst";
  StepUpGrant: { scope?: Schemas["StepUpScope"]; token?: string; level?: 1 | 2; method?: "password" | "totp" | "backup_code" | "passkey" | "sso"; expiresAt?: number; ttlMs?: number };
  StepUpSignIn: { level?: number; method?: string; expiresAt?: number; ttlMs?: number; grants?: { [key: string]: string | undefined } };
  StepUpRequired: { error: "STEP_UP_REQUIRED"; action: string; scope: Schemas["StepUpScope"]; reasons: Array<"step_up_missing" | "step_up_expired" | "step_up_invalid" | "step_up_revoked" | "step_up_other_account" | "step_up_level" | "step_up_scope_mismatch" | "moderation_burst" | "invite_burst" | "step_up_locked">; why?: string; level: number; methods: Array<"password" | "totp" | "backup_code" | "sign_in">; ttlMs?: number };
  User: { _id?: string; username?: string; email?: string; avatarUrl?: string | null; avatarColor?: string; bio?: string | null; status?: "online" | "idle" | "dnd" | "offline" | null; customStatus?: string | null; createdAt?: number; twoFactorEnabled?: boolean; e2ePublicKey?: string | null };
  PublicUser: { _id?: string; username?: string; avatarUrl?: string | null; avatarColor?: string; bio?: string | null; status?: string | null; customStatus?: string | null; createdAt?: number };
  UpdateUserRequest: { bio?: string; customStatus?: string; status?: "online" | "idle" | "dnd" | "offline"; email?: string };
  Server: { _id?: string; name?: string; description?: string | null; iconUrl?: string | null; bannerUrl?: string | null; ownerId?: string; isPublic?: boolean; isVerified?: boolean; memberCount?: number; category?: string | null; region?: string | null; createdAt?: number; channels?: Array<Schemas["Channel"]>; roles?: Array<Schemas["Role"]> };
  CreateServerRequest: { name: string; description?: string; isPublic?: boolean; region?: string };
  UpdateServerRequest: { name?: string; description?: string; isPublic?: boolean };
  Channel: { _id?: string; name?: string; serverId?: string; type?: "text" | "voice" | "video" | "announcement" | "stage" | "forum"; position?: number; topic?: string | null; nsfw?: boolean; slowMode?: number; parentId?: string | null; e2eeEnabled?: boolean; createdAt?: number };
  UpdateChannelRequest: { name?: string; topic?: string; nsfw?: boolean; slowMode?: number; position?: number };
  Message: { _id?: string; channelId?: string; serverId?: string; userId?: string; content?: string | null; type?: "default" | "system" | "reply" | "thread_start"; attachments?: Array<Schemas["Attachment"]>; reactions?: { [key: string]: Array<string> | undefined }; editedAt?: number | null; createdAt?: number; encrypted?: boolean };
  SendMessageRequest: { content?: string; attachments?: Array<string>; replyTo?: string; encrypted?: boolean; ciphertext?: string };
  Attachment: { url?: string; fileName?: string; mimeType?: string; size?: number };
  Member: { userId?: string; username?: string; avatarUrl?: string | null; roles?: Array<string>; nickname?: string | null; joinedAt?: number };
  Role: { _id?: string; name?: string; color?: string | null; position?: number; permissions?: number; hoist?: boolean; mentionable?: boolean };
  SearchResult: { _id?: string; type?: "message" | "member" | "channel" | "file"; content?: string | null; username?: string | null; channelName?: string | null; fileName?: string | null; authorUsername?: string | null; channelId?: string | null; createdAt?: number | null; score?: number | null };
  BanRequest: { userId: string; reason?: string; deleteMessageDays?: number };
  TimeoutRequest: { userId: string; duration: number; reason?: string };
  ReadinessResult: { status?: "ok" | "degraded"; postgres?: "ok" | "error"; redis?: "ok" | "error"; uptime?: number };
  Webhook: { _id?: string; serverId?: string; channelId?: string; name?: string; token?: string; avatar?: string | null; active?: boolean; createdAt?: number };
  CreateWebhookRequest: { name: string; channelId: string; avatar?: string | null };
  UpdateWebhookRequest: { name?: string; channelId?: string; active?: boolean; avatar?: string | null };
  WebhookTriggerRequest: { content?: string; username?: string; avatar_url?: string | null; embeds?: Array<{ title?: string; description?: string; color?: number; url?: string; timestamp?: string }> };
  PluginEntry: { _id?: string; pluginId?: string; name?: string; description?: string; author?: string; version?: string; isFeatured?: boolean; installCount?: number; tags?: Array<string>; createdAt?: number };
  InstalledPlugin: { serverId?: string; pluginId?: string; name?: string; version?: string; active?: boolean; installedAt?: number };
  WebFingerResponse: { subject?: string; aliases?: Array<string>; links?: Array<{ rel?: string; type?: string; href?: string }> };
  NodeInfoIndex: { links?: Array<{ rel?: string; href?: string }> };
  NodeInfo: { version?: string; software?: { name?: string; version?: string }; protocols?: Array<string>; usage?: { users?: { total?: number; activeMonth?: number; activeHalfyear?: number }; localPosts?: number }; openRegistrations?: boolean };
  ActivityPubActor: { "@context"?: Array<string>; type?: "Person" | "Service"; id?: string; name?: string; preferredUsername?: string; summary?: string | null; inbox?: string; outbox?: string; followers?: string; following?: string; publicKey?: { id?: string; owner?: string; publicKeyPem?: string } };
  ActivityPubActivity: { "@context"?: string; type?: "Follow" | "Undo" | "Accept" | "Reject" | "Create" | "Update" | "Delete" | "Like" | "Announce"; id?: string; actor?: string; object?: unknown };
  ActivityPubOrderedCollection: { "@context"?: string; type?: "OrderedCollection" | "OrderedCollectionPage"; id?: string; totalItems?: number; first?: string | null; last?: string | null; orderedItems?: Array<unknown> };
  ReactionRoleRule: { _id?: string; serverId?: string; channelId?: string; messageId?: string; emoji?: string; roleId?: string; createdAt?: number; exclusive?: boolean; byPlatform?: boolean; works?: boolean; needsAnotherRole?: boolean };
  CreateReactionRoleRequest: { serverId: string; channelId: string; messageId: string; emoji: string; roleId: string; exclusive?: boolean };
  BotMarketplaceEntry: { _id?: string; name?: string; description?: string; isFeatured?: boolean; createdAt?: number };
  AddBotRequest: { name: string; description?: string; token?: string };
  AclEntry: { _id?: string; domain?: string; reason?: string; addedAt?: number; addedBy?: string };
  UserProfile: Schemas["PublicUser"];
  Thread: { _id: string; channelId: string; serverId?: string; title?: string | null; authorId?: string; locked?: boolean; pinned?: boolean; createdAt?: number };
  Poll: { _id: string; channelId: string; serverId?: string; createdBy?: string; question: string; options: Array<{ id: string; text: string; voteCount: number; votedByMe: boolean }>; multiSelect?: boolean; allowVoteChange?: boolean; expiresAt?: number | null; closed?: boolean };
  ChannelPage: { id: string; channelId?: string; title: string; body?: string; version: number; createdBy?: string | null; updatedBy?: string | null; createdAt?: number; updatedAt?: number };
  ChannelTask: { id: string; channelId?: string; title: string; done: boolean; assigneeId?: string | null; dueAt?: number | null; version: number; createdBy?: string | null; createdAt?: number; updatedAt?: number };
  Bot: { _id: string; serverId: string; name: string; username?: string; avatarUrl?: string | null; createdAt?: number };
}

/** How an operation takes its body: JSON, a form, or bytes; null when it takes none. */
export type BodyKind = 'json' | 'multipart' | 'form' | 'binary' | null;

export interface OperationSpec {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly query: readonly string[];
  readonly body: BodyKind;
}

/** Every operation of the API, by name. */
export const OPERATIONS = {
  appendSealed: { method: 'POST', path: "/e2ee/conversations/{id}/log", query: [], body: 'json' },
  banMember: { method: 'POST', path: "/moderation/{serverId}/ban", query: [], body: 'json' },
  createAppeal: { method: 'POST', path: "/appeals", query: [], body: 'json' },
  createServer: { method: 'POST', path: "/servers", query: [], body: 'json' },
  decideAppeal: { method: 'POST', path: "/servers/{serverId}/appeals/{id}/decision", query: [], body: 'json' },
  delete2fa: { method: 'DELETE', path: "/2fa", query: [], body: 'json' },
  deleteAccount: { method: 'DELETE', path: "/account", query: [], body: null },
  deleteAccountAiKey: { method: 'DELETE', path: "/account/ai-key", query: [], body: null },
  deleteAccountLook: { method: 'DELETE', path: "/account/look", query: [], body: null },
  deleteAccountMediaCollection: { method: 'DELETE', path: "/account/media/collections/{id}", query: [], body: null },
  deleteAccountMediaHistory: { method: 'DELETE', path: "/account/media/history", query: [], body: null },
  deleteAccountProfileFacesLinks: { method: 'DELETE', path: "/account/profile-faces/links", query: [], body: null },
  deleteAccountSpaces: { method: 'DELETE', path: "/account/spaces", query: [], body: null },
  deleteAdminBadgesRevoke: { method: 'DELETE', path: "/admin/badges/revoke", query: [], body: 'json' },
  deleteAdminFederationBlacklistDomain: { method: 'DELETE', path: "/admin/federation/blacklist/{domain}", query: [], body: null },
  deleteAdminFederationWhitelistDomain: { method: 'DELETE', path: "/admin/federation/whitelist/{domain}", query: [], body: null },
  deleteAdminIpBansIp: { method: 'DELETE', path: "/admin/ip-bans/{ip}", query: [], body: null },
  deleteAdminMarketplaceBotId: { method: 'DELETE', path: "/admin/marketplace/{botId}", query: [], body: null },
  deleteAdminMarketplaceBotsBotId: { method: 'DELETE', path: "/admin/marketplace/bots/{botId}", query: [], body: null },
  deleteAdminQuarantineFilename: { method: 'DELETE', path: "/admin/quarantine/{filename}", query: [], body: null },
  deleteAdminReactionRolesRuleId: { method: 'DELETE', path: "/admin/reaction-roles/{ruleId}", query: [], body: null },
  deleteAdminRolesRoleId: { method: 'DELETE', path: "/admin/roles/{roleId}", query: [], body: null },
  deleteAdminServersId: { method: 'DELETE', path: "/admin/servers/{id}", query: [], body: null },
  deleteAdminSfuRoomsRoomId: { method: 'DELETE', path: "/admin/sfu/rooms/{roomId}", query: [], body: null },
  deleteAdminUsersId: { method: 'DELETE', path: "/admin/users/{id}", query: [], body: null },
  deleteAdminUsersUserIdRolesRoleId: { method: 'DELETE', path: "/admin/users/{userId}/roles/{roleId}", query: [], body: null },
  deleteBotsMarketplaceBotId: { method: 'DELETE', path: "/bots/marketplace/{botId}", query: [], body: null },
  deleteBotsMarketplaceBotIdInstallServerId: { method: 'DELETE', path: "/bots/marketplace/{botId}/install/{serverId}", query: [], body: null },
  deleteBridgesId: { method: 'DELETE', path: "/bridges/{id}", query: [], body: null },
  deleteChannel: { method: 'DELETE', path: "/channels/{channelId}", query: [], body: null },
  deleteChannelForm: { method: 'DELETE', path: "/channels/{cid}/forms/{id}", query: [], body: null },
  deleteChannelFormResponse: { method: 'DELETE', path: "/channels/{cid}/forms/{id}/response", query: [], body: null },
  deleteChannelPlaylist: { method: 'DELETE', path: "/channels/{cid}/playlists/{id}", query: [], body: null },
  deleteChannelWhiteboard: { method: 'DELETE', path: "/channels/{cid}/whiteboards/{id}", query: [], body: null },
  deleteChannelsChannelIdPinsMessageId: { method: 'DELETE', path: "/channels/{channelId}/pins/{messageId}", query: [], body: null },
  deleteChannelsChannelIdWebhooksWebhookId: { method: 'DELETE', path: "/channels/{channelId}/webhooks/{webhookId}", query: [], body: null },
  deleteChannelsCidFollow: { method: 'DELETE', path: "/channels/{cid}/follow", query: [], body: null },
  deleteChannelsCidPagesId: { method: 'DELETE', path: "/channels/{cid}/pages/{id}", query: [], body: null },
  deleteChannelsCidTasksId: { method: 'DELETE', path: "/channels/{cid}/tasks/{id}", query: [], body: null },
  deleteConnectionsMePlatform: { method: 'DELETE', path: "/connections/me/{platform}", query: [], body: null },
  deleteConnectionsSpotify: { method: 'DELETE', path: "/connections/spotify", query: [], body: null },
  deleteFederationFollow: { method: 'DELETE', path: "/federation/follow", query: [], body: 'json' },
  deleteFederationLike: { method: 'DELETE', path: "/federation/like", query: [], body: 'json' },
  deleteFederationPeersId: { method: 'DELETE', path: "/federation/peers/{id}", query: [], body: null },
  deleteFederationSocialFollow: { method: 'DELETE', path: "/federation/social/follow", query: [], body: 'json' },
  deleteFederationSocialLike: { method: 'DELETE', path: "/federation/social/like", query: [], body: 'json' },
  deleteFriendsBlocksUserId: { method: 'DELETE', path: "/friends/blocks/{userId}", query: [], body: null },
  deleteFriendsFriendId: { method: 'DELETE', path: "/friends/{friendId}", query: [], body: null },
  deleteGroupDmGid: { method: 'DELETE', path: "/group-dm/{gid}", query: [], body: null },
  deleteGroupDmGidMembersUid: { method: 'DELETE', path: "/group-dm/{gid}/members/{uid}", query: [], body: null },
  deleteGuardian: { method: 'DELETE', path: "/guardian/{id}", query: [], body: null },
  deleteMarketplaceInstallsId: { method: 'DELETE', path: "/marketplace/installs/{id}", query: [], body: null },
  deleteMeAvatar: { method: 'DELETE', path: "/me/avatar", query: [], body: null },
  deleteMessage: { method: 'DELETE', path: "/messages/{channelId}/{messageId}", query: [], body: null },
  deleteMessageId: { method: 'DELETE', path: "/{messageId}", query: [], body: null },
  deleteMessagesBulk: { method: 'DELETE', path: "/messages/bulk", query: [], body: 'json' },
  deleteMessagesId: { method: 'DELETE', path: "/messages/{id}", query: [], body: null },
  deleteMobilePushUnregister: { method: 'DELETE', path: "/mobile/push/unregister", query: [], body: null },
  deleteNotesId: { method: 'DELETE', path: "/notes/{id}", query: [], body: null },
  deleteNotificationPrefsChannelId: { method: 'DELETE', path: "/notification-prefs/{channelId}", query: [], body: null },
  deletePodcastChannelIdEpisodesEpisodeId: { method: 'DELETE', path: "/podcast/{channelId}/episodes/{episodeId}", query: [], body: null },
  deletePollsPid: { method: 'DELETE', path: "/polls/{pid}", query: [], body: null },
  deletePollsPidVote: { method: 'DELETE', path: "/polls/{pid}/vote", query: [], body: null },
  deleteReactionRolesRrId: { method: 'DELETE', path: "/servers/{sid}/reaction-roles/{rrId}", query: [], body: null },
  deleteSavedId: { method: 'DELETE', path: "/saved/{id}", query: [], body: null },
  deleteScheduledChannelIdMessageId: { method: 'DELETE', path: "/scheduled/{channelId}/{messageId}", query: [], body: null },
  deleteServer: { method: 'DELETE', path: "/servers/{serverId}", query: [], body: null },
  deleteServerTemplatesId: { method: 'DELETE', path: "/server-templates/{id}", query: [], body: null },
  deleteServersServerIdBansUserId: { method: 'DELETE', path: "/servers/{serverId}/bans/{userId}", query: [], body: null },
  deleteServersServerIdBotsBotId: { method: 'DELETE', path: "/servers/{serverId}/bots/{botId}", query: [], body: null },
  deleteServersServerIdCategoriesCatId: { method: 'DELETE', path: "/servers/{serverId}/categories/{catId}", query: [], body: null },
  deleteServersServerIdPluginsPluginId: { method: 'DELETE', path: "/servers/{serverId}/plugins/{pluginId}", query: [], body: null },
  deleteServersServerIdStickerPacksPackId: { method: 'DELETE', path: "/servers/{serverId}/sticker-packs/{packId}", query: [], body: null },
  deleteServersServerIdWebhooksWebhookId: { method: 'DELETE', path: "/servers/{serverId}/webhooks/{webhookId}", query: [], body: null },
  deleteServersSid: { method: 'DELETE', path: "/servers/{sid}", query: [], body: null },
  deleteServersSidAutomationWorkflowsWid: { method: 'DELETE', path: "/servers/{sid}/automation/workflows/{wid}", query: [], body: null },
  deleteServersSidAutomodRid: { method: 'DELETE', path: "/servers/{sid}/automod/{rid}", query: [], body: null },
  deleteServersSidBanner: { method: 'DELETE', path: "/servers/{sid}/banner", query: [], body: null },
  deleteServersSidBansUserId: { method: 'DELETE', path: "/servers/{sid}/bans/{userId}", query: [], body: null },
  deleteServersSidBoosts: { method: 'DELETE', path: "/servers/{sid}/boosts", query: [], body: null },
  deleteServersSidChannelsCid: { method: 'DELETE', path: "/servers/{sid}/channels/{cid}", query: [], body: null },
  deleteServersSidChannelsCidPermsRoleId: { method: 'DELETE', path: "/servers/{sid}/channels/{cid}/perms/{roleId}", query: [], body: null },
  deleteServersSidDashboardsId: { method: 'DELETE', path: "/servers/{sid}/dashboards/{id}", query: [], body: null },
  deleteServersSidEmojisEmojiId: { method: 'DELETE', path: "/servers/{sid}/emojis/{emojiId}", query: [], body: null },
  deleteServersSidEventsEid: { method: 'DELETE', path: "/servers/{sid}/events/{eid}", query: [], body: null },
  deleteServersSidEventsEidRsvp: { method: 'DELETE', path: "/servers/{sid}/events/{eid}/rsvp", query: [], body: null },
  deleteServersSidGameCoursesId: { method: 'DELETE', path: "/servers/{sid}/game-courses/{id}", query: [], body: null },
  deleteServersSidGifsGifId: { method: 'DELETE', path: "/servers/{sid}/gifs/{gifId}", query: [], body: null },
  deleteServersSidIconImage: { method: 'DELETE', path: "/servers/{sid}/icon-image", query: [], body: null },
  deleteServersSidMembersUid: { method: 'DELETE', path: "/servers/{sid}/members/{uid}", query: [], body: null },
  deleteServersSidMembersUidRolesRid: { method: 'DELETE', path: "/servers/{sid}/members/{uid}/roles/{rid}", query: [], body: null },
  deleteServersSidOutgoingWebhooksId: { method: 'DELETE', path: "/servers/{sid}/outgoing-webhooks/{id}", query: [], body: null },
  deleteServersSidRolesRid: { method: 'DELETE', path: "/servers/{sid}/roles/{rid}", query: [], body: null },
  deleteServersSidTournamentsId: { method: 'DELETE', path: "/servers/{sid}/tournaments/{id}", query: [], body: null },
  deleteServersSidTournamentsIdPlayersUserId: { method: 'DELETE', path: "/servers/{sid}/tournaments/{id}/players/{userId}", query: [], body: null },
  deleteSoundboardSoundId: { method: 'DELETE', path: "/soundboard/{soundId}", query: [], body: null },
  deleteStatusSubscription: { method: 'DELETE', path: "/status/subscription", query: [], body: null },
  deleteThreadsThreadId: { method: 'DELETE', path: "/threads/{threadId}", query: [], body: null },
  deleteUploadCdn: { method: 'DELETE', path: "/upload/cdn", query: [], body: null },
  deleteWebauthnCredentialsId: { method: 'DELETE', path: "/webauthn/credentials/{id}", query: [], body: null },
  editMessage: { method: 'PATCH', path: "/messages/{channelId}/{messageId}", query: [], body: 'json' },
  get2faStatus: { method: 'GET', path: "/2fa/status", query: [], body: null },
  getAccountAge: { method: 'GET', path: "/account/age", query: [], body: null },
  getAccountAiKey: { method: 'GET', path: "/account/ai-key", query: [], body: null },
  getAccountCalendar: { method: 'GET', path: "/account/calendar", query: ["from","until","all"], body: null },
  getAccountCalendarIcs: { method: 'GET', path: "/account/calendar/ics", query: ["from","until","all"], body: null },
  getAccountDeletionPreflight: { method: 'GET', path: "/account/deletion-preflight", query: [], body: null },
  getAccountExport: { method: 'GET', path: "/account/export", query: [], body: null },
  getAccountHandoffDevices: { method: 'GET', path: "/account/handoff/devices", query: [], body: null },
  getAccountHandoffPending: { method: 'GET', path: "/account/handoff/pending", query: [], body: null },
  getAccountLook: { method: 'GET', path: "/account/look", query: [], body: null },
  getAccountMediaCollection: { method: 'GET', path: "/account/media/collections/{id}", query: [], body: null },
  getAccountMediaCollections: { method: 'GET', path: "/account/media/collections", query: [], body: null },
  getAccountMediaHistory: { method: 'GET', path: "/account/media/history", query: [], body: null },
  getAccountProfileFaces: { method: 'GET', path: "/account/profile-faces", query: [], body: null },
  getAccountProfileFacesCreatorListing: { method: 'GET', path: "/account/profile-faces/creator-listing", query: [], body: null },
  getAccountProfileFacesLinks: { method: 'GET', path: "/account/profile-faces/links", query: [], body: null },
  getAccountProfileFacesPreview: { method: 'GET', path: "/account/profile-faces/preview", query: ["as","server"], body: null },
  getAccountSpaces: { method: 'GET', path: "/account/spaces", query: [], body: null },
  getActivityMetaTypes: { method: 'GET', path: "/activity/meta/types", query: [], body: null },
  getActivityServerServerId: { method: 'GET', path: "/activity/server/{serverId}", query: [], body: null },
  getActivityUserId: { method: 'GET', path: "/activity/{userId}", query: [], body: null },
  getAdminCaptchaStats: { method: 'GET', path: "/admin/captcha-stats", query: [], body: null },
  getAdminFederationBlacklist: { method: 'GET', path: "/admin/federation/blacklist", query: [], body: null },
  getAdminFederationWhitelist: { method: 'GET', path: "/admin/federation/whitelist", query: [], body: null },
  getAdminIncidents: { method: 'GET', path: "/admin/incidents", query: [], body: null },
  getAdminIpBans: { method: 'GET', path: "/admin/ip-bans", query: [], body: null },
  getAdminLabs: { method: 'GET', path: "/admin/labs", query: [], body: null },
  getAdminLogs: { method: 'GET', path: "/admin/logs", query: ["limit"], body: null },
  getAdminLogsVerify: { method: 'GET', path: "/admin/logs/verify", query: ["seq","seal"], body: null },
  getAdminLogsVerifyCommunities: { method: 'GET', path: "/admin/logs/verify-communities", query: [], body: null },
  getAdminMarketplace: { method: 'GET', path: "/admin/marketplace", query: ["q"], body: null },
  getAdminMarketplaceBots: { method: 'GET', path: "/admin/marketplace/bots", query: ["q","limit","offset"], body: null },
  getAdminMarketplacePackages: { method: 'GET', path: "/admin/marketplace/packages", query: ["q","limit","offset"], body: null },
  getAdminMarketplacePublishers: { method: 'GET', path: "/admin/marketplace/publishers", query: ["limit","offset"], body: null },
  getAdminMarketplaceReports: { method: 'GET', path: "/admin/marketplace/reports", query: ["limit","offset"], body: null },
  getAdminMarketplaceWaiting: { method: 'GET', path: "/admin/marketplace/waiting", query: ["limit","offset"], body: null },
  getAdminMe: { method: 'GET', path: "/admin/me", query: [], body: null },
  getAdminQuarantine: { method: 'GET', path: "/admin/quarantine", query: [], body: null },
  getAdminReactionRoles: { method: 'GET', path: "/admin/reaction-roles", query: ["q","page","limit"], body: null },
  getAdminRoles: { method: 'GET', path: "/admin/roles", query: [], body: null },
  getAdminServers: { method: 'GET', path: "/admin/servers", query: [], body: null },
  getAdminSfuRooms: { method: 'GET', path: "/admin/sfu/rooms", query: [], body: null },
  getAdminSfuStats: { method: 'GET', path: "/admin/sfu/stats", query: [], body: null },
  getAdminSfuWorkers: { method: 'GET', path: "/admin/sfu/workers", query: [], body: null },
  getAdminStats: { method: 'GET', path: "/admin/stats", query: [], body: null },
  getAdminUsers: { method: 'GET', path: "/admin/users", query: ["q","page","limit"], body: null },
  getAiAskStream: { method: 'GET', path: "/ai/ask/stream", query: ["consent","q","channelId"], body: null },
  getAiClydeStream: { method: 'GET', path: "/ai/clyde/stream", query: ["consent","q","channelId","history"], body: null },
  getAiDiscoverMatch: { method: 'GET', path: "/ai/discover-match", query: ["consent"], body: null },
  getAiModels: { method: 'GET', path: "/ai/models", query: [], body: null },
  getAiStatus: { method: 'GET', path: "/ai/status", query: [], body: null },
  getAiSuggestReplyChannelId: { method: 'GET', path: "/ai/suggest-reply/{channelId}", query: ["consent"], body: null },
  getAiSummarizeChannelId: { method: 'GET', path: "/ai/summarize/{channelId}", query: ["consent"], body: null },
  getAiUsage: { method: 'GET', path: "/ai/usage", query: [], body: null },
  getBadgesDefinitions: { method: 'GET', path: "/badges/definitions", query: [], body: null },
  getBotsMarketplace: { method: 'GET', path: "/bots/marketplace", query: ["category","featured","q","limit","offset"], body: null },
  getBotsMarketplaceBotId: { method: 'GET', path: "/bots/marketplace/{botId}", query: [], body: null },
  getBotsMarketplaceCategories: { method: 'GET', path: "/bots/marketplace/categories", query: [], body: null },
  getBotsMarketplaceInstalled: { method: 'GET', path: "/bots/marketplace/installed", query: ["serverId"], body: null },
  getBridges: { method: 'GET', path: "/bridges", query: [], body: null },
  getCaptchaConfig: { method: 'GET', path: "/captcha-config", query: [], body: null },
  getChannel: { method: 'GET', path: "/channels/{channelId}", query: [], body: null },
  getChannelForm: { method: 'GET', path: "/channels/{cid}/forms/{id}", query: [], body: null },
  getChannelFormResults: { method: 'GET', path: "/channels/{cid}/forms/{id}/results", query: [], body: null },
  getChannelFormResultsCsv: { method: 'GET', path: "/channels/{cid}/forms/{id}/results.csv", query: [], body: null },
  getChannelForms: { method: 'GET', path: "/channels/{cid}/forms", query: [], body: null },
  getChannelPageBacklinks: { method: 'GET', path: "/channels/{cid}/pages/{id}/backlinks", query: [], body: null },
  getChannelPagesGraph: { method: 'GET', path: "/channels/{cid}/pages/graph", query: [], body: null },
  getChannelPagesSearch: { method: 'GET', path: "/channels/{cid}/pages/search", query: ["q","tag"], body: null },
  getChannelPlaylists: { method: 'GET', path: "/channels/{cid}/playlists", query: [], body: null },
  getChannelWhiteboard: { method: 'GET', path: "/channels/{cid}/whiteboards/{id}", query: [], body: null },
  getChannelWhiteboardSvg: { method: 'GET', path: "/channels/{cid}/whiteboards/{id}/svg", query: [], body: null },
  getChannelWhiteboards: { method: 'GET', path: "/channels/{cid}/whiteboards", query: [], body: null },
  getChannelWorldRoom: { method: 'GET', path: "/channels/{cid}/world-room", query: [], body: null },
  getChannelsChannelIdMessages: { method: 'GET', path: "/channels/{channelId}/messages", query: ["before","limit"], body: null },
  getChannelsChannelIdPins: { method: 'GET', path: "/channels/{channelId}/pins", query: [], body: null },
  getChannelsChannelIdVoiceMembers: { method: 'GET', path: "/channels/{channelId}/voice-members", query: [], body: null },
  getChannelsChannelIdWebhooks: { method: 'GET', path: "/channels/{channelId}/webhooks", query: [], body: null },
  getChannelsChannelIdWebhooksWebhookId: { method: 'GET', path: "/channels/{channelId}/webhooks/{webhookId}", query: ["token"], body: null },
  getChannelsCidFollowers: { method: 'GET', path: "/channels/{cid}/followers", query: [], body: null },
  getChannelsCidFormsIdVersions: { method: 'GET', path: "/channels/{cid}/forms/{id}/versions", query: [], body: null },
  getChannelsCidFormsIdVersionsVersion: { method: 'GET', path: "/channels/{cid}/forms/{id}/versions/{version}", query: [], body: null },
  getChannelsCidMessages: { method: 'GET', path: "/channels/{cid}/messages", query: ["before","limit"], body: null },
  getChannelsCidPages: { method: 'GET', path: "/channels/{cid}/pages", query: [], body: null },
  getChannelsCidPagesId: { method: 'GET', path: "/channels/{cid}/pages/{id}", query: [], body: null },
  getChannelsCidPagesIdChanges: { method: 'GET', path: "/channels/{cid}/pages/{id}/changes", query: ["since"], body: null },
  getChannelsCidPagesIdLive: { method: 'GET', path: "/channels/{cid}/pages/{id}/live", query: [], body: null },
  getChannelsCidPagesIdVersions: { method: 'GET', path: "/channels/{cid}/pages/{id}/versions", query: [], body: null },
  getChannelsCidPagesIdVersionsVersion: { method: 'GET', path: "/channels/{cid}/pages/{id}/versions/{version}", query: [], body: null },
  getChannelsCidPinned: { method: 'GET', path: "/channels/{cid}/pinned", query: [], body: null },
  getChannelsCidPolls: { method: 'GET', path: "/channels/{cid}/polls", query: [], body: null },
  getChannelsCidTasks: { method: 'GET', path: "/channels/{cid}/tasks", query: [], body: null },
  getChannelsCidWhiteboardsIdVersions: { method: 'GET', path: "/channels/{cid}/whiteboards/{id}/versions", query: [], body: null },
  getChannelsCidWhiteboardsIdVersionsVersion: { method: 'GET', path: "/channels/{cid}/whiteboards/{id}/versions/{version}", query: [], body: null },
  getClientErrorRecent: { method: 'GET', path: "/client-error/recent", query: [], body: null },
  getConnectionsMe: { method: 'GET', path: "/connections/me", query: [], body: null },
  getConnectionsPlatforms: { method: 'GET', path: "/connections/platforms", query: [], body: null },
  getConnectionsSpotify: { method: 'GET', path: "/connections/spotify", query: [], body: null },
  getConnectionsSpotifyCallback: { method: 'GET', path: "/connections/spotify/callback", query: ["code","state"], body: null },
  getConnectionsSpotifyNowPlaying: { method: 'GET', path: "/connections/spotify/now-playing", query: [], body: null },
  getConnectionsUsersUserId: { method: 'GET', path: "/connections/users/{userId}", query: [], body: null },
  getCsrfToken: { method: 'GET', path: "/csrf-token", query: [], body: null },
  getDiscover: { method: 'GET', path: "/discover", query: ["category","q","sort","interests"], body: null },
  getDiscoverCategories: { method: 'GET', path: "/discover/categories", query: [], body: null },
  getDiscoverCreators: { method: 'GET', path: "/discover/creators", query: ["q","limit","after"], body: null },
  getDiscoverEvents: { method: 'GET', path: "/discover/events", query: ["limit","category"], body: null },
  getDiscoverFeatured: { method: 'GET', path: "/discover/featured", query: [], body: null },
  getDiscoverOptions: { method: 'GET', path: "/discover/options", query: [], body: null },
  getDm: { method: 'GET', path: "/dm", query: [], body: null },
  getDmDmIdMessages: { method: 'GET', path: "/dm/{dmId}/messages", query: ["before","limit"], body: null },
  getE2EEFeatureStatus: { method: 'GET', path: "/e2e/feature-status", query: [], body: null },
  getE2EEKey: { method: 'GET', path: "/e2e/keys/{userId}", query: [], body: null },
  getEmailVerify: { method: 'GET', path: "/email/verify", query: ["token"], body: null },
  getFederationActorUsername: { method: 'GET', path: "/federation/actor/{username}", query: [], body: null },
  getFederationDiscover: { method: 'GET', path: "/federation/discover", query: [], body: null },
  getFederationFetchRemote: { method: 'GET', path: "/federation/fetch-remote", query: ["url"], body: null },
  getFederationFollowers: { method: 'GET', path: "/federation/followers", query: [], body: null },
  getFederationFollowersUsername: { method: 'GET', path: "/federation/followers/{username}", query: [], body: null },
  getFederationFollowing: { method: 'GET', path: "/federation/following", query: [], body: null },
  getFederationFollowingUsername: { method: 'GET', path: "/federation/following/{username}", query: [], body: null },
  getFederationHealth: { method: 'GET', path: "/federation/health", query: [], body: null },
  getFederationInfo: { method: 'GET', path: "/federation/info", query: [], body: null },
  getFederationNotifications: { method: 'GET', path: "/federation/notifications", query: [], body: null },
  getFederationOutboxUsername: { method: 'GET', path: "/federation/outbox/{username}", query: ["page","min_id","max_id"], body: null },
  getFederationPeers: { method: 'GET', path: "/federation/peers", query: [], body: null },
  getFederationProfile: { method: 'GET', path: "/federation/profile", query: ["actorUrl"], body: null },
  getFederationServers: { method: 'GET', path: "/federation/servers", query: [], body: null },
  getFederationSocialFollowers: { method: 'GET', path: "/federation/social/followers", query: [], body: null },
  getFederationSocialFollowing: { method: 'GET', path: "/federation/social/following", query: [], body: null },
  getFederationSocialNotifications: { method: 'GET', path: "/federation/social/notifications", query: [], body: null },
  getFederationSocialProfile: { method: 'GET', path: "/federation/social/profile", query: [], body: null },
  getFederationSocialTimeline: { method: 'GET', path: "/federation/social/timeline", query: ["limit","before"], body: null },
  getFederationStats: { method: 'GET', path: "/federation/stats", query: [], body: null },
  getFederationTimeline: { method: 'GET', path: "/federation/timeline", query: ["limit","before"], body: null },
  getFederationUsersUsername: { method: 'GET', path: "/federation/users/{username}", query: [], body: null },
  getFederationUsersUsernameFollowers: { method: 'GET', path: "/federation/users/{username}/followers", query: [], body: null },
  getFederationUsersUsernameFollowing: { method: 'GET', path: "/federation/users/{username}/following", query: [], body: null },
  getFederationUsersUsernameNotesNoteId: { method: 'GET', path: "/federation/users/{username}/notes/{noteId}", query: [], body: null },
  getFederationUsersUsernameOutbox: { method: 'GET', path: "/federation/users/{username}/outbox", query: ["page"], body: null },
  getFederationWebfinger: { method: 'GET', path: "/federation/webfinger", query: ["resource"], body: null },
  getFeedback: { method: 'GET', path: "/feedback", query: [], body: null },
  getFeedbackId: { method: 'GET', path: "/feedback/{id}", query: [], body: null },
  getFeedbackMine: { method: 'GET', path: "/feedback/mine", query: [], body: null },
  getFriends: { method: 'GET', path: "/friends", query: [], body: null },
  getFriendsBlocks: { method: 'GET', path: "/friends/blocks", query: [], body: null },
  getFriendsPending: { method: 'GET', path: "/friends/pending", query: [], body: null },
  getGamesMe: { method: 'GET', path: "/games/me", query: [], body: null },
  getGroupDm: { method: 'GET', path: "/group-dm", query: [], body: null },
  getGroupDmGid: { method: 'GET', path: "/group-dm/{gid}", query: [], body: null },
  getGroupDmGidMessages: { method: 'GET', path: "/group-dm/{gid}/messages", query: ["before","limit"], body: null },
  getGuardian: { method: 'GET', path: "/guardian", query: [], body: null },
  getHealth: { method: 'GET', path: "/health", query: [], body: null },
  getHealthIceConfig: { method: 'GET', path: "/health/ice-config", query: [], body: null },
  getHealthLive: { method: 'GET', path: "/health/live", query: [], body: null },
  getHealthReady: { method: 'GET', path: "/health/ready", query: [], body: null },
  getHealthRegions: { method: 'GET', path: "/health/regions", query: [], body: null },
  getHealthServerSid: { method: 'GET', path: "/health/server/{sid}", query: [], body: null },
  getHealthStats: { method: 'GET', path: "/health/stats", query: [], body: null },
  getInbox: { method: 'GET', path: "/inbox", query: [], body: null },
  getInviteCode: { method: 'GET', path: "/invite/{code}", query: [], body: null },
  getInvitesCodeQr: { method: 'GET', path: "/invites/{code}/qr", query: [], body: null },
  getInvitesCodeQrData: { method: 'GET', path: "/invites/{code}/qr/data", query: [], body: null },
  getInvitesCodeQrPng: { method: 'GET', path: "/invites/{code}/qr/png", query: [], body: null },
  getLabs: { method: 'GET', path: "/labs", query: [], body: null },
  getLinkPreview: { method: 'GET', path: "/link-preview", query: ["url"], body: null },
  getLinkPreviewAllowed: { method: 'GET', path: "/link-preview/allowed", query: [], body: null },
  getMarketplaceCategories: { method: 'GET', path: "/marketplace/categories", query: [], body: null },
  getMarketplaceInstalls: { method: 'GET', path: "/marketplace/installs", query: ["serverId"], body: null },
  getMarketplacePackages: { method: 'GET', path: "/marketplace/packages", query: ["kind","q","category","tag","publisher","featured","sort","limit","offset"], body: null },
  getMarketplacePackagesId: { method: 'GET', path: "/marketplace/packages/{id}", query: [], body: null },
  getMarketplacePackagesIdDownload: { method: 'GET', path: "/marketplace/packages/{id}/download", query: [], body: null },
  getMarketplacePackagesIdVersionsVersionDownload: { method: 'GET', path: "/marketplace/packages/{id}/versions/{version}/download", query: [], body: null },
  getMarketplacePublisher: { method: 'GET', path: "/marketplace/publisher", query: [], body: null },
  getMe: { method: 'GET', path: "/users/me", query: [], body: null },
  getMeOp: { method: 'GET', path: "/me", query: [], body: null },
  getMediaGifSearch: { method: 'GET', path: "/media/gif/search", query: ["q","limit"], body: null },
  getMediaGifTrending: { method: 'GET', path: "/media/gif/trending", query: [], body: null },
  getMediaProxy: { method: 'GET', path: "/media/proxy", query: ["url"], body: null },
  getMessages: { method: 'GET', path: "/messages/{channelId}", query: ["limit","before","after"], body: null },
  getMessagesIdHistory: { method: 'GET', path: "/messages/{id}/history", query: [], body: null },
  getMobileInfo: { method: 'GET', path: "/mobile/info", query: [], body: null },
  getNodeinfo21: { method: 'GET', path: "/nodeinfo/2.1", query: [], body: null },
  getNotes: { method: 'GET', path: "/notes", query: ["q","tag"], body: null },
  getNotesGraph: { method: 'GET', path: "/notes/graph", query: [], body: null },
  getNotesId: { method: 'GET', path: "/notes/{id}", query: [], body: null },
  getNotesIdBacklinks: { method: 'GET', path: "/notes/{id}/backlinks", query: [], body: null },
  getNotesIdVersions: { method: 'GET', path: "/notes/{id}/versions", query: [], body: null },
  getNotesIdVersionsVersion: { method: 'GET', path: "/notes/{id}/versions/{version}", query: [], body: null },
  getNotificationPrefs: { method: 'GET', path: "/notification-prefs", query: [], body: null },
  getOutgoingWebhooksEvents: { method: 'GET', path: "/outgoing-webhooks/events", query: [], body: null },
  getPlugins: { method: 'GET', path: "/plugins", query: ["q","featured","page","limit"], body: null },
  getPluginsPluginId: { method: 'GET', path: "/plugins/{pluginId}", query: [], body: null },
  getPodcastChannelIdEpisodes: { method: 'GET', path: "/podcast/{channelId}/episodes", query: [], body: null },
  getPodcastChannelIdFeedJson: { method: 'GET', path: "/podcast/{channelId}/feed.json", query: [], body: null },
  getPodcastChannelIdRecordStatus: { method: 'GET', path: "/podcast/{channelId}/record/status", query: [], body: null },
  getPodcastChannelIdRss: { method: 'GET', path: "/podcast/{channelId}/rss", query: [], body: null },
  getPodcastEmbedEpisodeId: { method: 'GET', path: "/podcast/embed/{episodeId}", query: [], body: null },
  getReactionRoles: { method: 'GET', path: "/servers/{sid}/reaction-roles", query: [], body: null },
  getSaved: { method: 'GET', path: "/saved", query: [], body: null },
  getScheduledChannelId: { method: 'GET', path: "/scheduled/{channelId}", query: [], body: null },
  getSealedConversation: { method: 'GET', path: "/e2ee/conversations/{id}", query: [], body: null },
  getSealedFile: { method: 'GET', path: "/e2ee/conversations/{id}/files/{file}", query: [], body: null },
  getSearch: { method: 'GET', path: "/search", query: ["q","serverId","channelId","type"], body: null },
  getSearchServersServerIdMembersSearch: { method: 'GET', path: "/search/servers/{serverId}/members/search", query: [], body: null },
  getSemanticDigestServerId: { method: 'GET', path: "/semantic/digest/{serverId}", query: [], body: null },
  getSemanticEngagementServerId: { method: 'GET', path: "/semantic/engagement/{serverId}", query: [], body: null },
  getServer: { method: 'GET', path: "/servers/{serverId}", query: [], body: null },
  getServerTemplates: { method: 'GET', path: "/server-templates", query: [], body: null },
  getServerTemplatesId: { method: 'GET', path: "/server-templates/{id}", query: [], body: null },
  getServerWorkspaceFiles: { method: 'GET', path: "/servers/{sid}/workspace/files", query: ["before"], body: null },
  getServerWorkspaceSearch: { method: 'GET', path: "/servers/{sid}/workspace/search", query: ["q","tag"], body: null },
  getServersBySlugSlug: { method: 'GET', path: "/servers/by-slug/{slug}", query: [], body: null },
  getServersServerIdAuditLog: { method: 'GET', path: "/servers/{serverId}/audit-log", query: ["limit","offset","action","format"], body: null },
  getServersServerIdBans: { method: 'GET', path: "/servers/{serverId}/bans", query: [], body: null },
  getServersServerIdBots: { method: 'GET', path: "/servers/{serverId}/bots", query: [], body: null },
  getServersServerIdCategories: { method: 'GET', path: "/servers/{serverId}/categories", query: [], body: null },
  getServersServerIdMembersMeProfile: { method: 'GET', path: "/servers/{serverId}/members/me/profile", query: [], body: null },
  getServersServerIdPlugins: { method: 'GET', path: "/servers/{serverId}/plugins", query: [], body: null },
  getServersServerIdStickerPacks: { method: 'GET', path: "/servers/{serverId}/sticker-packs", query: [], body: null },
  getServersServerIdWebhooks: { method: 'GET', path: "/servers/{serverId}/webhooks", query: [], body: null },
  getServersServerIdWebhooksWebhookId: { method: 'GET', path: "/servers/{serverId}/webhooks/{webhookId}", query: [], body: null },
  getServersSid: { method: 'GET', path: "/servers/{sid}", query: [], body: null },
  getServersSidAuditLog: { method: 'GET', path: "/servers/{sid}/audit-log", query: ["limit"], body: null },
  getServersSidAuditLogVerify: { method: 'GET', path: "/servers/{sid}/audit-log/verify", query: ["seq","seal"], body: null },
  getServersSidAutomationTemplates: { method: 'GET', path: "/servers/{sid}/automation/templates", query: [], body: null },
  getServersSidAutomationWorkflows: { method: 'GET', path: "/servers/{sid}/automation/workflows", query: [], body: null },
  getServersSidAutomationWorkflowsWid: { method: 'GET', path: "/servers/{sid}/automation/workflows/{wid}", query: [], body: null },
  getServersSidAutomationWorkflowsWidExport: { method: 'GET', path: "/servers/{sid}/automation/workflows/{wid}/export", query: [], body: null },
  getServersSidAutomationWorkflowsWidRuns: { method: 'GET', path: "/servers/{sid}/automation/workflows/{wid}/runs", query: [], body: null },
  getServersSidAutomationWorkflowsWidVersions: { method: 'GET', path: "/servers/{sid}/automation/workflows/{wid}/versions", query: [], body: null },
  getServersSidAutomod: { method: 'GET', path: "/servers/{sid}/automod", query: [], body: null },
  getServersSidBans: { method: 'GET', path: "/servers/{sid}/bans", query: [], body: null },
  getServersSidBoosts: { method: 'GET', path: "/servers/{sid}/boosts", query: [], body: null },
  getServersSidChannelPermsExport: { method: 'GET', path: "/servers/{sid}/channel-perms/export", query: [], body: null },
  getServersSidChannels: { method: 'GET', path: "/servers/{sid}/channels", query: [], body: null },
  getServersSidChannelsCid: { method: 'GET', path: "/servers/{sid}/channels/{cid}", query: [], body: null },
  getServersSidChannelsCidPerms: { method: 'GET', path: "/servers/{sid}/channels/{cid}/perms", query: [], body: null },
  getServersSidChannelsCidPermsAuditLog: { method: 'GET', path: "/servers/{sid}/channels/{cid}/perms/audit-log", query: [], body: null },
  getServersSidChannelsCidPermsInheritanceRoleId: { method: 'GET', path: "/servers/{sid}/channels/{cid}/perms/inheritance/{roleId}", query: [], body: null },
  getServersSidDashboards: { method: 'GET', path: "/servers/{sid}/dashboards", query: [], body: null },
  getServersSidDashboardsIdVersions: { method: 'GET', path: "/servers/{sid}/dashboards/{id}/versions", query: [], body: null },
  getServersSidDashboardsIdVersionsVersion: { method: 'GET', path: "/servers/{sid}/dashboards/{id}/versions/{version}", query: [], body: null },
  getServersSidEmojis: { method: 'GET', path: "/servers/{sid}/emojis", query: ["limit"], body: null },
  getServersSidEmojisAll: { method: 'GET', path: "/servers/{sid}/emojis/all", query: [], body: null },
  getServersSidEvents: { method: 'GET', path: "/servers/{sid}/events", query: [], body: null },
  getServersSidEventsEid: { method: 'GET', path: "/servers/{sid}/events/{eid}", query: [], body: null },
  getServersSidGameCourses: { method: 'GET', path: "/servers/{sid}/game-courses", query: ["game"], body: null },
  getServersSidGameCoursesId: { method: 'GET', path: "/servers/{sid}/game-courses/{id}", query: [], body: null },
  getServersSidGameCoursesIdVersions: { method: 'GET', path: "/servers/{sid}/game-courses/{id}/versions", query: [], body: null },
  getServersSidGameCoursesIdVersionsVersion: { method: 'GET', path: "/servers/{sid}/game-courses/{id}/versions/{version}", query: [], body: null },
  getServersSidGames: { method: 'GET', path: "/servers/{sid}/games", query: ["game"], body: null },
  getServersSidGifs: { method: 'GET', path: "/servers/{sid}/gifs", query: ["limit"], body: null },
  getServersSidGifsAll: { method: 'GET', path: "/servers/{sid}/gifs/all", query: [], body: null },
  getServersSidMembers: { method: 'GET', path: "/servers/{sid}/members", query: ["limit","cursor"], body: null },
  getServersSidOgImage: { method: 'GET', path: "/servers/{sid}/og-image", query: [], body: null },
  getServersSidOnboardingStatus: { method: 'GET', path: "/servers/{sid}/onboarding/status", query: [], body: null },
  getServersSidOutgoingWebhooks: { method: 'GET', path: "/servers/{sid}/outgoing-webhooks", query: [], body: null },
  getServersSidRoles: { method: 'GET', path: "/servers/{sid}/roles", query: [], body: null },
  getServersSidSlug: { method: 'GET', path: "/servers/{sid}/slug", query: [], body: null },
  getServersSidStats: { method: 'GET', path: "/servers/{sid}/stats", query: [], body: null },
  getServersSidStatsActivity: { method: 'GET', path: "/servers/{sid}/stats/activity", query: ["tz"], body: null },
  getServersSidStatsExportCsv: { method: 'GET', path: "/servers/{sid}/stats/export.csv", query: ["days","tz"], body: null },
  getServersSidStatsGrowth: { method: 'GET', path: "/servers/{sid}/stats/growth", query: ["days","tz"], body: null },
  getServersSidStatsRetention: { method: 'GET', path: "/servers/{sid}/stats/retention", query: [], body: null },
  getServersSidTournaments: { method: 'GET', path: "/servers/{sid}/tournaments", query: [], body: null },
  getServersVanitySlug: { method: 'GET', path: "/servers/vanity/{slug}", query: [], body: null },
  getSoundboard: { method: 'GET', path: "/soundboard", query: [], body: null },
  getSsoConfig: { method: 'GET', path: "/sso/config", query: [], body: null },
  getSsoOidcCallback: { method: 'GET', path: "/sso/oidc/callback", query: ["code","state"], body: null },
  getSsoOidcStart: { method: 'GET', path: "/sso/oidc/start", query: ["serverId"], body: null },
  getSsoSamlMetadata: { method: 'GET', path: "/sso/saml/metadata", query: [], body: null },
  getSsoSamlStart: { method: 'GET', path: "/sso/saml/start", query: [], body: null },
  getStatus: { method: 'GET', path: "/status", query: [], body: null },
  getStatusIncidentsAtom: { method: 'GET', path: "/status/incidents.atom", query: [], body: null },
  getStatusSubscription: { method: 'GET', path: "/status/subscription", query: [], body: null },
  getThreadsChannelChannelId: { method: 'GET', path: "/threads/channel/{channelId}", query: [], body: null },
  getThreadsThreadId: { method: 'GET', path: "/threads/{threadId}", query: [], body: null },
  getThreadsThreadIdMessages: { method: 'GET', path: "/threads/{threadId}/messages", query: ["before","limit"], body: null },
  getTransport: { method: 'GET', path: "/transport", query: [], body: null },
  getUserById: { method: 'GET', path: "/users/{userId}", query: ["server"], body: null },
  getUsersUserIdBadges: { method: 'GET', path: "/users/{userId}/badges", query: [], body: null },
  getUsersUserIdMutualServers: { method: 'GET', path: "/users/{userId}/mutual-servers", query: [], body: null },
  getUsersUserIdPresence: { method: 'GET', path: "/users/{userId}/presence", query: [], body: null },
  getVoicemsgVmIdTranscript: { method: 'GET', path: "/voicemsg/{vmId}/transcript", query: [], body: null },
  getWebauthnCredentials: { method: 'GET', path: "/webauthn/credentials", query: [], body: null },
  getWebpushVapidPublicKey: { method: 'GET', path: "/webpush/vapid-public-key", query: [], body: null },
  getWellKnownNodeinfo: { method: 'GET', path: "/.well-known/nodeinfo", query: [], body: null },
  getWellKnownWebfinger: { method: 'GET', path: "/.well-known/webfinger", query: ["resource"], body: null },
  healthE2EE: { method: 'GET', path: "/health/e2ee", query: [], body: null },
  joinServer: { method: 'POST', path: "/servers/{serverId}/join", query: [], body: 'json' },
  keepSealedFile: { method: 'POST', path: "/e2ee/conversations/{id}/files", query: [], body: 'binary' },
  listAppealsAgainstOwners: { method: 'GET', path: "/appeals/against-owners", query: [], body: null },
  listMyAppeals: { method: 'GET', path: "/appeals", query: [], body: null },
  listMyServers: { method: 'GET', path: "/servers", query: [], body: null },
  listSealedInvitations: { method: 'GET', path: "/e2ee/invitations", query: [], body: null },
  listServerAppeals: { method: 'GET', path: "/servers/{serverId}/appeals", query: [], body: null },
  listServerMembers: { method: 'GET', path: "/servers/{serverId}/members", query: ["limit","cursor"], body: null },
  login: { method: 'POST', path: "/login", query: [], body: 'json' },
  logout: { method: 'POST', path: "/logout", query: [], body: null },
  patchActivity: { method: 'PATCH', path: "/activity", query: [], body: 'json' },
  patchAdminMarketplaceBotId: { method: 'PATCH', path: "/admin/marketplace/{botId}", query: [], body: 'json' },
  patchAdminMarketplaceBotsBotId: { method: 'PATCH', path: "/admin/marketplace/bots/{botId}", query: [], body: 'json' },
  patchAdminUsersId: { method: 'PATCH', path: "/admin/users/{id}", query: [], body: null },
  patchBotsMarketplaceBotId: { method: 'PATCH', path: "/bots/marketplace/{botId}", query: [], body: null },
  patchChannelsCidTasksId: { method: 'PATCH', path: "/channels/{cid}/tasks/{id}", query: [], body: 'json' },
  patchDiscoverSettings: { method: 'PATCH', path: "/discover/settings", query: [], body: 'json' },
  patchFederationNotificationsReadAll: { method: 'PATCH', path: "/federation/notifications/read-all", query: [], body: null },
  patchFederationSocialNotificationsReadAll: { method: 'PATCH', path: "/federation/social/notifications/read-all", query: [], body: null },
  patchGroupDmGid: { method: 'PATCH', path: "/group-dm/{gid}", query: [], body: 'json' },
  patchInboxIdRead: { method: 'PATCH', path: "/inbox/{id}/read", query: [], body: null },
  patchInboxReadAll: { method: 'PATCH', path: "/inbox/read-all", query: [], body: null },
  patchMe: { method: 'PATCH', path: "/me", query: [], body: 'json' },
  patchMeBannerColor: { method: 'PATCH', path: "/me/banner-color", query: [], body: 'json' },
  patchMessageId: { method: 'PATCH', path: "/{messageId}", query: [], body: 'json' },
  patchMessagesId: { method: 'PATCH', path: "/messages/{id}", query: [], body: 'json' },
  patchPodcastChannelIdSettings: { method: 'PATCH', path: "/podcast/{channelId}/settings", query: [], body: 'json' },
  patchPollsPid: { method: 'PATCH', path: "/polls/{pid}", query: [], body: 'json' },
  patchReactionRolesRrId: { method: 'PATCH', path: "/servers/{sid}/reaction-roles/{rrId}", query: [], body: 'json' },
  patchScheduledChannelIdMessageId: { method: 'PATCH', path: "/scheduled/{channelId}/{messageId}", query: [], body: 'json' },
  patchServersServerIdBotsBotId: { method: 'PATCH', path: "/servers/{serverId}/bots/{botId}", query: [], body: 'json' },
  patchServersServerIdCategoriesCatId: { method: 'PATCH', path: "/servers/{serverId}/categories/{catId}", query: [], body: 'json' },
  patchServersServerIdStickerPacksPackIdStickersStickerId: { method: 'PATCH', path: "/servers/{serverId}/sticker-packs/{packId}/stickers/{stickerId}", query: [], body: 'json' },
  patchServersServerIdWebhooksWebhookId: { method: 'PATCH', path: "/servers/{serverId}/webhooks/{webhookId}", query: [], body: 'json' },
  patchServersSid: { method: 'PATCH', path: "/servers/{sid}", query: [], body: 'json' },
  patchServersSidAutomodRid: { method: 'PATCH', path: "/servers/{sid}/automod/{rid}", query: [], body: null },
  patchServersSidChannelsCid: { method: 'PATCH', path: "/servers/{sid}/channels/{cid}", query: [], body: null },
  patchServersSidEmojisEmojiId: { method: 'PATCH', path: "/servers/{sid}/emojis/{emojiId}", query: [], body: 'json' },
  patchServersSidEventsEid: { method: 'PATCH', path: "/servers/{sid}/events/{eid}", query: [], body: null },
  patchServersSidMembersUid: { method: 'PATCH', path: "/servers/{sid}/members/{uid}", query: [], body: 'json' },
  patchServersSidOutgoingWebhooksId: { method: 'PATCH', path: "/servers/{sid}/outgoing-webhooks/{id}", query: [], body: null },
  patchServersSidRolesRid: { method: 'PATCH', path: "/servers/{sid}/roles/{rid}", query: [], body: 'json' },
  patchServersSidVanity: { method: 'PATCH', path: "/servers/{sid}/vanity", query: [], body: 'json' },
  patchThreadsThreadId: { method: 'PATCH', path: "/threads/{threadId}", query: [], body: 'json' },
  patchThreadsThreadIdLock: { method: 'PATCH', path: "/threads/{threadId}/lock", query: [], body: null },
  patchThreadsThreadIdPin: { method: 'PATCH', path: "/threads/{threadId}/pin", query: [], body: null },
  patchWebauthnCredentialsId: { method: 'PATCH', path: "/webauthn/credentials/{id}", query: [], body: 'json' },
  post2faBackupCodesRegenerate: { method: 'POST', path: "/2fa/backup-codes/regenerate", query: [], body: 'json' },
  post2faCheck: { method: 'POST', path: "/2fa/check", query: [], body: 'json' },
  post2faStepUp: { method: 'POST', path: "/2fa/step-up", query: [], body: 'json' },
  postAccountAge: { method: 'POST', path: "/account/age", query: [], body: null },
  postAccountHandoff: { method: 'POST', path: "/account/handoff", query: [], body: null },
  postAccountHandoffAccept: { method: 'POST', path: "/account/handoff/{id}/accept", query: [], body: null },
  postAccountHandoffDecline: { method: 'POST', path: "/account/handoff/{id}/decline", query: [], body: null },
  postAccountMediaCollections: { method: 'POST', path: "/account/media/collections", query: [], body: null },
  postAccountProfileFacesLinks: { method: 'POST', path: "/account/profile-faces/links", query: [], body: null },
  postAdminBadgesAward: { method: 'POST', path: "/admin/badges/award", query: [], body: 'json' },
  postAdminBroadcast: { method: 'POST', path: "/admin/broadcast", query: [], body: 'json' },
  postAdminFederationBlacklist: { method: 'POST', path: "/admin/federation/blacklist", query: [], body: 'json' },
  postAdminFederationRotateKey: { method: 'POST', path: "/admin/federation/rotate-key", query: [], body: null },
  postAdminFederationWhitelist: { method: 'POST', path: "/admin/federation/whitelist", query: [], body: 'json' },
  postAdminIncidents: { method: 'POST', path: "/admin/incidents", query: [], body: null },
  postAdminIncidentsIdUpdates: { method: 'POST', path: "/admin/incidents/{id}/updates", query: [], body: null },
  postAdminIpBans: { method: 'POST', path: "/admin/ip-bans", query: [], body: 'json' },
  postAdminLabsIdRollback: { method: 'POST', path: "/admin/labs/{id}/rollback", query: [], body: null },
  postAdminMakeFirstAdmin: { method: 'POST', path: "/admin/make-first-admin", query: [], body: null },
  postAdminMarketplace: { method: 'POST', path: "/admin/marketplace", query: [], body: 'json' },
  postAdminMarketplacePackagesIdRestore: { method: 'POST', path: "/admin/marketplace/packages/{id}/restore", query: [], body: null },
  postAdminMarketplacePackagesIdRevoke: { method: 'POST', path: "/admin/marketplace/packages/{id}/revoke", query: [], body: 'json' },
  postAdminMarketplaceRefresh: { method: 'POST', path: "/admin/marketplace/refresh", query: [], body: null },
  postAdminMarketplaceReportsIdClose: { method: 'POST', path: "/admin/marketplace/reports/{id}/close", query: [], body: 'json' },
  postAdminMarketplaceVersionsVersionIdReview: { method: 'POST', path: "/admin/marketplace/versions/{versionId}/review", query: [], body: 'json' },
  postAdminReactionRoles: { method: 'POST', path: "/admin/reaction-roles", query: [], body: 'json' },
  postAdminRoles: { method: 'POST', path: "/admin/roles", query: [], body: 'json' },
  postAiAutoModerate: { method: 'POST', path: "/ai/auto-moderate", query: [], body: 'json' },
  postAiChat: { method: 'POST', path: "/ai/chat", query: [], body: 'json' },
  postAiModerate: { method: 'POST', path: "/ai/moderate", query: [], body: 'json' },
  postAiStream: { method: 'POST', path: "/ai/stream", query: [], body: 'json' },
  postAiStreamCancel: { method: 'POST', path: "/ai/stream/cancel", query: [], body: null },
  postAiTranslate: { method: 'POST', path: "/ai/translate", query: [], body: 'json' },
  postBotWebhooksWebhookId: { method: 'POST', path: "/bot/webhooks/{webhookId}", query: [], body: 'json' },
  postBotsInteractionsMessageIdReply: { method: 'POST', path: "/bots/interactions/{messageId}/reply", query: [], body: 'json' },
  postBotsMarketplace: { method: 'POST', path: "/bots/marketplace", query: [], body: null },
  postBotsMarketplaceBotIdInstall: { method: 'POST', path: "/bots/marketplace/{botId}/install", query: [], body: 'json' },
  postBridges: { method: 'POST', path: "/bridges", query: [], body: null },
  postChangePassword: { method: 'POST', path: "/change-password", query: [], body: 'json' },
  postChannelForms: { method: 'POST', path: "/channels/{cid}/forms", query: [], body: null },
  postChannelWhiteboard: { method: 'POST', path: "/channels/{cid}/whiteboards", query: [], body: 'json' },
  postChannelsChannelIdPollsPollIdEnd: { method: 'POST', path: "/channels/{channelId}/polls/{pollId}/end", query: [], body: null },
  postChannelsChannelIdVoiceState: { method: 'POST', path: "/channels/{channelId}/voice-state", query: [], body: 'json' },
  postChannelsChannelIdWebhooks: { method: 'POST', path: "/channels/{channelId}/webhooks", query: [], body: 'json' },
  postChannelsCidFollow: { method: 'POST', path: "/channels/{cid}/follow", query: [], body: null },
  postChannelsCidMessagesMidCrosspost: { method: 'POST', path: "/channels/{cid}/messages/{mid}/crosspost", query: [], body: null },
  postChannelsCidPages: { method: 'POST', path: "/channels/{cid}/pages", query: [], body: 'json' },
  postChannelsCidPagesIdCaret: { method: 'POST', path: "/channels/{cid}/pages/{id}/caret", query: [], body: 'json' },
  postChannelsCidPagesIdChanges: { method: 'POST', path: "/channels/{cid}/pages/{id}/changes", query: [], body: 'json' },
  postChannelsCidPolls: { method: 'POST', path: "/channels/{cid}/polls", query: [], body: 'json' },
  postChannelsCidTasks: { method: 'POST', path: "/channels/{cid}/tasks", query: [], body: 'json' },
  postClientError: { method: 'POST', path: "/client-error", query: [], body: 'json' },
  postDiscoverAdminFeature: { method: 'POST', path: "/discover/admin/feature", query: [], body: 'json' },
  postDiscoverSearch: { method: 'POST', path: "/discover/search", query: [], body: 'json' },
  postDmUserId: { method: 'POST', path: "/dm/{userId}", query: [], body: 'json' },
  postEmailAdd: { method: 'POST', path: "/email/add", query: [], body: 'json' },
  postEmailForgot: { method: 'POST', path: "/email/forgot", query: [], body: 'json' },
  postEmailResend: { method: 'POST', path: "/email/resend", query: [], body: null },
  postEmailResetPassword: { method: 'POST', path: "/email/reset-password", query: [], body: 'json' },
  postFederationAnnounce: { method: 'POST', path: "/federation/announce", query: [], body: 'json' },
  postFederationFollow: { method: 'POST', path: "/federation/follow", query: [], body: 'json' },
  postFederationInboxUsername: { method: 'POST', path: "/federation/inbox/{username}", query: [], body: 'binary' },
  postFederationJoinRemote: { method: 'POST', path: "/federation/join-remote", query: [], body: 'json' },
  postFederationLike: { method: 'POST', path: "/federation/like", query: [], body: 'json' },
  postFederationPeers: { method: 'POST', path: "/federation/peers", query: [], body: 'json' },
  postFederationPing: { method: 'POST', path: "/federation/ping", query: [], body: 'json' },
  postFederationSocialAnnounce: { method: 'POST', path: "/federation/social/announce", query: [], body: 'json' },
  postFederationSocialFollow: { method: 'POST', path: "/federation/social/follow", query: [], body: 'json' },
  postFederationSocialLike: { method: 'POST', path: "/federation/social/like", query: [], body: 'json' },
  postFederationUsersUsernameInbox: { method: 'POST', path: "/federation/users/{username}/inbox", query: [], body: 'json' },
  postFederationUsersUsernameOutbox: { method: 'POST', path: "/federation/users/{username}/outbox", query: [], body: 'json' },
  postFeedback: { method: 'POST', path: "/feedback", query: [], body: null },
  postFeedbackClose: { method: 'POST', path: "/feedback/{id}/close", query: [], body: null },
  postFeedbackReplies: { method: 'POST', path: "/feedback/{id}/replies", query: [], body: null },
  postFeedbackSeen: { method: 'POST', path: "/feedback/{id}/seen", query: [], body: null },
  postFriendsBlocks: { method: 'POST', path: "/friends/blocks", query: [], body: null },
  postFriendsRequest: { method: 'POST', path: "/friends/request", query: [], body: 'json' },
  postFriendsRequestIdAccept: { method: 'POST', path: "/friends/{requestId}/accept", query: [], body: null },
  postFriendsRequestIdDecline: { method: 'POST', path: "/friends/{requestId}/decline", query: [], body: null },
  postGroupDm: { method: 'POST', path: "/group-dm", query: [], body: 'json' },
  postGroupDmGidMembers: { method: 'POST', path: "/group-dm/{gid}/members", query: [], body: 'json' },
  postGroupDmGidMessages: { method: 'POST', path: "/group-dm/{gid}/messages", query: [], body: 'json' },
  postGuardianAccept: { method: 'POST', path: "/guardian/{id}/accept", query: [], body: null },
  postGuardianInvite: { method: 'POST', path: "/guardian/invite", query: [], body: null },
  postInteractions: { method: 'POST', path: "/interactions", query: [], body: 'json' },
  postInteractionsInteractionIdCallback: { method: 'POST', path: "/interactions/{interactionId}/callback", query: [], body: 'json' },
  postInvitesCodeUse: { method: 'POST', path: "/invites/{code}/use", query: [], body: null },
  postLogoutAll: { method: 'POST', path: "/logout-all", query: [], body: null },
  postMarketplaceInstalls: { method: 'POST', path: "/marketplace/installs", query: [], body: 'json' },
  postMarketplacePackages: { method: 'POST', path: "/marketplace/packages", query: [], body: 'json' },
  postMarketplacePackagesIdRelist: { method: 'POST', path: "/marketplace/packages/{id}/relist", query: [], body: null },
  postMarketplacePackagesIdReport: { method: 'POST', path: "/marketplace/packages/{id}/report", query: [], body: 'json' },
  postMarketplacePackagesIdUse: { method: 'POST', path: "/marketplace/packages/{id}/use", query: [], body: 'json' },
  postMarketplacePackagesIdWithdraw: { method: 'POST', path: "/marketplace/packages/{id}/withdraw", query: [], body: null },
  postMarketplacePublisherVerify: { method: 'POST', path: "/marketplace/publisher/verify", query: [], body: 'json' },
  postMeAvatar: { method: 'POST', path: "/me/avatar", query: [], body: 'multipart' },
  postMeBanner: { method: 'POST', path: "/me/banner", query: [], body: 'multipart' },
  postMessageIdReact: { method: 'POST', path: "/{messageId}/react", query: [], body: 'json' },
  postMessagesIdReact: { method: 'POST', path: "/messages/{id}/react", query: [], body: 'json' },
  postMobilePushBadgeClear: { method: 'POST', path: "/mobile/push/badge/clear", query: [], body: null },
  postMobilePushRegister: { method: 'POST', path: "/mobile/push/register", query: [], body: 'json' },
  postMobilePushRegisterNative: { method: 'POST', path: "/mobile/push/register-native", query: [], body: 'json' },
  postNotes: { method: 'POST', path: "/notes", query: [], body: null },
  postPairAllow: { method: 'POST', path: "/pair/allow", query: [], body: 'json' },
  postPairBegin: { method: 'POST', path: "/pair/begin", query: [], body: 'json' },
  postPairCancel: { method: 'POST', path: "/pair/cancel", query: [], body: 'json' },
  postPairCollect: { method: 'POST', path: "/pair/collect", query: [], body: 'json' },
  postPairLook: { method: 'POST', path: "/pair/look", query: [], body: 'json' },
  postPairRefuse: { method: 'POST', path: "/pair/refuse", query: [], body: 'json' },
  postPasswordRemove: { method: 'POST', path: "/password/remove", query: [], body: null },
  postPasswordSet: { method: 'POST', path: "/password/set", query: [], body: 'json' },
  postPodcastChannelIdEpisodes: { method: 'POST', path: "/podcast/{channelId}/episodes", query: [], body: 'json' },
  postPodcastChannelIdRecordStart: { method: 'POST', path: "/podcast/{channelId}/record/start", query: [], body: null },
  postPodcastChannelIdRecordStop: { method: 'POST', path: "/podcast/{channelId}/record/stop", query: [], body: null },
  postPollsPidClose: { method: 'POST', path: "/polls/{pid}/close", query: [], body: null },
  postPollsPidVote: { method: 'POST', path: "/polls/{pid}/vote", query: [], body: 'json' },
  postReactionRoles: { method: 'POST', path: "/servers/{sid}/reaction-roles", query: [], body: 'json' },
  postRefreshAccounts: { method: 'POST', path: "/refresh/accounts", query: [], body: null },
  postRefreshForget: { method: 'POST', path: "/refresh/forget", query: [], body: 'json' },
  postRefreshPark: { method: 'POST', path: "/refresh/park", query: [], body: 'json' },
  postRefreshSwitch: { method: 'POST', path: "/refresh/switch", query: [], body: 'json' },
  postSaved: { method: 'POST', path: "/saved", query: [], body: null },
  postScheduled: { method: 'POST', path: "/scheduled", query: [], body: 'json' },
  postSemanticSearch: { method: 'POST', path: "/semantic/search", query: [], body: 'json' },
  postServerEventsImport: { method: 'POST', path: "/servers/{sid}/events/import", query: [], body: null },
  postServerTemplates: { method: 'POST', path: "/server-templates", query: [], body: 'json' },
  postServerTemplatesIdApply: { method: 'POST', path: "/server-templates/{id}/apply", query: [], body: 'json' },
  postServerWorkspaceAsk: { method: 'POST', path: "/servers/{sid}/workspace/ask", query: [], body: 'json' },
  postServersServerIdBans: { method: 'POST', path: "/servers/{serverId}/bans", query: [], body: 'json' },
  postServersServerIdBots: { method: 'POST', path: "/servers/{serverId}/bots", query: [], body: 'json' },
  postServersServerIdBotsBotIdToken: { method: 'POST', path: "/servers/{serverId}/bots/{botId}/token", query: [], body: null },
  postServersServerIdCategories: { method: 'POST', path: "/servers/{serverId}/categories", query: [], body: 'json' },
  postServersServerIdCategoriesReorder: { method: 'POST', path: "/servers/{serverId}/categories/reorder", query: [], body: 'json' },
  postServersServerIdLeave: { method: 'POST', path: "/servers/{serverId}/leave", query: [], body: null },
  postServersServerIdMembersMeAvatar: { method: 'POST', path: "/servers/{serverId}/members/me/avatar", query: [], body: 'multipart' },
  postServersServerIdMembersMeBanner: { method: 'POST', path: "/servers/{serverId}/members/me/banner", query: [], body: 'multipart' },
  postServersServerIdMembersUserIdKick: { method: 'POST', path: "/servers/{serverId}/members/{userId}/kick", query: [], body: 'json' },
  postServersServerIdMembersUserIdTimeout: { method: 'POST', path: "/servers/{serverId}/members/{userId}/timeout", query: [], body: 'json' },
  postServersServerIdPlugins: { method: 'POST', path: "/servers/{serverId}/plugins", query: [], body: 'json' },
  postServersServerIdStickerPacks: { method: 'POST', path: "/servers/{serverId}/sticker-packs", query: [], body: 'multipart' },
  postServersServerIdWebhooks: { method: 'POST', path: "/servers/{serverId}/webhooks", query: [], body: 'json' },
  postServersSidAutomationImport: { method: 'POST', path: "/servers/{sid}/automation/import", query: [], body: 'json' },
  postServersSidAutomationWorkflows: { method: 'POST', path: "/servers/{sid}/automation/workflows", query: [], body: 'json' },
  postServersSidAutomationWorkflowsWidPause: { method: 'POST', path: "/servers/{sid}/automation/workflows/{wid}/pause", query: [], body: 'json' },
  postServersSidAutomationWorkflowsWidRestore: { method: 'POST', path: "/servers/{sid}/automation/workflows/{wid}/restore", query: [], body: 'json' },
  postServersSidAutomationWorkflowsWidRun: { method: 'POST', path: "/servers/{sid}/automation/workflows/{wid}/run", query: [], body: 'json' },
  postServersSidAutomationWorkflowsWidRunsRidCancel: { method: 'POST', path: "/servers/{sid}/automation/workflows/{wid}/runs/{rid}/cancel", query: [], body: null },
  postServersSidAutomod: { method: 'POST', path: "/servers/{sid}/automod", query: [], body: null },
  postServersSidBanner: { method: 'POST', path: "/servers/{sid}/banner", query: [], body: 'multipart' },
  postServersSidBans: { method: 'POST', path: "/servers/{sid}/bans", query: [], body: 'json' },
  postServersSidBoosts: { method: 'POST', path: "/servers/{sid}/boosts", query: [], body: null },
  postServersSidChannelPermsBulkSync: { method: 'POST', path: "/servers/{sid}/channel-perms/bulk-sync", query: [], body: 'json' },
  postServersSidChannelPermsBulkSyncPreview: { method: 'POST', path: "/servers/{sid}/channel-perms/bulk-sync/preview", query: [], body: 'json' },
  postServersSidChannelPermsImport: { method: 'POST', path: "/servers/{sid}/channel-perms/import", query: [], body: 'json' },
  postServersSidChannels: { method: 'POST', path: "/servers/{sid}/channels", query: [], body: null },
  postServersSidDashboards: { method: 'POST', path: "/servers/{sid}/dashboards", query: [], body: null },
  postServersSidEvents: { method: 'POST', path: "/servers/{sid}/events", query: [], body: 'json' },
  postServersSidEventsEidRsvp: { method: 'POST', path: "/servers/{sid}/events/{eid}/rsvp", query: [], body: null },
  postServersSidGameCourses: { method: 'POST', path: "/servers/{sid}/game-courses", query: [], body: null },
  postServersSidGifsAll: { method: 'POST', path: "/servers/{sid}/gifs/all", query: [], body: 'json' },
  postServersSidIconImage: { method: 'POST', path: "/servers/{sid}/icon-image", query: [], body: 'multipart' },
  postServersSidInvites: { method: 'POST', path: "/servers/{sid}/invites", query: [], body: 'json' },
  postServersSidLeave: { method: 'POST', path: "/servers/{sid}/leave", query: [], body: null },
  postServersSidMembersUidKick: { method: 'POST', path: "/servers/{sid}/members/{uid}/kick", query: [], body: null },
  postServersSidMembersUidRoles: { method: 'POST', path: "/servers/{sid}/members/{uid}/roles", query: [], body: 'json' },
  postServersSidMembersUserIdKick: { method: 'POST', path: "/servers/{sid}/members/{userId}/kick", query: [], body: 'json' },
  postServersSidMembersUserIdTimeout: { method: 'POST', path: "/servers/{sid}/members/{userId}/timeout", query: [], body: 'json' },
  postServersSidOnboardingComplete: { method: 'POST', path: "/servers/{sid}/onboarding/complete", query: [], body: 'json' },
  postServersSidOutgoingWebhooks: { method: 'POST', path: "/servers/{sid}/outgoing-webhooks", query: [], body: 'json' },
  postServersSidOutgoingWebhooksIdTest: { method: 'POST', path: "/servers/{sid}/outgoing-webhooks/{id}/test", query: [], body: null },
  postServersSidRoles: { method: 'POST', path: "/servers/{sid}/roles", query: [], body: 'json' },
  postServersSidTournaments: { method: 'POST', path: "/servers/{sid}/tournaments", query: [], body: 'json' },
  postServersSidTournamentsIdPlayers: { method: 'POST', path: "/servers/{sid}/tournaments/{id}/players", query: [], body: null },
  postServersSidTournamentsIdStart: { method: 'POST', path: "/servers/{sid}/tournaments/{id}/start", query: [], body: null },
  postServersVoiceMemberMute: { method: 'POST', path: "/servers/{serverId}/voice/{channelId}/members/{userId}/mute", query: [], body: null },
  postServersVoiceMemberRemove: { method: 'POST', path: "/servers/{serverId}/voice/{channelId}/members/{userId}/remove", query: [], body: null },
  postSoundboard: { method: 'POST', path: "/soundboard", query: [], body: 'multipart' },
  postSsoSamlCallback: { method: 'POST', path: "/sso/saml/callback", query: [], body: 'form' },
  postStepUpPassword: { method: 'POST', path: "/step-up/password", query: [], body: 'json' },
  postThreads: { method: 'POST', path: "/threads", query: [], body: 'json' },
  postThreadsThreadIdMessages: { method: 'POST', path: "/threads/{threadId}/messages", query: [], body: 'json' },
  postUpload: { method: 'POST', path: "/upload", query: [], body: 'multipart' },
  postUploadChunk: { method: 'POST', path: "/upload/chunk", query: [], body: 'binary' },
  postUploadServerGif: { method: 'POST', path: "/upload/server-gif", query: [], body: null },
  postVoicemsg: { method: 'POST', path: "/voicemsg", query: [], body: 'multipart' },
  postWebauthnLoginBegin: { method: 'POST', path: "/webauthn/login/begin", query: [], body: 'json' },
  postWebauthnLoginComplete: { method: 'POST', path: "/webauthn/login/complete", query: [], body: 'json' },
  postWebauthnRegisterComplete: { method: 'POST', path: "/webauthn/register/complete", query: [], body: 'json' },
  postWebhooksWebhookId: { method: 'POST', path: "/webhooks/{webhookId}", query: [], body: 'json' },
  postWebhooksWebhookIdToken: { method: 'POST', path: "/webhooks/{webhookId}/{token}", query: [], body: 'json' },
  postWebpushSubscribe: { method: 'POST', path: "/webpush/subscribe", query: [], body: 'json' },
  postWebpushTest: { method: 'POST', path: "/webpush/test", query: [], body: null },
  postWebpushUnsubscribe: { method: 'POST', path: "/webpush/unsubscribe", query: [], body: 'json' },
  putAccountAiKey: { method: 'PUT', path: "/account/ai-key", query: [], body: 'json' },
  putAccountHandoffSettings: { method: 'PUT', path: "/account/handoff/settings", query: [], body: null },
  putAccountLook: { method: 'PUT', path: "/account/look", query: [], body: null },
  putAccountMediaCollection: { method: 'PUT', path: "/account/media/collections/{id}", query: [], body: null },
  putAccountMediaHistory: { method: 'PUT', path: "/account/media/history", query: [], body: null },
  putAccountProfileFacesAudience: { method: 'PUT', path: "/account/profile-faces/audience", query: [], body: null },
  putAccountProfileFacesCreatorListing: { method: 'PUT', path: "/account/profile-faces/creator-listing", query: [], body: 'json' },
  putAccountProfileFacesFacets: { method: 'PUT', path: "/account/profile-faces/facets", query: [], body: null },
  putAccountSpaces: { method: 'PUT', path: "/account/spaces", query: [], body: null },
  putAdminIncidentsIdPostmortem: { method: 'PUT', path: "/admin/incidents/{id}/postmortem", query: [], body: null },
  putAdminLabsId: { method: 'PUT', path: "/admin/labs/{id}", query: [], body: null },
  putAdminMarketplacePackagesIdFeatured: { method: 'PUT', path: "/admin/marketplace/packages/{id}/featured", query: [], body: 'json' },
  putAdminMarketplacePublishersIdSuspended: { method: 'PUT', path: "/admin/marketplace/publishers/{id}/suspended", query: [], body: 'json' },
  putAdminRolesRoleId: { method: 'PUT', path: "/admin/roles/{roleId}", query: [], body: 'json' },
  putAdminUsersIdCreatorHold: { method: 'PUT', path: "/admin/users/{id}/creator-hold", query: [], body: 'json' },
  putAdminUsersUserIdRolesRoleId: { method: 'PUT', path: "/admin/users/{userId}/roles/{roleId}", query: [], body: 'json' },
  putChannelForm: { method: 'PUT', path: "/channels/{cid}/forms/{id}", query: [], body: null },
  putChannelFormResponse: { method: 'PUT', path: "/channels/{cid}/forms/{id}/response", query: [], body: null },
  putChannelPlaylist: { method: 'PUT', path: "/channels/{cid}/playlists/{id}", query: [], body: null },
  putChannelWhiteboard: { method: 'PUT', path: "/channels/{cid}/whiteboards/{id}", query: [], body: 'json' },
  putChannelWorldRoom: { method: 'PUT', path: "/channels/{cid}/world-room", query: [], body: 'json' },
  putChannelsCidPagesId: { method: 'PUT', path: "/channels/{cid}/pages/{id}", query: [], body: 'json' },
  putConnectionsMePlatform: { method: 'PUT', path: "/connections/me/{platform}", query: [], body: 'json' },
  putGuardianLocks: { method: 'PUT', path: "/guardian/{id}/locks", query: [], body: null },
  putLabsChoice: { method: 'PUT', path: "/labs/choice", query: [], body: null },
  putMarketplacePublisher: { method: 'PUT', path: "/marketplace/publisher", query: [], body: 'json' },
  putNotesId: { method: 'PUT', path: "/notes/{id}", query: [], body: null },
  putNotificationPrefs: { method: 'PUT', path: "/notification-prefs", query: [], body: 'json' },
  putNotificationPrefsServer: { method: 'PUT', path: "/notification-prefs/server", query: [], body: 'json' },
  putSavedIdReminder: { method: 'PUT', path: "/saved/{id}/reminder", query: [], body: null },
  putServerMemberFacet: { method: 'PUT', path: "/servers/{serverId}/members/me/facet", query: [], body: null },
  putServerTemplatesId: { method: 'PUT', path: "/server-templates/{id}", query: [], body: 'json' },
  putServersServerIdMembersMeProfile: { method: 'PUT', path: "/servers/{serverId}/members/me/profile", query: [], body: 'json' },
  putServersSidAutomationWorkflowsWid: { method: 'PUT', path: "/servers/{sid}/automation/workflows/{wid}", query: [], body: 'json' },
  putServersSidChannelPermsBatch: { method: 'PUT', path: "/servers/{sid}/channel-perms/batch", query: [], body: 'json' },
  putServersSidChannelsCidPermsRoleId: { method: 'PUT', path: "/servers/{sid}/channels/{cid}/perms/{roleId}", query: [], body: 'json' },
  putServersSidDashboardsId: { method: 'PUT', path: "/servers/{sid}/dashboards/{id}", query: [], body: null },
  putServersSidGameCoursesId: { method: 'PUT', path: "/servers/{sid}/game-courses/{id}", query: [], body: null },
  putServersSidOnboarding: { method: 'PUT', path: "/servers/{sid}/onboarding", query: [], body: 'json' },
  putServersSidSlug: { method: 'PUT', path: "/servers/{sid}/slug", query: [], body: 'json' },
  putSsoServersServerIdConfig: { method: 'PUT', path: "/sso/servers/{serverId}/config", query: [], body: 'json' },
  putStatusSubscription: { method: 'PUT', path: "/status/subscription", query: [], body: null },
  readSealedLog: { method: 'GET', path: "/e2ee/conversations/{id}/log", query: ["after"], body: null },
  refreshToken: { method: 'POST', path: "/refresh", query: [], body: null },
  register: { method: 'POST', path: "/register", query: [], body: 'json' },
  registerE2EEKey: { method: 'POST', path: "/e2e/keys", query: [], body: 'json' },
  registerSealedDevice: { method: 'PUT', path: "/e2ee/devices/{id}", query: [], body: 'json' },
  removeSealedFile: { method: 'DELETE', path: "/e2ee/conversations/{id}/files/{file}", query: [], body: null },
  removeSealedInvitation: { method: 'DELETE', path: "/e2ee/invitations/{id}", query: [], body: null },
  searchServer: { method: 'GET', path: "/servers/{serverId}/search", query: ["q","type","page","limit"], body: null },
  semanticSearchServer: { method: 'GET', path: "/servers/{serverId}/semantic-search", query: ["q","limit"], body: null },
  sendMessage: { method: 'POST', path: "/messages/{channelId}/send", query: [], body: 'json' },
  setup2FA: { method: 'POST', path: "/2fa/setup", query: [], body: null },
  ssoCallback: { method: 'GET', path: "/sso/callback", query: ["code","state"], body: null },
  takeSealedPackages: { method: 'POST', path: "/e2ee/conversations/{id}/packages", query: [], body: 'json' },
  timeoutMember: { method: 'POST', path: "/moderation/{serverId}/timeout", query: [], body: 'json' },
  updateChannel: { method: 'PATCH', path: "/channels/{channelId}", query: [], body: 'json' },
  updateMe: { method: 'PATCH', path: "/users/me", query: [], body: 'json' },
  updateServer: { method: 'PATCH', path: "/servers/{serverId}", query: [], body: 'json' },
  verify2FA: { method: 'POST', path: "/2fa/verify", query: [], body: 'json' },
  webauthnRegisterBegin: { method: 'POST', path: "/webauthn/register/begin", query: [], body: null },
  webauthnRegisterFinish: { method: 'POST', path: "/webauthn/register/finish", query: [], body: 'json' },
  withdrawAppeal: { method: 'POST', path: "/appeals/{id}/withdraw", query: [], body: null },
} as const satisfies Record<string, OperationSpec>;

export type OperationName = keyof typeof OPERATIONS;

/** What each operation takes and answers. */
export interface Operations {
  /** POST /e2ee/conversations/{id}/log: Şifreli ileti ya da üye değişikliği ekle */
  appendSealed: { params: { id: string | number }; query: Record<string, never>; body: { group: string; epoch: number; id: string; bytes: string; change: { [key: string]: unknown } | null }; bodyRequired: true; response: unknown };
  /** POST /moderation/{serverId}/ban: Üyeyi ban'la */
  banMember: { params: { serverId: string | number }; query: Record<string, never>; body: Schemas["BanRequest"]; bodyRequired: true; response: unknown };
  /** POST /appeals: Bir karara itiraz et */
  createAppeal: { params: Record<string, never>; query: Record<string, never>; body: { decisionId: string; statement: string }; bodyRequired: true; response: unknown };
  /** POST /servers: Yeni sunucu oluştur */
  createServer: { params: Record<string, never>; query: Record<string, never>; body: Schemas["CreateServerRequest"]; bodyRequired: true; response: Schemas["Server"] };
  /** POST /servers/{serverId}/appeals/{id}/decision: Bir itirazı karara bağla (ilk kararı veren yapamaz) */
  decideAppeal: { params: { serverId: string | number; id: string | number }; query: Record<string, never>; body: { outcome: "upheld" | "overturned"; reasonCode: "decision_correct" | "mistaken" | "disproportionate" | "new_information"; answer?: string | null }; bodyRequired: true; response: unknown };
  /** DELETE /2fa: 2FA'yı devre dışı bırak */
  delete2fa: { params: Record<string, never>; query: Record<string, never>; body: { code: string }; bodyRequired: true; response: unknown };
  /** DELETE /account: Delete caller account */
  deleteAccount: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /account/ai-key: Forget one's own AI key; the installation's provider answers again */
  deleteAccountAiKey: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /account/look: Remove the look from the caller's account */
  deleteAccountLook: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /account/media/collections/{id}: Remove a collection */
  deleteAccountMediaCollection: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /account/media/history: Clear the play history */
  deleteAccountMediaHistory: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /account/profile-faces/links: Remove a verified link */
  deleteAccountProfileFacesLinks: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /account/spaces: Remove the spaces from the caller's account */
  deleteAccountSpaces: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/badges/revoke: Kullanıcıdan rozet geri al */
  deleteAdminBadgesRevoke: { params: Record<string, never>; query: Record<string, never>; body: { userId: string; badgeKey: string }; bodyRequired: true; response: unknown };
  /** DELETE /admin/federation/blacklist/{domain}: Blacklist'ten domain çıkar */
  deleteAdminFederationBlacklistDomain: { params: { domain: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/federation/whitelist/{domain}: Whitelist'ten domain çıkar */
  deleteAdminFederationWhitelistDomain: { params: { domain: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/ip-bans/{ip}: IP ban kaldır (admin) */
  deleteAdminIpBansIp: { params: { ip: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/marketplace/{botId}: Botu marketplace'den kaldır */
  deleteAdminMarketplaceBotId: { params: { botId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /admin/marketplace/bots/{botId}: Botu katalogdan sil */
  deleteAdminMarketplaceBotsBotId: { params: { botId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/quarantine/{filename}: Karantina dosyasını sil (admin) */
  deleteAdminQuarantineFilename: { params: { filename: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/reaction-roles/{ruleId}: Remove a rule (capability reaction_roles.manage) */
  deleteAdminReactionRolesRuleId: { params: { ruleId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /admin/roles/{roleId}: Özel platform rolünü sil */
  deleteAdminRolesRoleId: { params: { roleId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/servers/{id}: Sunucuyu sil (admin) */
  deleteAdminServersId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/sfu/rooms/{roomId}: SFU odasini kapat */
  deleteAdminSfuRoomsRoomId: { params: { roomId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/users/{id}: Kullanıcıyı sil (admin) */
  deleteAdminUsersId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /admin/users/{userId}/roles/{roleId}: Kullanıcıdan platform rolünü geri al */
  deleteAdminUsersUserIdRolesRoleId: { params: { userId: string | number; roleId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /bots/marketplace/{botId}: Botu marketplace'den kaldır (sadece admin) */
  deleteBotsMarketplaceBotId: { params: { botId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /bots/marketplace/{botId}/install/{serverId}: Pazaryeri botunu sunucudan kaldır */
  deleteBotsMarketplaceBotIdInstallServerId: { params: { botId: string | number; serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /bridges/{id}: Delete channel bridge */
  deleteBridgesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{channelId}: Kanalı sil */
  deleteChannel: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{cid}/forms/{id}: Remove a form and its answers (its maker or a moderator) */
  deleteChannelForm: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /channels/{cid}/forms/{id}/response: Withdraw the caller's answer */
  deleteChannelFormResponse: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /channels/{cid}/playlists/{id}: Take a playlist out of the channel (its owner or a moderator) */
  deleteChannelPlaylist: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /channels/{cid}/whiteboards/{id}: Remove a whiteboard */
  deleteChannelWhiteboard: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{channelId}/pins/{messageId}: Mesajı sabitleme listesinden çıkar */
  deleteChannelsChannelIdPinsMessageId: { params: { channelId: string | number; messageId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{channelId}/webhooks/{webhookId}: Webhook'u sil */
  deleteChannelsChannelIdWebhooksWebhookId: { params: { channelId: string | number; webhookId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{cid}/follow: Duyuru kanalı takibini bırak */
  deleteChannelsCidFollow: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /channels/{cid}/pages/{id}: Remove a page (somebody else's only with MANAGE_MESSAGES) */
  deleteChannelsCidPagesId: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { ok?: boolean } };
  /** DELETE /channels/{cid}/tasks/{id}: Remove a task (somebody else's only with MANAGE_MESSAGES) */
  deleteChannelsCidTasksId: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { ok?: boolean } };
  /** DELETE /connections/me/{platform}: Sosyal bağlantıyı kaldır */
  deleteConnectionsMePlatform: { params: { platform: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /connections/spotify: Spotify bağlantısını kaldır */
  deleteConnectionsSpotify: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /federation/follow: Takipten çık (ActivityPub Undo Follow) */
  deleteFederationFollow: { params: Record<string, never>; query: Record<string, never>; body: { actorUrl: string }; bodyRequired: true; response: unknown };
  /** DELETE /federation/like: Beğeniyi geri al (ActivityPub Undo Like) */
  deleteFederationLike: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** DELETE /federation/peers/{id}: Peer'i kaldir */
  deleteFederationPeersId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /federation/social/follow: Takipten cik */
  deleteFederationSocialFollow: { params: Record<string, never>; query: Record<string, never>; body: { actorUrl: string }; bodyRequired: true; response: unknown };
  /** DELETE /federation/social/like: Begeniyi geri al */
  deleteFederationSocialLike: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** DELETE /friends/blocks/{userId}: Engeli kaldir */
  deleteFriendsBlocksUserId: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /friends/{friendId}: Arkadaşı sil */
  deleteFriendsFriendId: { params: { friendId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /group-dm/{gid}: Grup DM'den ayrıl / sil */
  deleteGroupDmGid: { params: { gid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /group-dm/{gid}/members/{uid}: Gruptan üye çıkar */
  deleteGroupDmGidMembersUid: { params: { gid: string | number; uid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /guardian/{id}: End a link; a teen who ends it leaves it visible to the guardian as ended */
  deleteGuardian: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /marketplace/installs/{id}: Kaldır */
  deleteMarketplaceInstallsId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /me/avatar: Avatarı sil */
  deleteMeAvatar: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /messages/{channelId}/{messageId}: Mesaj sil */
  deleteMessage: { params: { channelId: string | number; messageId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /{messageId}: Mesajı sil */
  deleteMessageId: { params: { messageId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /messages/bulk: Toplu mesaj sil (moderatör) */
  deleteMessagesBulk: { params: Record<string, never>; query: Record<string, never>; body: { ids: Array<string> }; bodyRequired: true; response: unknown };
  /** DELETE /messages/{id}: Mesajı sil */
  deleteMessagesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /mobile/push/unregister: Push token kaldır */
  deleteMobilePushUnregister: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /notes/{id}: Remove a note */
  deleteNotesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /notification-prefs/{channelId}: Kanal bildirim tercihini sıfırla */
  deleteNotificationPrefsChannelId: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /podcast/{channelId}/episodes/{episodeId}: Episode sil */
  deletePodcastChannelIdEpisodesEpisodeId: { params: { channelId: string | number; episodeId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /polls/{pid}: Anketi sil */
  deletePollsPid: { params: { pid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /polls/{pid}/vote: Oyu geri al */
  deletePollsPidVote: { params: { pid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/reaction-roles/{rrId}: Remove a rule; roles already given stay */
  deleteReactionRolesRrId: { params: { sid: string | number; rrId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /saved/{id}: Remove a saved item */
  deleteSavedId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /scheduled/{channelId}/{messageId}: Zamanlanmış mesajı iptal et */
  deleteScheduledChannelIdMessageId: { params: { channelId: string | number; messageId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{serverId}: Sunucuyu sil (yalnızca sahip) */
  deleteServer: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /server-templates/{id}: Şablon sil (sadece oluşturan) */
  deleteServerTemplatesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /servers/{serverId}/bans/{userId}: Banı kaldır (unban) */
  deleteServersServerIdBansUserId: { params: { serverId: string | number; userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{serverId}/bots/{botId}: Botu sil */
  deleteServersServerIdBotsBotId: { params: { serverId: string | number; botId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{serverId}/categories/{catId}: Kategoriyi sil */
  deleteServersServerIdCategoriesCatId: { params: { serverId: string | number; catId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{serverId}/plugins/{pluginId}: Sunucudan plugin kaldır */
  deleteServersServerIdPluginsPluginId: { params: { serverId: string | number; pluginId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /servers/{serverId}/sticker-packs/{packId}: Sticker paketini sil */
  deleteServersServerIdStickerPacksPackId: { params: { serverId: string | number; packId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{serverId}/webhooks/{webhookId}: Webhook sil */
  deleteServersServerIdWebhooksWebhookId: { params: { serverId: string | number; webhookId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /servers/{sid}: Sunucuyu sil (sadece sahip) */
  deleteServersSid: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/automation/workflows/{wid}: Remove a workflow, its versions and its history */
  deleteServersSidAutomationWorkflowsWid: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/automod/{rid}: Delete an AutoMod rule */
  deleteServersSidAutomodRid: { params: { sid: string | number; rid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/banner: Sunucu bannerını sil */
  deleteServersSidBanner: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/bans/{userId}: Ban kaldır */
  deleteServersSidBansUserId: { params: { sid: string | number; userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/boosts: Boost geri al */
  deleteServersSidBoosts: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/channels/{cid}: Delete server channel */
  deleteServersSidChannelsCid: { params: { sid: string | number; cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/channels/{cid}/perms/{roleId}: Rol icin kanal izni override'ini kaldir */
  deleteServersSidChannelsCidPermsRoleId: { params: { sid: string | number; cid: string | number; roleId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/dashboards/{id}: Remove a dashboard */
  deleteServersSidDashboardsId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/emojis/{emojiId}: Emojiyi sil */
  deleteServersSidEmojisEmojiId: { params: { sid: string | number; emojiId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/events/{eid}: Etkinliği iptal et */
  deleteServersSidEventsEid: { params: { sid: string | number; eid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/events/{eid}/rsvp: Etkinlik katılımını iptal et */
  deleteServersSidEventsEidRsvp: { params: { sid: string | number; eid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/game-courses/{id}: Remove a course (MANAGE_SERVER) */
  deleteServersSidGameCoursesId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/gifs/{gifId}: GIF favoriden çıkar */
  deleteServersSidGifsGifId: { params: { sid: string | number; gifId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/icon-image: Sunucu ikonunu sil */
  deleteServersSidIconImage: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/members/{uid}: Uyeyi sunucudan kick et */
  deleteServersSidMembersUid: { params: { sid: string | number; uid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/members/{uid}/roles/{rid}: Üyeden rol kaldır */
  deleteServersSidMembersUidRolesRid: { params: { sid: string | number; uid: string | number; rid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/outgoing-webhooks/{id}: Webhook sil */
  deleteServersSidOutgoingWebhooksId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: void };
  /** DELETE /servers/{sid}/roles/{rid}: Rol sil */
  deleteServersSidRolesRid: { params: { sid: string | number; rid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/tournaments/{id}: Remove a tournament (MANAGE_SERVER) */
  deleteServersSidTournamentsId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /servers/{sid}/tournaments/{id}/players/{userId}: Leave a tournament, or take somebody out (MANAGE_SERVER) */
  deleteServersSidTournamentsIdPlayersUserId: { params: { sid: string | number; id: string | number; userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /soundboard/{soundId}: Soundboard sesini sil */
  deleteSoundboardSoundId: { params: { soundId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /status/subscription: Stop being told of incidents */
  deleteStatusSubscription: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /threads/{threadId}: Thread sil */
  deleteThreadsThreadId: { params: { threadId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /upload/cdn: CDN'den dosya sil */
  deleteUploadCdn: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /webauthn/credentials/{id}: Passkey'i sil */
  deleteWebauthnCredentialsId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** PATCH /messages/{channelId}/{messageId}: Mesaj düzenle */
  editMessage: { params: { channelId: string | number; messageId: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: Schemas["Message"] };
  /** GET /2fa/status: 2FA durumu */
  get2faStatus: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { enabled?: boolean } };
  /** GET /account/age: How the caller's age is known */
  getAccountAge: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/ai-key: Whether this installation lets a person keep their own AI key, and the one the caller keeps (never the key itself) */
  getAccountAiKey: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { allowed: boolean; providers: Array<{ id?: string; defaultModel?: string }>; key: { provider?: "openai" | "groq" | "openrouter" | "gemini"; model?: string; lastFour?: string; createdAt?: number } | null } };
  /** GET /account/calendar: The person's own calendar across their communities */
  getAccountCalendar: { params: Record<string, never>; query: { from?: string; until?: string; all?: "0" | "1" }; body: never; bodyRequired: false; response: unknown };
  /** GET /account/calendar/ics: Download the person's own calendar as one iCalendar (.ics) file */
  getAccountCalendarIcs: { params: Record<string, never>; query: { from?: string; until?: string; all?: "0" | "1" }; body: never; bodyRequired: false; response: unknown };
  /** GET /account/deletion-preflight: Check account deletion blockers */
  getAccountDeletionPreflight: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/export: Export caller account data */
  getAccountExport: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/handoff/devices: The caller's other open sessions, which may be offered something */
  getAccountHandoffDevices: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/handoff/pending: Offers that wait for this session, without what they carry */
  getAccountHandoffPending: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/look: The look of the interface kept in the caller's account */
  getAccountLook: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/media/collections/{id}: One of the caller's collections */
  getAccountMediaCollection: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/media/collections: The caller's playlists and albums */
  getAccountMediaCollections: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/media/history: Whether the caller keeps a play history, and what it holds */
  getAccountMediaHistory: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/profile-faces: The caller's other faces and who may see each field of the main profile */
  getAccountProfileFaces: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/profile-faces/creator-listing: Whether the caller is listed as a creator in Discover, and whether they may be */
  getAccountProfileFacesCreatorListing: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { listed: boolean; listedAt: number | null; held: boolean; eligible: boolean; reason: "NO_CREATOR_FACET" | "CREATOR_FACET_NOT_PUBLIC" | "TEEN" | "HELD" | null | null } };
  /** GET /account/profile-faces/links: The caller's verified links, their own code and the address of their profile */
  getAccountProfileFacesLinks: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /account/profile-faces/preview: The profile as a stranger, someone of a shared community or a friend sees it */
  getAccountProfileFacesPreview: { params: Record<string, never>; query: { as?: string; server?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /account/spaces: The spaces kept in the caller's account */
  getAccountSpaces: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /activity/meta/types: Desteklenen aktivite tiplerini listele */
  getActivityMetaTypes: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /activity/server/{serverId}: Sunucudaki aktif kullanıcılar */
  getActivityServerServerId: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /activity/{userId}: Kullanıcı aktivitesini getir */
  getActivityUserId: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/captcha-stats: CAPTCHA istatistikleri */
  getAdminCaptchaStats: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/federation/blacklist: Federation blacklist'i getir */
  getAdminFederationBlacklist: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { blacklist?: Array<Schemas["AclEntry"]> } };
  /** GET /admin/federation/whitelist: Federation whitelist'i getir */
  getAdminFederationWhitelist: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { whitelist?: Array<Schemas["AclEntry"]> } };
  /** GET /admin/incidents: All incidents for staff, newest first */
  getAdminIncidents: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/ip-bans: IP ban listesi (admin) */
  getAdminIpBans: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/labs: The Labs switches with their history */
  getAdminLabs: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/logs: Admin eylem logları */
  getAdminLogs: { params: Record<string, never>; query: { limit?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/logs/verify: Admin eylem loglarının değiştirilmediğini doğrula */
  getAdminLogsVerify: { params: Record<string, never>; query: { seq?: number; seal?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/logs/verify-communities: Tüm toplulukların denetim günlüklerinin değiştirilmediğini doğrula */
  getAdminLogsVerifyCommunities: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/marketplace: Admin marketplace listesi (arama dahil) */
  getAdminMarketplace: { params: Record<string, never>; query: { q?: string }; body: never; bodyRequired: false; response: Array<Schemas["BotMarketplaceEntry"]> };
  /** GET /admin/marketplace/bots: Katalogdaki botlar, onaysızlar önce */
  getAdminMarketplaceBots: { params: Record<string, never>; query: { q?: string; limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/marketplace/packages: Bütün paketler */
  getAdminMarketplacePackages: { params: Record<string, never>; query: { q?: string; limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/marketplace/publishers: Yayıncılar */
  getAdminMarketplacePublishers: { params: Record<string, never>; query: { limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/marketplace/reports: Açık bildirimler */
  getAdminMarketplaceReports: { params: Record<string, never>; query: { limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/marketplace/waiting: İnceleme bekleyen sürümler */
  getAdminMarketplaceWaiting: { params: Record<string, never>; query: { limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/me: Oturum sahibinin platform yetkileri */
  getAdminMe: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/quarantine: Karantina dosyaları listele (admin) */
  getAdminQuarantine: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/reaction-roles: Roles by reaction in every community (capability servers.read) */
  getAdminReactionRoles: { params: Record<string, never>; query: { q?: string; page?: number; limit?: number }; body: never; bodyRequired: false; response: { rules?: Array<Schemas["ReactionRoleRule"]>; total?: number; page?: number; pages?: number } };
  /** GET /admin/roles: Platform rolleri ve kimde oldukları */
  getAdminRoles: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/servers: Sunucuları listele (admin) */
  getAdminServers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/sfu/rooms: Aktif SFU odalarini listele */
  getAdminSfuRooms: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/sfu/stats: SFU (mediasoup) cluster istatistikleri */
  getAdminSfuStats: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { available?: boolean; totalPeers?: number; uptime?: number; localRoomDetails?: Array<{ channelId?: string; peerCount?: number; peers?: Array<{ userId?: string; displayName?: string; hasVideo?: boolean; hasAudio?: boolean }>; createdAt?: number }>; error?: string } };
  /** GET /admin/sfu/workers: Mediasoup worker durumlarini getir */
  getAdminSfuWorkers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /admin/stats: Platform istatistikleri (admin) */
  getAdminStats: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { users?: number; servers?: number; messages?: number; uptime?: number; version?: string } };
  /** GET /admin/users: Kullanıcıları listele (admin) */
  getAdminUsers: { params: Record<string, never>; query: { q?: string; page?: number; limit?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /ai/ask/stream: AI sohbet — SSE stream */
  getAiAskStream: { params: Record<string, never>; query: { consent?: string; q: string; channelId?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /ai/clyde/stream: Clyde asistanı — SSE stream (çok turlu) */
  getAiClydeStream: { params: Record<string, never>; query: { consent?: string; q: string; channelId?: string; history?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /ai/discover-match: Sunucu önerisi (AI tabanlı keşif) */
  getAiDiscoverMatch: { params: Record<string, never>; query: { consent?: string }; body: never; bodyRequired: false; response: { servers?: Array<Schemas["Server"]> } };
  /** GET /ai/models: Kullanilabilir AI modellerini listele */
  getAiModels: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /ai/status: AI servis durumu */
  getAiStatus: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { enabled?: boolean; provider?: string } };
  /** GET /ai/suggest-reply/{channelId}: Mesaj yanıt önerisi al */
  getAiSuggestReplyChannelId: { params: { channelId: string | number }; query: { consent?: string }; body: never; bodyRequired: false; response: { suggestions?: Array<string>; provider?: string } };
  /** GET /ai/summarize/{channelId}: Kanal mesajlarını özetle */
  getAiSummarizeChannelId: { params: { channelId: string | number }; query: { consent?: string }; body: never; bodyRequired: false; response: { preview?: Schemas["AiPreview"]; summary?: string; provider?: string; messageCount?: number; participants?: number; from?: number; to?: number; cached?: boolean } };
  /** GET /ai/usage: AI kullanim istatistiklerini getir */
  getAiUsage: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /badges/definitions: Rozet kataloğu */
  getBadgesDefinitions: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /bots/marketplace: Marketplace bot katalogunu listele */
  getBotsMarketplace: { params: Record<string, never>; query: { category?: string; featured?: boolean; q?: string; limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /bots/marketplace/{botId}: Tek bir marketplace botunun detayı */
  getBotsMarketplaceBotId: { params: { botId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /bots/marketplace/categories: Mevcut bot kategorilerini listele (DB'den distinct) */
  getBotsMarketplaceCategories: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /bots/marketplace/installed: Bir sunucuda kurulu pazaryeri botları ve verilen izinler */
  getBotsMarketplaceInstalled: { params: Record<string, never>; query: { serverId: string }; body: never; bodyRequired: false; response: { installed?: Array<string>; grants?: { [key: string]: Array<"commands" | "messages:reply"> | undefined } } };
  /** GET /bridges: List channel bridges */
  getBridges: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /captcha-config: Captcha yapılandırması */
  getCaptchaConfig: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { enabled?: boolean; siteKey?: string } };
  /** GET /channels/{channelId}: Kanal detayı */
  getChannel: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["Channel"] };
  /** GET /channels/{cid}/forms/{id}: A form and the caller's own answer */
  getChannelForm: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/forms/{id}/results: What came of a form (its maker or a moderator); names only when it is not anonymous */
  getChannelFormResults: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/forms/{id}/results.csv: The answers as a table (its maker or a moderator) */
  getChannelFormResultsCsv: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/forms: The forms of a channel, with how many answered and whether the caller did */
  getChannelForms: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/pages/{id}/backlinks: Pages of the channel that link to this one */
  getChannelPageBacklinks: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/pages/graph: Which pages of a channel link to which */
  getChannelPagesGraph: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/pages/search: Pages of a channel by words and tag */
  getChannelPagesSearch: { params: { cid: string | number }; query: { q?: string; tag?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/playlists: Playlists shared to a channel by people of its community */
  getChannelPlaylists: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/whiteboards/{id}: One whiteboard with its strokes */
  getChannelWhiteboard: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/whiteboards/{id}/svg: One whiteboard as an SVG picture, to keep or share */
  getChannelWhiteboardSvg: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/whiteboards: The channel's saved whiteboards, newest first, without their strokes */
  getChannelWhiteboards: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/world-room: The look of the central square of a voice channel's world and the things put in it */
  getChannelWorldRoom: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{channelId}/messages: Kanal mesajlarını listele */
  getChannelsChannelIdMessages: { params: { channelId: string | number }; query: { before?: string; limit?: number }; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /channels/{channelId}/pins: Kanalda sabitlenmiş mesajları listele */
  getChannelsChannelIdPins: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{channelId}/voice-members: Ses kanalı aktif üye listesi */
  getChannelsChannelIdVoiceMembers: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ userId?: string; socketId?: string; selfMute?: boolean; selfDeaf?: boolean; speaking?: boolean }> };
  /** GET /channels/{channelId}/webhooks: Kanalın webhook'larını listele */
  getChannelsChannelIdWebhooks: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Webhook"]> };
  /** GET /channels/{channelId}/webhooks/{webhookId}: Webhook bilgisini getir (token ile kimlik doğrulama) */
  getChannelsChannelIdWebhooksWebhookId: { params: { channelId: string | number; webhookId: string | number }; query: { token: string }; body: never; bodyRequired: false; response: Schemas["Webhook"] };
  /** GET /channels/{cid}/followers: Kanalı takip eden sunucular */
  getChannelsCidFollowers: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/forms/{id}/versions: The earlier versions of a form, the newest first (its maker or a moderator; at most 20) */
  getChannelsCidFormsIdVersions: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/forms/{id}/versions/{version}: One earlier version of a form, to be brought back by saving it again (its maker or a moderator) */
  getChannelsCidFormsIdVersionsVersion: { params: { cid: string | number; id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/messages: Kanal mesajlarını listele */
  getChannelsCidMessages: { params: { cid: string | number }; query: { before?: string; limit?: number }; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /channels/{cid}/pages: Pages of a channel, without their texts */
  getChannelsCidPages: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { pages?: Array<Schemas["ChannelPage"]>; may?: { write?: boolean; moderate?: boolean } } };
  /** GET /channels/{cid}/pages/{id}: One page */
  getChannelsCidPagesId: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["ChannelPage"] };
  /** GET /channels/{cid}/pages/{id}/changes: The changes typed together after a number of changes */
  getChannelsCidPagesIdChanges: { params: { cid: string | number; id: string | number }; query: { since: number }; body: never; bodyRequired: false; response: { seq?: number; changes?: Array<{ [key: string]: unknown }>; version?: number; title?: string; tags?: Array<string> } };
  /** GET /channels/{cid}/pages/{id}/live: The shared text of a page typed together (D10-11-11), as of a number of changes */
  getChannelsCidPagesIdLive: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { seq?: number; version?: number; title?: string; tags?: Array<string>; state?: string; may?: { [key: string]: unknown } } };
  /** GET /channels/{cid}/pages/{id}/versions: Versions of a page, without their texts */
  getChannelsCidPagesIdVersions: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { versions?: Array<{ [key: string]: unknown }> } };
  /** GET /channels/{cid}/pages/{id}/versions/{version}: One earlier version of a page */
  getChannelsCidPagesIdVersionsVersion: { params: { cid: string | number; id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { [key: string]: unknown } };
  /** GET /channels/{cid}/pinned: Sabitlenmiş mesajlar */
  getChannelsCidPinned: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /channels/{cid}/polls: Kanaldaki anketler */
  getChannelsCidPolls: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Poll"]> };
  /** GET /channels/{cid}/tasks: Tasks of a channel */
  getChannelsCidTasks: { params: { cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { tasks?: Array<Schemas["ChannelTask"]>; may?: { write?: boolean; moderate?: boolean } } };
  /** GET /channels/{cid}/whiteboards/{id}/versions: The earlier versions of a whiteboard, the newest first (at most 20) */
  getChannelsCidWhiteboardsIdVersions: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /channels/{cid}/whiteboards/{id}/versions/{version}: One earlier version of a whiteboard, to be opened in a drawing session and saved again */
  getChannelsCidWhiteboardsIdVersionsVersion: { params: { cid: string | number; id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /client-error/recent: Son client hatalarini listele (admin) */
  getClientErrorRecent: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/me: Kendi sosyal bağlantılarımı getir */
  getConnectionsMe: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/platforms: Desteklenen platformların listesi */
  getConnectionsPlatforms: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/spotify: Spotify OAuth akışını başlat */
  getConnectionsSpotify: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/spotify/callback: Spotify OAuth callback */
  getConnectionsSpotifyCallback: { params: Record<string, never>; query: { code: string; state: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/spotify/now-playing: Şu an Spotify'da çalan parça */
  getConnectionsSpotifyNowPlaying: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /connections/users/{userId}: Kullanıcının sosyal bağlantılarını listele */
  getConnectionsUsersUserId: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /csrf-token: CSRF token al */
  getCsrfToken: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { csrfToken?: string } };
  /** GET /discover: Sunucu keşif listesi */
  getDiscover: { params: Record<string, never>; query: { category?: "gaming" | "music" | "art" | "tech" | "education" | "community" | "anime" | "science" | "social" | "other"; q?: string; sort?: "members" | "newest" | "name" | "online" | "relevance"; interests?: string }; body: never; bodyRequired: false; response: Array<Schemas["Server"]> };
  /** GET /discover/categories: Kategori listesi */
  getDiscoverCategories: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ id: "gaming" | "music" | "art" | "tech" | "education" | "community" | "anime" | "science" | "social" | "other"; label: string }> };
  /** GET /discover/creators: People listed as creators, newest listing first */
  getDiscoverCreators: { params: Record<string, never>; query: { q?: string; limit?: number; after?: string }; body: never; bodyRequired: false; response: { next: string | null; creators: Array<{ id: string; username: string; displayName: string; avatarUrl: string | null; avatarColor: string | null; listedAt: number; creator: { name: string; headline: string; bio: string; links: Array<{ label?: string; url?: string }>; fields: Array<{ label?: string; value?: string }> }; communities: Array<{ _id?: string; name?: string; iconUrl?: string | null; memberCount?: number }> }> } };
  /** GET /discover/events: Upcoming events of the communities listed in Discover */
  getDiscoverEvents: { params: Record<string, never>; query: { limit?: number; category?: "gaming" | "music" | "art" | "tech" | "education" | "community" | "anime" | "science" | "social" | "other" }; body: never; bodyRequired: false; response: { events: Array<{ id: string; title: string; description: string; startsAt: string; endsAt: string | null; recurring: boolean; activity: string | null; going: number; member: boolean; community: { _id: string; name: string; iconUrl: string | null; category: string; memberCount: number } }> } };
  /** GET /discover/featured: Öne çıkan sunucular */
  getDiscoverFeatured: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Server"]> };
  /** GET /discover/options: What this installation's discovery offers */
  getDiscoverOptions: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { relevance?: boolean } };
  /** GET /dm: DM listesi */
  getDm: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /dm/{dmId}/messages: DM mesajlarını listele */
  getDmDmIdMessages: { params: { dmId: string | number }; query: { before?: string; limit?: number }; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /e2e/feature-status: İstemcide doğrulanmış mesaj E2EE kullanılabilirliği */
  getE2EEFeatureStatus: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { enabled?: boolean } };
  /** GET /e2e/keys/{userId}: Kullanıcının public key'ini getir */
  getE2EEKey: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { hasKey?: boolean; userId?: string; publicKey?: string | null; keyVersion?: number | null; algorithm?: string | null; updatedAt?: number | null } };
  /** GET /email/verify: E-posta doğrulama linkini işle */
  getEmailVerify: { params: Record<string, never>; query: { token: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/actor/{username}: ActivityPub Actor nesnesi */
  getFederationActorUsername: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/discover: Yeni peer'leri otomatik kesif */
  getFederationDiscover: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/fetch-remote: Uzak sunucudan veri getir */
  getFederationFetchRemote: { params: Record<string, never>; query: { url: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/followers: Takipçi listesi */
  getFederationFollowers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { followers?: Array<{ [key: string]: unknown }> } };
  /** GET /federation/followers/{username}: Takipçi listesi (ActivityPub OrderedCollection) */
  getFederationFollowersUsername: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/following: Takip edilen kullanıcı listesi */
  getFederationFollowing: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { following?: Array<{ [key: string]: unknown }> } };
  /** GET /federation/following/{username}: Takip edilen listesi (ActivityPub OrderedCollection) */
  getFederationFollowingUsername: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/health: Federation alt sistemi saglik durumu */
  getFederationHealth: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/info: Bu instance'in federation bilgisi */
  getFederationInfo: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/notifications: Federasyon bildirimleri */
  getFederationNotifications: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { items?: Array<{ [key: string]: unknown }> } };
  /** GET /federation/outbox/{username}: ActivityPub Outbox — kullanıcının yayınladığı aktiviteler */
  getFederationOutboxUsername: { params: { username: string | number }; query: { page?: boolean; min_id?: string; max_id?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/peers: Peer listesini getir */
  getFederationPeers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/profile: Uzak kullanıcı profili getir */
  getFederationProfile: { params: Record<string, never>; query: { actorUrl: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/servers: Federe sunuculari listele */
  getFederationServers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/social/followers: Takipcileri listele */
  getFederationSocialFollowers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/social/following: Takip edilenleri listele */
  getFederationSocialFollowing: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/social/notifications: Federation bildirimlerini listele */
  getFederationSocialNotifications: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/social/profile: Kullanicinin federe profil bilgisi */
  getFederationSocialProfile: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/social/timeline: Federe sosyal zaman cizelgesi */
  getFederationSocialTimeline: { params: Record<string, never>; query: { limit?: number; before?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/stats: Federation istatistikleri */
  getFederationStats: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/timeline: Federasyon zaman çizelgesi */
  getFederationTimeline: { params: Record<string, never>; query: { limit?: number; before?: string }; body: never; bodyRequired: false; response: { items?: Array<{ [key: string]: unknown }>; hasMore?: boolean } };
  /** GET /federation/users/{username}: ActivityPub Actor profili */
  getFederationUsersUsername: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/users/{username}/followers: Takipçi listesi (ActivityPub) */
  getFederationUsersUsernameFollowers: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/users/{username}/following: Takip edilen listesi (ActivityPub) */
  getFederationUsersUsernameFollowing: { params: { username: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/users/{username}/notes/{noteId}: Tekil ActivityPub Note (mesaj) nesnesi */
  getFederationUsersUsernameNotesNoteId: { params: { username: string | number; noteId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/users/{username}/outbox: ActivityPub outbox — gönderilen aktiviteler */
  getFederationUsersUsernameOutbox: { params: { username: string | number }; query: { page?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /federation/webfinger: WebFinger kullanıcı keşfi */
  getFederationWebfinger: { params: Record<string, never>; query: { resource: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /feedback: Feedback, newest first (feedback.read) */
  getFeedback: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /feedback/{id}: One feedback with its answers (feedback.read) */
  getFeedbackId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /feedback/mine: The person's own feedback that may be answered, with the answers (support tickets) */
  getFeedbackMine: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /friends: Kabul edilmiş arkadaşları listele */
  getFriends: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["PublicUser"]> };
  /** GET /friends/blocks: Engellenen kullanicilari listele */
  getFriendsBlocks: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /friends/pending: Bekleyen arkadaşlık isteklerini listele */
  getFriendsPending: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ sender?: Schemas["PublicUser"] }> };
  /** GET /games/me: The caller's own games and achievements */
  getGamesMe: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { games?: Array<{ game?: string; played?: number; won?: number; lastAt?: number }>; achievements?: Array<{ id?: string; have?: number; need?: number; reached?: boolean }> } };
  /** GET /group-dm: Grup DM listesi */
  getGroupDm: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /group-dm/{gid}: Grup DM detayı */
  getGroupDmGid: { params: { gid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /group-dm/{gid}/messages: Grup DM mesajları */
  getGroupDmGidMessages: { params: { gid: string | number }; query: { before?: string; limit?: number }; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /guardian: The caller's parental-control links, as teen and as guardian */
  getGuardian: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /health: Genel sağlık kontrolü (DB ping dahil) */
  getHealth: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { status?: string; uptime?: number; version?: string } };
  /** GET /health/ice-config: WebRTC ICE yapılandırması */
  getHealthIceConfig: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /health/live: Liveness probe (Kubernetes) */
  getHealthLive: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /health/ready: Readiness probe — DB ve Redis bağlantısı */
  getHealthReady: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["ReadinessResult"] };
  /** GET /health/regions: The regions of the deployment, which takes writes, the standbys and their lag */
  getHealthRegions: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /health/server/{sid}: Belirli bir sunucunun sağlık durumu */
  getHealthServerSid: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /health/stats: Sistem metrikleri (CPU, memory, uptime) */
  getHealthStats: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /inbox: List unified inbox entries */
  getInbox: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /invite/{code}: Davet onizleme sayfasi (OG meta + HTML) */
  getInviteCode: { params: { code: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /invites/{code}/qr: Davet QR kodu (HTML sayfasi) */
  getInvitesCodeQr: { params: { code: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /invites/{code}/qr/data: Davet QR kodu JSON verisi */
  getInvitesCodeQrData: { params: { code: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /invites/{code}/qr/png: Davet QR kodu PNG gorsel */
  getInvitesCodeQrPng: { params: { code: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /labs: The Labs features and whether each is on for the caller, with why */
  getLabs: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /link-preview: URL onizleme bilgisi getir (OG meta) */
  getLinkPreview: { params: Record<string, never>; query: { url: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /link-preview/allowed: Onizlemeye izin verilen domain listesi */
  getLinkPreviewAllowed: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/categories: Paket türleri ve kategorileri; bu sunucuda kapalı olanlar */
  getMarketplaceCategories: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/installs: Kendi kurulumların ya da bir topluluğunkiler */
  getMarketplaceInstalls: { params: Record<string, never>; query: { serverId?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/packages: Onaylanmış paketleri ara ve süz */
  getMarketplacePackages: { params: Record<string, never>; query: { kind?: "theme" | "plugin" | "game" | "template"; q?: string; category?: string; tag?: string; publisher?: string; featured?: boolean; sort?: "newest" | "updated" | "name"; limit?: number; offset?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/packages/{id}: Paketin ayrıntıları ve sürümleri */
  getMarketplacePackagesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/packages/{id}/download: Son sürümün imzalanmış baytları */
  getMarketplacePackagesIdDownload: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/packages/{id}/versions/{version}/download: Bir sürümün imzalanmış baytları */
  getMarketplacePackagesIdVersionsVersionDownload: { params: { id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /marketplace/publisher: Kendi yayıncı kaydın ve paketlerin */
  getMarketplacePublisher: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /users/me: Oturum açmış kullanıcıyı getir */
  getMe: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["User"] };
  /** GET /me: Giriş yapan kullanıcı bilgileri */
  getMeOp: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["User"] };
  /** GET /media/gif/search: GIF arama (Tenor) */
  getMediaGifSearch: { params: Record<string, never>; query: { q: string; limit?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /media/gif/trending: Trend GIFler */
  getMediaGifTrending: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /media/proxy: Uzak medya proxy (SSRF korumalı) */
  getMediaProxy: { params: Record<string, never>; query: { url: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /messages/{channelId}: Kanal mesajlarını getir (cursor tabanlı sayfalama) */
  getMessages: { params: { channelId: string | number }; query: { limit?: number; before?: string; after?: string }; body: never; bodyRequired: false; response: { messages?: Array<Schemas["Message"]>; hasMore?: boolean } };
  /** GET /messages/{id}/history: Mesaj düzenleme geçmişi */
  getMessagesIdHistory: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /mobile/info: Uygulama sürüm ve push yapılandırma bilgisi */
  getMobileInfo: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { pushEnabled?: boolean; minVersion?: string } };
  /** GET /nodeinfo/2.1: NodeInfo 2.1 — sunucu meta verisi */
  getNodeinfo21: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["NodeInfo"] };
  /** GET /notes: The caller's own notes without their texts */
  getNotes: { params: Record<string, never>; query: { q?: string; tag?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /notes/graph: Which of the caller's notes link to which */
  getNotesGraph: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /notes/{id}: One note */
  getNotesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /notes/{id}/backlinks: The notes that link to this one */
  getNotesIdBacklinks: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /notes/{id}/versions: Earlier versions of a note */
  getNotesIdVersions: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /notes/{id}/versions/{version}: One earlier version of a note */
  getNotesIdVersionsVersion: { params: { id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /notification-prefs: Kullanıcının bildirim tercihlerini getir */
  getNotificationPrefs: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /outgoing-webhooks/events: Desteklenen webhook event türleri */
  getOutgoingWebhooksEvents: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<string> };
  /** GET /plugins: Public marketplace bot/plugin listesi */
  getPlugins: { params: Record<string, never>; query: { q?: string; featured?: boolean; page?: number; limit?: number }; body: never; bodyRequired: false; response: { plugins?: Array<Schemas["PluginEntry"]>; total?: number; page?: number; pages?: number } };
  /** GET /plugins/{pluginId}: Belirli plugin detayı */
  getPluginsPluginId: { params: { pluginId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["PluginEntry"] };
  /** GET /podcast/{channelId}/episodes: Podcast episodelerini listele */
  getPodcastChannelIdEpisodes: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /podcast/{channelId}/feed.json: Kanal podcast JSON feed */
  getPodcastChannelIdFeedJson: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /podcast/{channelId}/record/status: Kayıt durumunu sorgula */
  getPodcastChannelIdRecordStatus: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /podcast/{channelId}/rss: Kanal podcast RSS feed */
  getPodcastChannelIdRss: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /podcast/embed/{episodeId}: Episode embed player */
  getPodcastEmbedEpisodeId: { params: { episodeId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/reaction-roles: Roles by reaction in the channels the caller sees */
  getReactionRoles: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["ReactionRoleRule"]> };
  /** GET /saved: List saved items */
  getSaved: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /scheduled/{channelId}: Zamanlanmış mesajları listele */
  getScheduledChannelId: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /e2ee/conversations/{id}: Konuşmanın şifreleme durumu ve katılabilecek cihazlar */
  getSealedConversation: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /e2ee/conversations/{id}/files/{file}: Mühürlü dosyayı indir */
  getSealedFile: { params: { id: string | number; file: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /search: Mesaj & kullanıcı ara */
  getSearch: { params: Record<string, never>; query: { q: string; serverId?: string; channelId?: string; type?: "messages" | "users" }; body: never; bodyRequired: false; response: unknown };
  /** GET /search/servers/{serverId}/members/search: Sunucu üyelerinde ara */
  getSearchServersServerIdMembersSearch: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /semantic/digest/{serverId}: Sunucu haftalık digest oluştur */
  getSemanticDigestServerId: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /semantic/engagement/{serverId}: Sunucu bağlılık analizi */
  getSemanticEngagementServerId: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}: Sunucu detayı */
  getServer: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["Server"] };
  /** GET /server-templates: Sunucu şablon listesi */
  getServerTemplates: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /server-templates/{id}: Tek şablon detayı */
  getServerTemplatesId: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/workspace/files: Files sent in the channels of a community that the caller may read, the newest first */
  getServerWorkspaceFiles: { params: { sid: string | number }; query: { before?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/workspace/search: Pages of a community by words and tag, in the channels the caller may read */
  getServerWorkspaceSearch: { params: { sid: string | number }; query: { q?: string; tag?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/by-slug/{slug}: Slug ile sunucu bul (public profil) */
  getServersBySlugSlug: { params: { slug: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/audit-log: Sunucu denetim günlüğünü getir */
  getServersServerIdAuditLog: { params: { serverId: string | number }; query: { limit?: number; offset?: number; action?: string; format?: "json" | "csv" }; body: never; bodyRequired: false; response: { entries?: Array<unknown>; total?: number } };
  /** GET /servers/{serverId}/bans: Ban listesini getir */
  getServersServerIdBans: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/bots: Sunucu botlarını listele */
  getServersServerIdBots: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Bot"]> };
  /** GET /servers/{serverId}/categories: Sunucudaki kategori listesi */
  getServersServerIdCategories: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/members/me/profile: Kendi sunucu profil bilgilerini getir */
  getServersServerIdMembersMeProfile: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/plugins: Sunucuya kurulu plugin'leri listele */
  getServersServerIdPlugins: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["InstalledPlugin"]> };
  /** GET /servers/{serverId}/sticker-packs: Sunucu sticker paketlerini listele */
  getServersServerIdStickerPacks: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/webhooks: Sunucuya ait webhook'ları listele */
  getServersServerIdWebhooks: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Webhook"]> };
  /** GET /servers/{serverId}/webhooks/{webhookId}: Belirli bir webhook'u getir */
  getServersServerIdWebhooksWebhookId: { params: { serverId: string | number; webhookId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["Webhook"] };
  /** GET /servers/{sid}: Sunucu detayini getir */
  getServersSid: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["Server"] };
  /** GET /servers/{sid}/audit-log: Sunucu denetim logu */
  getServersSidAuditLog: { params: { sid: string | number }; query: { limit?: number }; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /servers/{sid}/audit-log/verify: Topluluğun denetim günlüğünün değiştirilmediğini doğrula */
  getServersSidAuditLogVerify: { params: { sid: string | number }; query: { seq?: number; seal?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/templates: Workflows to start from */
  getServersSidAutomationTemplates: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/workflows: The workflows of a community */
  getServersSidAutomationWorkflows: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/workflows/{wid}: One workflow */
  getServersSidAutomationWorkflowsWid: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/workflows/{wid}/export: The workflow as a document to import elsewhere */
  getServersSidAutomationWorkflowsWidExport: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/workflows/{wid}/runs: The history of runs, newest first */
  getServersSidAutomationWorkflowsWidRuns: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automation/workflows/{wid}/versions: The saved versions, newest first */
  getServersSidAutomationWorkflowsWidVersions: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/automod: List server AutoMod rules */
  getServersSidAutomod: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/bans: Ban listesi */
  getServersSidBans: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ [key: string]: unknown }> };
  /** GET /servers/{sid}/boosts: Sunucu boost listesi */
  getServersSidBoosts: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channel-perms/export: Kanal izinlerini JSON olarak disari aktar */
  getServersSidChannelPermsExport: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channels: List server channels */
  getServersSidChannels: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channels/{cid}: Get server channel */
  getServersSidChannelsCid: { params: { sid: string | number; cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channels/{cid}/perms: Kanal izin override'larini listele */
  getServersSidChannelsCidPerms: { params: { sid: string | number; cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channels/{cid}/perms/audit-log: Kanal izin degisiklik gecmisi */
  getServersSidChannelsCidPermsAuditLog: { params: { sid: string | number; cid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/channels/{cid}/perms/inheritance/{roleId}: Rol izin miras zincirini getir */
  getServersSidChannelsCidPermsInheritanceRoleId: { params: { sid: string | number; cid: string | number; roleId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/dashboards: The community's dashboards, by name */
  getServersSidDashboards: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/dashboards/{id}/versions: The earlier versions of a dashboard, the newest first (at most 20) */
  getServersSidDashboardsIdVersions: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/dashboards/{id}/versions/{version}: One earlier version of a dashboard, to be brought back by saving it again */
  getServersSidDashboardsIdVersionsVersion: { params: { sid: string | number; id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/emojis: Ozel emojileri sayfalı listele */
  getServersSidEmojis: { params: { sid: string | number }; query: { limit?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/emojis/all: Sunucu tum ozel emojilerini getir (sayfalama yok) */
  getServersSidEmojisAll: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/events: Sunucu etkinliklerini listele */
  getServersSidEvents: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/events/{eid}: Etkinlik detayı */
  getServersSidEventsEid: { params: { sid: string | number; eid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/game-courses: The courses of a community for one game, by name (Mini Golf unless the game is given) */
  getServersSidGameCourses: { params: { sid: string | number }; query: { game?: "mini-golf" | "parkour-party" | "mini-kart-racing" | "last-one-standing" | "hide-and-seek" | "mini-football" | "dodgeball-arena" }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/game-courses/{id}: One course with its holes */
  getServersSidGameCoursesId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/game-courses/{id}/versions: The earlier versions of a course, the newest first (at most 20) */
  getServersSidGameCoursesIdVersions: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/game-courses/{id}/versions/{version}: One earlier version of a course, to be brought back by keeping it again */
  getServersSidGameCoursesIdVersionsVersion: { params: { sid: string | number; id: string | number; version: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/games: Ranking of the games of a community */
  getServersSidGames: { params: { sid: string | number }; query: { game?: "mini-golf" | "eight-ball-pool" | "tower-chaos" | "mini-kart-racing" | "parkour-party" | "mini-football" | "hide-and-seek" | "dodgeball-arena" | "escape-room" | "last-one-standing" }; body: never; bodyRequired: false; response: { standings?: Array<{ userId?: string; name?: string; played?: number; won?: number }> } };
  /** GET /servers/{sid}/gifs: Sunucu GIF favorilerini listele (sayfalı) */
  getServersSidGifs: { params: { sid: string | number }; query: { limit?: number }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/gifs/all: Sunucu tüm GIF favorilerini getir */
  getServersSidGifsAll: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/members: Sunucu uyelerini listele */
  getServersSidMembers: { params: { sid: string | number }; query: { limit?: number; cursor?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/og-image: Sunucu Open Graph SVG gorsel */
  getServersSidOgImage: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/onboarding/status: Kullanicinin onboarding durumunu getir */
  getServersSidOnboardingStatus: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/outgoing-webhooks: Sunucudaki outgoing webhook listesi */
  getServersSidOutgoingWebhooks: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/roles: Sunucu rolleri listele */
  getServersSidRoles: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Role"]> };
  /** GET /servers/{sid}/slug: Sunucu slug bilgisini getir */
  getServersSidSlug: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/stats: Sunucu genel istatistikleri */
  getServersSidStats: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/stats/activity: Mesaj aktivite trendi */
  getServersSidStatsActivity: { params: { sid: string | number }; query: { tz?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/stats/export.csv: İstatistikleri CSV olarak dışa aktar */
  getServersSidStatsExportCsv: { params: { sid: string | number }; query: { days?: number; tz?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/stats/growth: Üye büyüme trendi */
  getServersSidStatsGrowth: { params: { sid: string | number }; query: { days?: number; tz?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/stats/retention: Üye retention oranı */
  getServersSidStatsRetention: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{sid}/tournaments: Tournaments of the games of a community, with who meets whom */
  getServersSidTournaments: { params: { sid: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/vanity/{slug}: Vanity URL ile sunucu bul */
  getServersVanitySlug: { params: { slug: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /soundboard: Soundboard seslerini listele */
  getSoundboard: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /sso/config: Aktif SSO yapılandırmasını getir */
  getSsoConfig: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /sso/oidc/callback: OIDC callback — token değişimi ve oturum açma */
  getSsoOidcCallback: { params: Record<string, never>; query: { code: string; state: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /sso/oidc/start: OIDC oturumu başlat — IdP'ye yönlendirme */
  getSsoOidcStart: { params: Record<string, never>; query: { serverId?: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /sso/saml/metadata: SAML SP metadata XML — IdP'ye yüklenecek */
  getSsoSamlMetadata: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /sso/saml/start: SAML oturumu başlat — AuthnRequest ile IdP'ye yönlendir */
  getSsoSamlStart: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /status: The state of each part of the service and the incidents of the last 30 days */
  getStatus: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /status/incidents.atom: The incidents as an Atom feed */
  getStatusIncidentsAtom: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /status/subscription: Whether the caller is told of incidents in the app */
  getStatusSubscription: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /threads/channel/{channelId}: Kanaldaki thread'leri listele */
  getThreadsChannelChannelId: { params: { channelId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Thread"]> };
  /** GET /threads/{threadId}: Thread detayı */
  getThreadsThreadId: { params: { threadId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["Thread"] };
  /** GET /threads/{threadId}/messages: Thread mesajları */
  getThreadsThreadIdMessages: { params: { threadId: string | number }; query: { before?: string; limit?: number }; body: never; bodyRequired: false; response: Array<Schemas["Message"]> };
  /** GET /transport: The transports this server offers */
  getTransport: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { protocolVersion: number; transports: Array<"websocket" | "webtransport"> } };
  /** GET /users/{userId}: Kullanıcı profili getir */
  getUserById: { params: { userId: string | number }; query: { server?: string }; body: never; bodyRequired: false; response: Schemas["PublicUser"] };
  /** GET /users/{userId}/badges: Kullanıcı rozetleri */
  getUsersUserIdBadges: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ key?: string; label?: string; icon?: string; awardedAt?: number }> };
  /** GET /users/{userId}/mutual-servers: Ortak sunucuları listele */
  getUsersUserIdMutualServers: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: Array<{ _id?: string; name?: string; icon?: string }> };
  /** GET /users/{userId}/presence: Kullanıcı anlık çevrimiçi durumu */
  getUsersUserIdPresence: { params: { userId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: { userId?: string; online?: boolean; status?: "online" | "idle" | "dnd" | "offline"; statusText?: string } };
  /** GET /voicemsg/{vmId}/transcript: Sesli mesaj transkripsiyonunu getir */
  getVoicemsgVmIdTranscript: { params: { vmId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /webauthn/credentials: Kayıtlı passkey'leri listele */
  getWebauthnCredentials: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /webpush/vapid-public-key: VAPID public key (Web Push için) */
  getWebpushVapidPublicKey: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { publicKey?: string } };
  /** GET /.well-known/nodeinfo: NodeInfo tanımlayıcısı */
  getWellKnownNodeinfo: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Schemas["NodeInfoIndex"] };
  /** GET /.well-known/webfinger: WebFinger — kullanıcı keşfi */
  getWellKnownWebfinger: { params: Record<string, never>; query: { resource: string }; body: never; bodyRequired: false; response: unknown };
  /** GET /health/e2ee: E2EE subsystem sağlık kontrolü */
  healthE2EE: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: { enabled?: boolean; keysRegistered?: number } };
  /** POST /servers/{serverId}/join: Sunucuya katıl (public) */
  joinServer: { params: { serverId: string | number }; query: Record<string, never>; body: { inviteCode?: string }; bodyRequired: false; response: unknown };
  /** POST /e2ee/conversations/{id}/files: İstemcide mühürlenmiş dosya yükle (en çok 12 MB) */
  keepSealedFile: { params: { id: string | number }; query: Record<string, never>; body: Blob | ArrayBuffer | Uint8Array; bodyRequired: true; response: unknown };
  /** GET /appeals/against-owners: Sunucu sahiplerinin kararlarına itirazlar (kurulum yöneticileri) */
  listAppealsAgainstOwners: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /appeals: Hakkımda verilen yasaklama, susturma ve atma kararları ile itirazlarım */
  listMyAppeals: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers: Kullanicinin katildigi sunuculari listele */
  listMyServers: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: Array<Schemas["Server"]> };
  /** GET /e2ee/invitations: Bu cihazı bekleyen davetler (MLS Welcome) */
  listSealedInvitations: { params: Record<string, never>; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/appeals: Sunucuda bekleyen itirazlar */
  listServerAppeals: { params: { serverId: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/members: Sunucu üyelerini listele */
  listServerMembers: { params: { serverId: string | number }; query: { limit?: number; cursor?: string }; body: never; bodyRequired: false; response: { members?: Array<Schemas["Member"]>; cursor?: string | null } };
  /** POST /login: Kullanıcı girişi */
  login: { params: Record<string, never>; query: Record<string, never>; body: Schemas["LoginRequest"]; bodyRequired: true; response: Schemas["AuthResponse"] };
  /** POST /logout: Oturumu kapat */
  logout: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /activity: Aktiviteyi güncelle veya sil */
  patchActivity: { params: Record<string, never>; query: Record<string, never>; body: { type?: "playing" | "listening" | "watching" | "streaming" | "coding" | "reading" | "custom"; name?: string; detail?: string; url?: string; emoji?: string }; bodyRequired: false; response: unknown };
  /** PATCH /admin/marketplace/{botId}: Bot güncelle (isFeatured toggle vb.) */
  patchAdminMarketplaceBotId: { params: { botId: string | number }; query: Record<string, never>; body: { isFeatured?: boolean }; bodyRequired: false; response: Schemas["BotMarketplaceEntry"] };
  /** PATCH /admin/marketplace/bots/{botId}: Botu onayla, öne çıkar, doğrula ya da çalışan bota bağla */
  patchAdminMarketplaceBotsBotId: { params: { botId: string | number }; query: Record<string, never>; body: { approved?: boolean; featured?: boolean; verified?: boolean; executableBotId?: string; reason?: string }; bodyRequired: true; response: unknown };
  /** PATCH /admin/users/{id}: Kullanıcıyı güncelle (admin) */
  patchAdminUsersId: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /bots/marketplace/{botId}: Bot güncelle (sadece admin) */
  patchBotsMarketplaceBotId: { params: { botId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /channels/{cid}/tasks/{id}: Change a task made from a known version */
  patchChannelsCidTasksId: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: { title?: string; assigneeId?: string | null; dueAt?: number | null; done?: boolean; version: number }; bodyRequired: true; response: Schemas["ChannelTask"] };
  /** PATCH /discover/settings: Sunucu keşif ayarları güncelle */
  patchDiscoverSettings: { params: Record<string, never>; query: Record<string, never>; body: { serverId?: string; category?: "gaming" | "music" | "art" | "tech" | "education" | "community" | "anime" | "science" | "social" | "other"; discoverable?: boolean; description?: string; tags?: Array<string> }; bodyRequired: false; response: unknown };
  /** PATCH /federation/notifications/read-all: Tüm federasyon bildirimlerini okundu işaretle */
  patchFederationNotificationsReadAll: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /federation/social/notifications/read-all: Tum bildirimleri okundu isaretle */
  patchFederationSocialNotificationsReadAll: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /group-dm/{gid}: Grup DM güncelle */
  patchGroupDmGid: { params: { gid: string | number }; query: Record<string, never>; body: { name?: string }; bodyRequired: false; response: unknown };
  /** PATCH /inbox/{id}/read: Mark one inbox entry read */
  patchInboxIdRead: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /inbox/read-all: Mark all inbox entries read */
  patchInboxReadAll: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /me: Profil güncelle */
  patchMe: { params: Record<string, never>; query: Record<string, never>; body: { displayName?: string; bio?: string; status?: "online" | "idle" | "dnd" | "offline"; presenceVisibility?: "visible" | "hidden"; dmPrivacy?: "everyone" | "friends" | "none"; pronouns?: string }; bodyRequired: false; response: Schemas["User"] };
  /** PATCH /me/banner-color: Banner rengi güncelle */
  patchMeBannerColor: { params: Record<string, never>; query: Record<string, never>; body: { bannerColor?: string }; bodyRequired: false; response: unknown };
  /** PATCH /{messageId}: Mesajı düzenle */
  patchMessageId: { params: { messageId: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: Schemas["Message"] };
  /** PATCH /messages/{id}: Mesajı düzenle */
  patchMessagesId: { params: { id: string | number }; query: Record<string, never>; body: { content?: string }; bodyRequired: true; response: Schemas["Message"] };
  /** PATCH /podcast/{channelId}/settings: Podcast ayarlarını güncelle */
  patchPodcastChannelIdSettings: { params: { channelId: string | number }; query: Record<string, never>; body: { title?: string; description?: string; coverUrl?: string }; bodyRequired: true; response: unknown };
  /** PATCH /polls/{pid}: Anketi düzenle (soru, seçenekler, süre — oy yokken) */
  patchPollsPid: { params: { pid: string | number }; query: Record<string, never>; body: { question?: string; options?: Array<string>; duration?: number; allowVoteChange?: boolean }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{sid}/reaction-roles/{rrId}: Make it one of the exclusive roles of its message, or an ordinary one */
  patchReactionRolesRrId: { params: { sid: string | number; rrId: string | number }; query: Record<string, never>; body: { exclusive: boolean }; bodyRequired: true; response: Schemas["ReactionRoleRule"] };
  /** PATCH /scheduled/{channelId}/{messageId}: Zamanlanmış mesajı güncelle */
  patchScheduledChannelIdMessageId: { params: { channelId: string | number; messageId: string | number }; query: Record<string, never>; body: { content?: string; scheduledAt?: number }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{serverId}/bots/{botId}: Botu pazaryeri kurulumuna aç/kapat (isPublic) */
  patchServersServerIdBotsBotId: { params: { serverId: string | number; botId: string | number }; query: Record<string, never>; body: { isPublic: boolean }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{serverId}/categories/{catId}: Kategoriyi güncelle */
  patchServersServerIdCategoriesCatId: { params: { serverId: string | number; catId: string | number }; query: Record<string, never>; body: { name?: string; position?: number; collapsed?: boolean }; bodyRequired: false; response: unknown };
  /** PATCH /servers/{serverId}/sticker-packs/{packId}/stickers/{stickerId}: Sticker meta verisini güncelle */
  patchServersServerIdStickerPacksPackIdStickersStickerId: { params: { serverId: string | number; packId: string | number; stickerId: string | number }; query: Record<string, never>; body: { name?: string; tags?: Array<string> }; bodyRequired: false; response: unknown };
  /** PATCH /servers/{serverId}/webhooks/{webhookId}: Webhook güncelle (isim, kanal, aktif/pasif) */
  patchServersServerIdWebhooksWebhookId: { params: { serverId: string | number; webhookId: string | number }; query: Record<string, never>; body: Schemas["UpdateWebhookRequest"]; bodyRequired: false; response: Schemas["Webhook"] };
  /** PATCH /servers/{sid}: Sunucu ayarlarini guncelle */
  patchServersSid: { params: { sid: string | number }; query: Record<string, never>; body: { name?: string; description?: string; icon?: string }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{sid}/automod/{rid}: Update an AutoMod rule */
  patchServersSidAutomodRid: { params: { sid: string | number; rid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /servers/{sid}/channels/{cid}: Update server channel */
  patchServersSidChannelsCid: { params: { sid: string | number; cid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /servers/{sid}/emojis/{emojiId}: Emoji adini guncelle */
  patchServersSidEmojisEmojiId: { params: { sid: string | number; emojiId: string | number }; query: Record<string, never>; body: { name: string }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{sid}/events/{eid}: Etkinliği güncelle */
  patchServersSidEventsEid: { params: { sid: string | number; eid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /servers/{sid}/members/{uid}: Uye bilgilerini guncelle (nick, roller) */
  patchServersSidMembersUid: { params: { sid: string | number; uid: string | number }; query: Record<string, never>; body: { nick?: string; roles?: Array<string> }; bodyRequired: true; response: unknown };
  /** PATCH /servers/{sid}/outgoing-webhooks/{id}: Webhook güncelle (kısmi) */
  patchServersSidOutgoingWebhooksId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /servers/{sid}/roles/{rid}: Rol güncelle */
  patchServersSidRolesRid: { params: { sid: string | number; rid: string | number }; query: Record<string, never>; body: { name?: string; color?: string; permissions?: number; displayOnProfile?: boolean; hoist?: boolean }; bodyRequired: false; response: Schemas["Role"] };
  /** PATCH /servers/{sid}/vanity: Vanity URL güncelle */
  patchServersSidVanity: { params: { sid: string | number }; query: Record<string, never>; body: { vanityUrl: string | null }; bodyRequired: true; response: unknown };
  /** PATCH /threads/{threadId}: Thread güncelle */
  patchThreadsThreadId: { params: { threadId: string | number }; query: Record<string, never>; body: { title?: string }; bodyRequired: false; response: Schemas["Thread"] };
  /** PATCH /threads/{threadId}/lock: Thread'i kilitle / kilidini kaldır */
  patchThreadsThreadIdLock: { params: { threadId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /threads/{threadId}/pin: Thread'i sabitle / sabitlemeden kaldır */
  patchThreadsThreadIdPin: { params: { threadId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PATCH /webauthn/credentials/{id}: Passkey adını güncelle */
  patchWebauthnCredentialsId: { params: { id: string | number }; query: Record<string, never>; body: { name: string }; bodyRequired: true; response: unknown };
  /** POST /2fa/backup-codes/regenerate: Yedek kodlari yeniden uret (eskiler gecersizlesir) */
  post2faBackupCodesRegenerate: { params: Record<string, never>; query: Record<string, never>; body: { password: string }; bodyRequired: true; response: unknown };
  /** POST /2fa/check: Giriş sırasında 2FA kodu kontrol et */
  post2faCheck: { params: Record<string, never>; query: Record<string, never>; body: { tempToken: string; code: string }; bodyRequired: true; response: { token?: string } };
  /** POST /2fa/step-up: Step-up proof with a TOTP or backup code (level 2) for one action scope */
  post2faStepUp: { params: Record<string, never>; query: Record<string, never>; body: { code: string; scope: Schemas["StepUpScope"] }; bodyRequired: true; response: { ok?: boolean; stepUp?: Schemas["StepUpGrant"]; usedBackup?: boolean; remaining?: number } };
  /** POST /account/age: Declare the age of an account made before the age policy */
  postAccountAge: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /account/handoff: Offer a conversation, a message, a link, a call, a game or clipboard text to another session of the caller */
  postAccountHandoff: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /account/handoff/{id}/accept: Accept an offer; what it carries is given once */
  postAccountHandoffAccept: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /account/handoff/{id}/decline: Decline an offer, or take one back */
  postAccountHandoffDecline: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /account/media/collections: Make a playlist or an album */
  postAccountMediaCollections: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /account/profile-faces/links: Verify a page that links back with rel=me or carries the code */
  postAccountProfileFacesLinks: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/badges/award: Kullanıcıya rozet ver */
  postAdminBadgesAward: { params: Record<string, never>; query: Record<string, never>; body: { userId: string; badgeKey: string }; bodyRequired: true; response: unknown };
  /** POST /admin/broadcast: Tüm kullanıcılara bildirim gönder */
  postAdminBroadcast: { params: Record<string, never>; query: Record<string, never>; body: { message: string; type?: "info" | "warning" | "maintenance" }; bodyRequired: true; response: { sent?: number } };
  /** POST /admin/federation/blacklist: Blacklist'e domain ekle */
  postAdminFederationBlacklist: { params: Record<string, never>; query: Record<string, never>; body: { domain: string; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /admin/federation/rotate-key: Federation RSA key çiftini rotate et */
  postAdminFederationRotateKey: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/federation/whitelist: Whitelist'e domain ekle */
  postAdminFederationWhitelist: { params: Record<string, never>; query: Record<string, never>; body: { domain: string; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /admin/incidents: Open an incident */
  postAdminIncidents: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/incidents/{id}/updates: Add an update; the stage resolved closes the incident */
  postAdminIncidentsIdUpdates: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/ip-bans: IP banla (admin) */
  postAdminIpBans: { params: Record<string, never>; query: Record<string, never>; body: { ip: string; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /admin/labs/{id}/rollback: Put a Labs switch back as it was before its last change */
  postAdminLabsIdRollback: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/make-first-admin: İlk admin kullanıcısını ata (kurulum) */
  postAdminMakeFirstAdmin: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/marketplace: Marketplace'e bot ekle */
  postAdminMarketplace: { params: Record<string, never>; query: Record<string, never>; body: Schemas["AddBotRequest"]; bodyRequired: true; response: Schemas["BotMarketplaceEntry"] };
  /** POST /admin/marketplace/packages/{id}/restore: Durdurulan paketi geri aç */
  postAdminMarketplacePackagesIdRestore: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /admin/marketplace/packages/{id}/revoke: Paketi ya da bir sürümünü durdur */
  postAdminMarketplacePackagesIdRevoke: { params: { id: string | number }; query: Record<string, never>; body: { version?: string; reason: string }; bodyRequired: true; response: unknown };
  /** POST /admin/marketplace/refresh: Marketplace cache'ini yenile */
  postAdminMarketplaceRefresh: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: { refreshed?: boolean } };
  /** POST /admin/marketplace/reports/{id}/close: Bildirimi kapat */
  postAdminMarketplaceReportsIdClose: { params: { id: string | number }; query: Record<string, never>; body: { reason: string }; bodyRequired: true; response: unknown };
  /** POST /admin/marketplace/versions/{versionId}/review: Sürümü onayla ya da geri çevir */
  postAdminMarketplaceVersionsVersionIdReview: { params: { versionId: string | number }; query: Record<string, never>; body: { decision: "approve" | "reject"; digest: string; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /admin/reaction-roles: Make a rule in any community (capability reaction_roles.manage); recorded there and in the administration log */
  postAdminReactionRoles: { params: Record<string, never>; query: Record<string, never>; body: Schemas["CreateReactionRoleRequest"]; bodyRequired: true; response: Schemas["ReactionRoleRule"] };
  /** POST /admin/roles: Özel platform rolü oluştur */
  postAdminRoles: { params: Record<string, never>; query: Record<string, never>; body: { name: string; capabilities: Array<string> }; bodyRequired: true; response: unknown };
  /** POST /ai/auto-moderate: Otomatik moderasyon */
  postAiAutoModerate: { params: Record<string, never>; query: Record<string, never>; body: { content: string; serverId: string; userId?: string }; bodyRequired: true; response: { action?: "allow" | "warn" | "mute" | "kick" | "ban"; reason?: string; ruleId?: string; safe?: boolean; score?: number; provider?: string } };
  /** POST /ai/chat: AI sohbet asistani */
  postAiChat: { params: Record<string, never>; query: Record<string, never>; body: { messages: Array<{ [key: string]: unknown }>; channelId?: string; model?: string }; bodyRequired: true; response: unknown };
  /** POST /ai/moderate: Icerik AI ile moderasyon kontrolunden gec */
  postAiModerate: { params: Record<string, never>; query: Record<string, never>; body: { content: string; channelId?: string; serverId?: string }; bodyRequired: true; response: { flagged?: boolean; reason?: string; action?: "allow" | "warn" | "block"; provider?: string } };
  /** POST /ai/stream: AI yanitini akis (SSE) olarak al */
  postAiStream: { params: Record<string, never>; query: Record<string, never>; body: { prompt: string; channelId?: string; model?: string }; bodyRequired: true; response: unknown };
  /** POST /ai/stream/cancel: Aktif AI akisini iptal et */
  postAiStreamCancel: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /ai/translate: Metin çevir */
  postAiTranslate: { params: Record<string, never>; query: Record<string, never>; body: { consent?: string; text: string; targetLang?: string; sourceLang?: string }; bodyRequired: true; response: { translated?: string; provider?: string; targetLang?: string } };
  /** POST /bot/webhooks/{webhookId}: Webhook tetikle (bot → Bridge) */
  postBotWebhooksWebhookId: { params: { webhookId: string | number }; query: Record<string, never>; body: { content?: string; username?: string; embeds?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** POST /bots/interactions/{messageId}/reply: Bir kullanıcının çağırdığı slash komutuna bot olarak yanıt ver */
  postBotsInteractionsMessageIdReply: { params: { messageId: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: unknown };
  /** POST /bots/marketplace: Marketplace'e bot gönder (admin onayı gerekir) */
  postBotsMarketplace: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /bots/marketplace/{botId}/install: Pazaryeri botunu açık izin onayıyla sunucuya kur */
  postBotsMarketplaceBotIdInstall: { params: { botId: string | number }; query: Record<string, never>; body: { serverId: string; acceptedPermissions: unknown; type?: unknown; items?: "commands" | "messages:reply" }; bodyRequired: true; response: unknown };
  /** POST /bridges: Create channel bridge */
  postBridges: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /change-password: Şifre değiştir */
  postChangePassword: { params: Record<string, never>; query: Record<string, never>; body: { currentPassword: string; newPassword: string }; bodyRequired: true; response: unknown };
  /** POST /channels/{cid}/forms: Make a form */
  postChannelForms: { params: { cid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /channels/{cid}/whiteboards: Save a whiteboard */
  postChannelWhiteboard: { params: { cid: string | number }; query: Record<string, never>; body: { title: string; strokes: Array<{ tool: "pen" | "eraser" | "line" | "rect" | "circle" | "fill" | "text"; color: string; size: number; opacity?: number; points: Array<{ x: number; y: number }>; text?: string }> }; bodyRequired: true; response: unknown };
  /** POST /channels/{channelId}/polls/{pollId}/end: Anketi erken sonlandir */
  postChannelsChannelIdPollsPollIdEnd: { params: { channelId: string | number; pollId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /channels/{channelId}/voice-state: Ses durumunu güncelle (mute/deaf) */
  postChannelsChannelIdVoiceState: { params: { channelId: string | number }; query: Record<string, never>; body: { selfMute?: boolean; selfDeaf?: boolean }; bodyRequired: true; response: { ok?: boolean } };
  /** POST /channels/{channelId}/webhooks: Yeni webhook oluştur */
  postChannelsChannelIdWebhooks: { params: { channelId: string | number }; query: Record<string, never>; body: { name: string; avatar?: string }; bodyRequired: true; response: Schemas["Webhook"] };
  /** POST /channels/{cid}/follow: Duyuru kanalını takip et */
  postChannelsCidFollow: { params: { cid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /channels/{cid}/messages/{mid}/crosspost: Mesajı takipçi sunuculara yayınla */
  postChannelsCidMessagesMidCrosspost: { params: { cid: string | number; mid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /channels/{cid}/pages: Write a new page */
  postChannelsCidPages: { params: { cid: string | number }; query: Record<string, never>; body: { title: string; body: string }; bodyRequired: true; response: Schemas["ChannelPage"] };
  /** POST /channels/{cid}/pages/{id}/caret: Where a writer's caret is in a page typed together (D10-04-05); the channel's room hears it with who it is, nothing is kept */
  postChannelsCidPagesIdCaret: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: { replica: string; at?: Array<unknown> | null; gone?: boolean }; bodyRequired: true; response: void };
  /** POST /channels/{cid}/pages/{id}/changes: Changes typed on a device, taken in in the server's order; the rules of the channel hold for the text that comes out */
  postChannelsCidPagesIdChanges: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: { replica: string; since: number; ops: Array<{ [key: string]: unknown }>; title?: string; tags?: Array<string> }; bodyRequired: true; response: { seq?: number; version?: number; title?: string; tags?: Array<string>; missed?: Array<{ [key: string]: unknown }> } };
  /** POST /channels/{cid}/polls: Anket oluştur */
  postChannelsCidPolls: { params: { cid: string | number }; query: Record<string, never>; body: { question: string; options: Array<string>; duration?: number }; bodyRequired: true; response: Schemas["Poll"] };
  /** POST /channels/{cid}/tasks: Write a new task */
  postChannelsCidTasks: { params: { cid: string | number }; query: Record<string, never>; body: { title: string; assigneeId?: string | null; dueAt?: number | null }; bodyRequired: true; response: Schemas["ChannelTask"] };
  /** POST /client-error: Client-side hata raporla */
  postClientError: { params: Record<string, never>; query: Record<string, never>; body: { message?: string; stack?: string; url?: string }; bodyRequired: true; response: unknown };
  /** POST /discover/admin/feature: Sunucuyu öne çıkar / kaldır */
  postDiscoverAdminFeature: { params: Record<string, never>; query: Record<string, never>; body: { serverId: string; featured: boolean }; bodyRequired: true; response: unknown };
  /** POST /discover/search: Search listed communities by name, description or tags */
  postDiscoverSearch: { params: Record<string, never>; query: Record<string, never>; body: { query: string; category?: "gaming" | "music" | "art" | "tech" | "education" | "community" | "anime" | "science" | "social" | "other"; sort?: "members" | "name" | "newest" }; bodyRequired: true; response: Array<Schemas["Server"] & { searchMatch: "name" | "description" | "tag" }> };
  /** POST /dm/{userId}: DM mesajı gönder */
  postDmUserId: { params: { userId: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: unknown };
  /** POST /email/add: E-posta adresi ekle veya değiştir */
  postEmailAdd: { params: Record<string, never>; query: Record<string, never>; body: { email: string }; bodyRequired: true; response: unknown };
  /** POST /email/forgot: Şifre sıfırlama e-postası gönder */
  postEmailForgot: { params: Record<string, never>; query: Record<string, never>; body: { email: string }; bodyRequired: true; response: unknown };
  /** POST /email/resend: Doğrulama e-postasını yeniden gönder */
  postEmailResend: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /email/reset-password: Token ile şifreyi sıfırla */
  postEmailResetPassword: { params: Record<string, never>; query: Record<string, never>; body: { token: string; newPassword: string }; bodyRequired: true; response: unknown };
  /** POST /federation/announce: ActivityPub Announce (Boost/Repost) */
  postFederationAnnounce: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/follow: Uzak kullanıcıyı takip et (ActivityPub Follow) */
  postFederationFollow: { params: Record<string, never>; query: Record<string, never>; body: { actorUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/inbox/{username}: ActivityPub Inbox — uzak sunuculardan gelen aktiviteler */
  postFederationInboxUsername: { params: { username: string | number }; query: Record<string, never>; body: Blob | ArrayBuffer | Uint8Array; bodyRequired: true; response: unknown };
  /** POST /federation/join-remote: Uzak sunucuya katil */
  postFederationJoinRemote: { params: Record<string, never>; query: Record<string, never>; body: { serverUrl: string; inviteCode: string }; bodyRequired: true; response: unknown };
  /** POST /federation/like: ActivityPub Like — içeriği beğen */
  postFederationLike: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/peers: Yeni peer ekle */
  postFederationPeers: { params: Record<string, never>; query: Record<string, never>; body: { url: string }; bodyRequired: true; response: unknown };
  /** POST /federation/ping: Peer'e ping gonder (saglik kontrolu) */
  postFederationPing: { params: Record<string, never>; query: Record<string, never>; body: { url: string }; bodyRequired: true; response: unknown };
  /** POST /federation/social/announce: Icerigi federe networkte paylash (boost) */
  postFederationSocialAnnounce: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/social/follow: Uzak kullaniciyi takip et */
  postFederationSocialFollow: { params: Record<string, never>; query: Record<string, never>; body: { actorUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/social/like: Uzak icerigi begeni */
  postFederationSocialLike: { params: Record<string, never>; query: Record<string, never>; body: { objectUrl: string }; bodyRequired: true; response: unknown };
  /** POST /federation/users/{username}/inbox: ActivityPub inbox — gelen aktiviteler */
  postFederationUsersUsernameInbox: { params: { username: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /federation/users/{username}/outbox: ActivityPub outbox — Note yayınla (C2S) */
  postFederationUsersUsernameOutbox: { params: { username: string | number }; query: Record<string, never>; body: { content: string; sensitive?: boolean; summary?: string; inReplyTo?: string; visibility?: "public" | "unlisted" | "followers" }; bodyRequired: true; response: unknown };
  /** POST /feedback: Send feedback to the operators; the text is redacted, diagnostics are what the person saw */
  postFeedback: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /feedback/{id}/close: Mark feedback as dealt with (feedback.read) */
  postFeedbackClose: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /feedback/{id}/replies: Answer feedback, as the person who sent it or as support; the text is redacted */
  postFeedbackReplies: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /feedback/{id}/seen: The person saw the answers */
  postFeedbackSeen: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /friends/blocks: Kullaniciyi engelle */
  postFriendsBlocks: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /friends/request: Arkadaşlık isteği gönder */
  postFriendsRequest: { params: Record<string, never>; query: Record<string, never>; body: { username: string }; bodyRequired: true; response: unknown };
  /** POST /friends/{requestId}/accept: Arkadaşlık isteğini kabul et */
  postFriendsRequestIdAccept: { params: { requestId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /friends/{requestId}/decline: Arkadaşlık isteğini reddet */
  postFriendsRequestIdDecline: { params: { requestId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /group-dm: Grup DM oluştur */
  postGroupDm: { params: Record<string, never>; query: Record<string, never>; body: { name?: string; userIds: Array<string> }; bodyRequired: true; response: unknown };
  /** POST /group-dm/{gid}/members: Gruba üye ekle */
  postGroupDmGidMembers: { params: { gid: string | number }; query: Record<string, never>; body: { userId: string }; bodyRequired: true; response: unknown };
  /** POST /group-dm/{gid}/messages: Grup DM'e mesaj gönder */
  postGroupDmGidMessages: { params: { gid: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: Schemas["Message"] };
  /** POST /guardian/{id}/accept: The asked adult accepts; the locks hold from now on */
  postGuardianAccept: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /guardian/invite: A teen asks an adult to be their guardian */
  postGuardianInvite: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /interactions: Bot interaction webhook alici */
  postInteractions: { params: Record<string, never>; query: Record<string, never>; body: { type?: number; data?: { [key: string]: unknown }; token?: string }; bodyRequired: true; response: unknown };
  /** POST /interactions/{interactionId}/callback: Interaction callback gonder */
  postInteractionsInteractionIdCallback: { params: { interactionId: string | number }; query: Record<string, never>; body: { type?: number; data?: { [key: string]: unknown } }; bodyRequired: true; response: unknown };
  /** POST /invites/{code}/use: Davet kodunu kullanarak sunucuya katil */
  postInvitesCodeUse: { params: { code: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /logout-all: Tüm oturumları kapat */
  postLogoutAll: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /marketplace/installs: Kur ya da güncelle; izinler açıkça kabul edilir */
  postMarketplaceInstalls: { params: Record<string, never>; query: Record<string, never>; body: { packageId: string; version?: string; serverId?: string; acceptedPermissions: Array<string>; acceptedKey?: string }; bodyRequired: true; response: unknown };
  /** POST /marketplace/packages: İmzalı paketi incelemeye gönder */
  postMarketplacePackages: { params: Record<string, never>; query: Record<string, never>; body: { package: string; signature: string }; bodyRequired: true; response: unknown };
  /** POST /marketplace/packages/{id}/relist: Çekilen paketi yeniden listele */
  postMarketplacePackagesIdRelist: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /marketplace/packages/{id}/report: Paketi bildir */
  postMarketplacePackagesIdReport: { params: { id: string | number }; query: Record<string, never>; body: { reason: "malicious" | "broken" | "copied" | "offensive" | "misleading" | "other"; detail?: string; version?: string }; bodyRequired: true; response: unknown };
  /** POST /marketplace/packages/{id}/use: Şablondan topluluk oluştur */
  postMarketplacePackagesIdUse: { params: { id: string | number }; query: Record<string, never>; body: { version?: string; name?: string }; bodyRequired: true; response: unknown };
  /** POST /marketplace/packages/{id}/withdraw: Kendi paketini katalogdan çek */
  postMarketplacePackagesIdWithdraw: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /marketplace/publisher/verify: Alan adını anahtarla doğrula */
  postMarketplacePublisherVerify: { params: Record<string, never>; query: Record<string, never>; body: { domain: string }; bodyRequired: true; response: unknown };
  /** POST /me/avatar: Avatar yükle */
  postMeAvatar: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: false; response: unknown };
  /** POST /me/banner: Banner yükle */
  postMeBanner: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: false; response: unknown };
  /** POST /{messageId}/react: Mesaja emoji tepkisi ekle / kaldır */
  postMessageIdReact: { params: { messageId: string | number }; query: Record<string, never>; body: { emoji: string }; bodyRequired: true; response: unknown };
  /** POST /messages/{id}/react: Mesaja tepki ekle/kaldır */
  postMessagesIdReact: { params: { id: string | number }; query: Record<string, never>; body: { emoji: string }; bodyRequired: true; response: unknown };
  /** POST /mobile/push/badge/clear: iOS badge sayacını sıfırla */
  postMobilePushBadgeClear: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /mobile/push/register: Push token kaydet */
  postMobilePushRegister: { params: Record<string, never>; query: Record<string, never>; body: { token: string; platform: "ios" | "android" }; bodyRequired: true; response: unknown };
  /** POST /mobile/push/register-native: Native push token kaydet (APNs / FCM doğrudan) */
  postMobilePushRegisterNative: { params: Record<string, never>; query: Record<string, never>; body: { token: string; platform: "ios" | "android"; bundleId?: string }; bodyRequired: true; response: unknown };
  /** POST /notes: Write a new note */
  postNotes: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /pair/allow: Let the device that was looked at into the account; needs a fresh proof (X-Bridge-Step-Up) */
  postPairAllow: { params: Record<string, never>; query: Record<string, never>; body: { code: string; request: string }; bodyRequired: true; response: unknown };
  /** POST /pair/begin: A new device asks to be signed in by one that is signed in */
  postPairBegin: { params: Record<string, never>; query: Record<string, never>; body: { previous?: string }; bodyRequired: false; response: unknown };
  /** POST /pair/cancel: The new device gives its code up */
  postPairCancel: { params: Record<string, never>; query: Record<string, never>; body: { secret: string }; bodyRequired: true; response: unknown };
  /** POST /pair/collect: The new device asks whether it was allowed; if so it gets a session of its own, once */
  postPairCollect: { params: Record<string, never>; query: Record<string, never>; body: { secret: string }; bodyRequired: true; response: unknown };
  /** POST /pair/look: Which device asks with this code; from then on only this session can answer it */
  postPairLook: { params: Record<string, never>; query: Record<string, never>; body: { code: string }; bodyRequired: true; response: unknown };
  /** POST /pair/refuse: Refuse the device with this code */
  postPairRefuse: { params: Record<string, never>; query: Record<string, never>; body: { code: string }; bodyRequired: true; response: unknown };
  /** POST /password/remove: Sign in with passkeys only from now on; needs a fresh proof and two ways in that stay */
  postPasswordRemove: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /password/set: Give an account without a password one; needs a fresh proof */
  postPasswordSet: { params: Record<string, never>; query: Record<string, never>; body: { newPassword: string }; bodyRequired: true; response: unknown };
  /** POST /podcast/{channelId}/episodes: Yeni episode ekle */
  postPodcastChannelIdEpisodes: { params: { channelId: string | number }; query: Record<string, never>; body: { title: string; description?: string; audioUrl: string; duration?: number }; bodyRequired: true; response: unknown };
  /** POST /podcast/{channelId}/record/start: Podcast kaydını başlat */
  postPodcastChannelIdRecordStart: { params: { channelId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /podcast/{channelId}/record/stop: Podcast kaydını durdur */
  postPodcastChannelIdRecordStop: { params: { channelId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /polls/{pid}/close: Anketi kapat */
  postPollsPidClose: { params: { pid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /polls/{pid}/vote: Ankete oy ver */
  postPollsPidVote: { params: { pid: string | number }; query: Record<string, never>; body: { optionIndex: number }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/reaction-roles: Give a role to whoever reacts to a message (MANAGE_ROLES, and the role below the caller's own) */
  postReactionRoles: { params: { sid: string | number }; query: Record<string, never>; body: { channelId: string; messageId: string; emoji: string; roleId: string; exclusive?: boolean }; bodyRequired: true; response: Schemas["ReactionRoleRule"] };
  /** POST /refresh/accounts: The accounts that are signed in in this browser, the one in use first */
  postRefreshAccounts: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /refresh/forget: Sign a waiting account out of this browser */
  postRefreshForget: { params: Record<string, never>; query: Record<string, never>; body: { account: string; push?: { [key: string]: unknown } }; bodyRequired: true; response: unknown };
  /** POST /refresh/park: The account in use waits, so that another one can sign in */
  postRefreshPark: { params: Record<string, never>; query: Record<string, never>; body: { push?: { [key: string]: unknown } }; bodyRequired: false; response: unknown };
  /** POST /refresh/switch: Use another account that is signed in here; needs no password and gives no proof for protected actions */
  postRefreshSwitch: { params: Record<string, never>; query: Record<string, never>; body: { account: string; push?: { [key: string]: unknown } }; bodyRequired: true; response: unknown };
  /** POST /saved: Save an item */
  postSaved: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /scheduled: Yeni zamanlanmis mesaj olustur */
  postScheduled: { params: Record<string, never>; query: Record<string, never>; body: { channelId: string; content: string; scheduledAt: number }; bodyRequired: true; response: unknown };
  /** POST /semantic/search: Semantik mesaj arama (AI embedding) */
  postSemanticSearch: { params: Record<string, never>; query: Record<string, never>; body: { query: string; serverId: string; limit?: number }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/events/import: Make events from an iCalendar file */
  postServerEventsImport: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /server-templates: Yeni sunucu şablonu oluştur */
  postServerTemplates: { params: Record<string, never>; query: Record<string, never>; body: { name: string; description?: string; icon?: string; tags?: Array<string> }; bodyRequired: true; response: unknown };
  /** POST /server-templates/{id}/apply: Şablonu uygula — yeni sunucu oluştur */
  postServerTemplatesIdApply: { params: { id: string | number }; query: Record<string, never>; body: { name: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/workspace/ask: A question answered from the pages of the community that the caller may read */
  postServerWorkspaceAsk: { params: { sid: string | number }; query: Record<string, never>; body: { consent?: string; question: string }; bodyRequired: true; response: { preview?: Schemas["AiPreview"]; answer?: string | null; provider?: string | null; cited?: Array<number>; degraded?: boolean; aiOff?: boolean; aiDisabledForServer?: boolean; sources?: Array<{ n?: number; pageId?: string; channelId?: string; channelName?: string; title?: string; snippet?: string; sent?: boolean }> } };
  /** POST /servers/{serverId}/bans: Kullanıcıyı banla */
  postServersServerIdBans: { params: { serverId: string | number }; query: Record<string, never>; body: { userId: string; reason?: string; deleteMessageDays?: number }; bodyRequired: true; response: unknown };
  /** POST /servers/{serverId}/bots: Yeni bot oluştur */
  postServersServerIdBots: { params: { serverId: string | number }; query: Record<string, never>; body: { name: string; description?: string }; bodyRequired: true; response: { bot?: Schemas["Bot"]; token?: string } };
  /** POST /servers/{serverId}/bots/{botId}/token: Bot token'ını yenile */
  postServersServerIdBotsBotIdToken: { params: { serverId: string | number; botId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: { token?: string } };
  /** POST /servers/{serverId}/categories: Yeni kategori oluştur */
  postServersServerIdCategories: { params: { serverId: string | number }; query: Record<string, never>; body: { name: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{serverId}/categories/reorder: Kategorileri yeniden sırala */
  postServersServerIdCategoriesReorder: { params: { serverId: string | number }; query: Record<string, never>; body: { order: Array<{ id?: string; position?: number }> }; bodyRequired: true; response: unknown };
  /** POST /servers/{serverId}/leave: Sunucudan ayrıl */
  postServersServerIdLeave: { params: { serverId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: { left?: boolean } };
  /** POST /servers/{serverId}/members/me/avatar: Sunucu profil resmi yükle */
  postServersServerIdMembersMeAvatar: { params: { serverId: string | number }; query: Record<string, never>; body: FormData; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/members/me/banner: Sunucu profil banner yükle */
  postServersServerIdMembersMeBanner: { params: { serverId: string | number }; query: Record<string, never>; body: FormData; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/members/{userId}/kick: Üyeyi sunucudan at */
  postServersServerIdMembersUserIdKick: { params: { serverId: string | number; userId: string | number }; query: Record<string, never>; body: { reason?: string }; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/members/{userId}/timeout: Üyeye timeout uygula */
  postServersServerIdMembersUserIdTimeout: { params: { serverId: string | number; userId: string | number }; query: Record<string, never>; body: { durationMs: number; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{serverId}/plugins: Sunucuya plugin kur */
  postServersServerIdPlugins: { params: { serverId: string | number }; query: Record<string, never>; body: { pluginId: string }; bodyRequired: true; response: Schemas["InstalledPlugin"] };
  /** POST /servers/{serverId}/sticker-packs: Yeni sticker paketi oluştur */
  postServersServerIdStickerPacks: { params: { serverId: string | number }; query: Record<string, never>; body: FormData; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/webhooks: Yeni webhook oluştur */
  postServersServerIdWebhooks: { params: { serverId: string | number }; query: Record<string, never>; body: Schemas["CreateWebhookRequest"]; bodyRequired: true; response: Schemas["Webhook"] };
  /** POST /servers/{sid}/automation/import: Make a workflow from an exported document; it starts paused */
  postServersSidAutomationImport: { params: { sid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/automation/workflows: Make a workflow; it starts paused */
  postServersSidAutomationWorkflows: { params: { sid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/automation/workflows/{wid}/pause: Pause or resume a workflow */
  postServersSidAutomationWorkflowsWidPause: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/automation/workflows/{wid}/restore: Save an earlier version again as the newest */
  postServersSidAutomationWorkflowsWidRestore: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/automation/workflows/{wid}/run: Run now, or test (nothing is done; each action is described) */
  postServersSidAutomationWorkflowsWidRun: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/automation/workflows/{wid}/runs/{rid}/cancel: Cancel a run that waits */
  postServersSidAutomationWorkflowsWidRunsRidCancel: { params: { sid: string | number; wid: string | number; rid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/automod: Create an AutoMod rule */
  postServersSidAutomod: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/banner: Sunucu banner resmi yükle */
  postServersSidBanner: { params: { sid: string | number }; query: Record<string, never>; body: FormData; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/bans: Kullanıcıyı banla */
  postServersSidBans: { params: { sid: string | number }; query: Record<string, never>; body: { userId: string; reason?: string; deleteMessageDays?: number }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/boosts: Sunucuyu boost et */
  postServersSidBoosts: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/channel-perms/bulk-sync: Kanal izinlerini toplu senkronize et */
  postServersSidChannelPermsBulkSync: { params: { sid: string | number }; query: Record<string, never>; body: { overrides?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/channel-perms/bulk-sync/preview: Toplu senkronizasyon onizlemesi (dry-run) */
  postServersSidChannelPermsBulkSyncPreview: { params: { sid: string | number }; query: Record<string, never>; body: { overrides?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/channel-perms/import: Kanal izinlerini JSON'dan iceri aktar */
  postServersSidChannelPermsImport: { params: { sid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/channels: Create server channel */
  postServersSidChannels: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/dashboards: Make a dashboard */
  postServersSidDashboards: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/events: Yeni etkinlik oluştur */
  postServersSidEvents: { params: { sid: string | number }; query: Record<string, never>; body: { title: string; description?: string; startTime: string; endTime?: string; type: "voice" | "stage" | "external"; location?: string; channelId?: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/events/{eid}/rsvp: Etkinliğe katıl (RSVP) */
  postServersSidEventsEidRsvp: { params: { sid: string | number; eid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/game-courses: Build a course (MANAGE_SERVER): for Mini Golf one to nine holes whose cups can be reached from their tees, for Parkour Party two to forty platforms whose checkpoints and finishes can be reached from the start, for Mini Kart Racing four to twenty-four corners of a track that can be raced, for Last One Standing ten to twenty rows of at least fifty tiles that can all be run to, for Hide & Seek up to twenty-four walls with the hiders' place walkable from the seeker's, for Mini Football a pitch's length, width and goal, for Dodgeball Arena a court's length, width and balls (D10-20-02) */
  postServersSidGameCourses: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/gifs/all: GIF favoriye ekle */
  postServersSidGifsAll: { params: { sid: string | number }; query: Record<string, never>; body: { url: string; title?: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/icon-image: Sunucu ikonu yükle */
  postServersSidIconImage: { params: { sid: string | number }; query: Record<string, never>; body: FormData; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/invites: Davet linki olustur */
  postServersSidInvites: { params: { sid: string | number }; query: Record<string, never>; body: { maxUses?: number | null; expiresIn?: number | null }; bodyRequired: false; response: { code?: string; url?: string } };
  /** POST /servers/{sid}/leave: Sunucudan ayril */
  postServersSidLeave: { params: { sid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/members/{uid}/kick: Üyeyi sunucudan at */
  postServersSidMembersUidKick: { params: { sid: string | number; uid: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/members/{uid}/roles: Üyeye rol ata */
  postServersSidMembersUidRoles: { params: { sid: string | number; uid: string | number }; query: Record<string, never>; body: { roleId: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/members/{userId}/kick: Kullanıcıyı at */
  postServersSidMembersUserIdKick: { params: { sid: string | number; userId: string | number }; query: Record<string, never>; body: { reason?: string }; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/members/{userId}/timeout: Kullanıcıyı sustur (timeout) */
  postServersSidMembersUserIdTimeout: { params: { sid: string | number; userId: string | number }; query: Record<string, never>; body: { duration?: number; reason?: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/onboarding/complete: Onboarding tamamlandi olarak isaretle */
  postServersSidOnboardingComplete: { params: { sid: string | number }; query: Record<string, never>; body: { answers?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/outgoing-webhooks: Yeni outgoing webhook oluştur */
  postServersSidOutgoingWebhooks: { params: { sid: string | number }; query: Record<string, never>; body: { url: string; events: Array<string>; name?: string }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/outgoing-webhooks/{id}/test: Webhook'a test isteği gönder */
  postServersSidOutgoingWebhooksIdTest: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/roles: Rol oluştur */
  postServersSidRoles: { params: { sid: string | number }; query: Record<string, never>; body: { name: string; color?: string; permissions?: number }; bodyRequired: true; response: Schemas["Role"] };
  /** POST /servers/{sid}/tournaments: Make a tournament (MANAGE_SERVER) */
  postServersSidTournaments: { params: { sid: string | number }; query: Record<string, never>; body: { name: string; game: "mini-golf" | "eight-ball-pool" | "tower-chaos" | "mini-kart-racing" | "parkour-party" | "mini-football" | "dodgeball-arena" | "last-one-standing"; places: 4 | 8 | 16 | 32 }; bodyRequired: true; response: unknown };
  /** POST /servers/{sid}/tournaments/{id}/players: Take part in a tournament */
  postServersSidTournamentsIdPlayers: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{sid}/tournaments/{id}/start: Draw the places by lot and begin (MANAGE_SERVER) */
  postServersSidTournamentsIdStart: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/voice/{channelId}/members/{userId}/mute: Mute or unmute someone in a call (MUTE_MEMBERS in that channel, and outranking them) */
  postServersVoiceMemberMute: { params: { serverId: string | number; channelId: string | number; userId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /servers/{serverId}/voice/{channelId}/members/{userId}/remove: Remove someone from a call (MOVE_MEMBERS in that channel, and outranking them) */
  postServersVoiceMemberRemove: { params: { serverId: string | number; channelId: string | number; userId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /soundboard: Soundboard'a yeni ses ekle */
  postSoundboard: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: true; response: unknown };
  /** POST /sso/saml/callback: SAML callback — SAMLResponse doğrulama ve oturum açma */
  postSsoSamlCallback: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: true; response: unknown };
  /** POST /step-up/password: Step-up proof with the account password (level 1) for one action scope */
  postStepUpPassword: { params: Record<string, never>; query: Record<string, never>; body: { password: string; scope: Schemas["StepUpScope"] }; bodyRequired: true; response: { ok?: boolean; stepUp?: Schemas["StepUpGrant"] } };
  /** POST /threads: Thread oluştur */
  postThreads: { params: Record<string, never>; query: Record<string, never>; body: { title: string; channelId: string; content?: string }; bodyRequired: true; response: Schemas["Thread"] };
  /** POST /threads/{threadId}/messages: Thread'e mesaj gönder */
  postThreadsThreadIdMessages: { params: { threadId: string | number }; query: Record<string, never>; body: { content: string }; bodyRequired: true; response: Schemas["Message"] };
  /** POST /upload: Dosya yükle (max 500MB, legacy — büyük dosyalar için /upload/chunk kullanın) */
  postUpload: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: true; response: { url?: string; fileName?: string; fileType?: string; size?: number; webp?: boolean; cdn?: string; key?: string } };
  /** POST /upload/chunk: Parçalı yükleme (chunked upload, max 2GB) */
  postUploadChunk: { params: Record<string, never>; query: Record<string, never>; body: Blob | ArrayBuffer | Uint8Array; bodyRequired: true; response: unknown };
  /** POST /upload/server-gif: Sunucu GIF emoji yükle */
  postUploadServerGif: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /voicemsg: Sesli mesaj yükle ve transkripsiyon başlat */
  postVoicemsg: { params: Record<string, never>; query: Record<string, never>; body: FormData; bodyRequired: true; response: { url?: string; duration?: number; transcriptId?: string } };
  /** POST /webauthn/login/begin: Passkey giriş sürecini başlat */
  postWebauthnLoginBegin: { params: Record<string, never>; query: Record<string, never>; body: { username?: string }; bodyRequired: false; response: unknown };
  /** POST /webauthn/login/complete: Passkey giriş sürecini tamamla */
  postWebauthnLoginComplete: { params: Record<string, never>; query: Record<string, never>; body: { credential?: { [key: string]: unknown } }; bodyRequired: true; response: unknown };
  /** POST /webauthn/register/complete: Passkey kayıt sürecini tamamla */
  postWebauthnRegisterComplete: { params: Record<string, never>; query: Record<string, never>; body: { credential?: { [key: string]: unknown }; name?: string }; bodyRequired: true; response: unknown };
  /** POST /webhooks/{webhookId}: Webhook endpoint (dış servisler için) */
  postWebhooksWebhookId: { params: { webhookId: string | number }; query: Record<string, never>; body: { content?: string; embeds?: Array<unknown> }; bodyRequired: true; response: unknown };
  /** POST /webhooks/{webhookId}/{token}: Webhook tetikle (harici servisler için — token ile, auth gerekmez) */
  postWebhooksWebhookIdToken: { params: { webhookId: string | number; token: string | number }; query: Record<string, never>; body: Schemas["WebhookTriggerRequest"]; bodyRequired: true; response: void };
  /** POST /webpush/subscribe: Web push bildirim aboneliği kaydet */
  postWebpushSubscribe: { params: Record<string, never>; query: Record<string, never>; body: { subscription: { [key: string]: unknown } }; bodyRequired: true; response: unknown };
  /** POST /webpush/test: Test push bildirimi gönder */
  postWebpushTest: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** POST /webpush/unsubscribe: Web push aboneliğini iptal et */
  postWebpushUnsubscribe: { params: Record<string, never>; query: Record<string, never>; body: { endpoint: string }; bodyRequired: true; response: unknown };
  /** PUT /account/ai-key: Keep one's own key for an AI provider, replacing any earlier one (needs a fresh proof) */
  putAccountAiKey: { params: Record<string, never>; query: Record<string, never>; body: { provider: "openai" | "groq" | "openrouter" | "gemini"; key: string; model?: string }; bodyRequired: true; response: unknown };
  /** PUT /account/handoff/settings: Allow or stop clipboard text between the caller's devices (off by default) */
  putAccountHandoffSettings: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/look: Keep a look in the caller's account */
  putAccountLook: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/media/collections/{id}: Rename a collection or change its items, from the revision read */
  putAccountMediaCollection: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/media/history: Turn the play history on or off; off clears it */
  putAccountMediaHistory: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/profile-faces/audience: Who may see the bio, website, location and pronouns */
  putAccountProfileFacesAudience: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/profile-faces/creator-listing: Ask to be listed as a creator in Discover, or to be taken out */
  putAccountProfileFacesCreatorListing: { params: Record<string, never>; query: Record<string, never>; body: { listed: boolean }; bodyRequired: true; response: { listed: boolean; listedAt: number | null; held: boolean; eligible: boolean; reason: "NO_CREATOR_FACET" | "CREATOR_FACET_NOT_PUBLIC" | "TEEN" | "HELD" | null | null } };
  /** PUT /account/profile-faces/facets: Keep all facets at once; a kind left out is removed */
  putAccountProfileFacesFacets: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /account/spaces: Keep the caller's spaces in their account */
  putAccountSpaces: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /admin/incidents/{id}/postmortem: Write the postmortem of a resolved incident, or take it away with null */
  putAdminIncidentsIdPostmortem: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /admin/labs/{id}: Switch a Labs feature off for everybody, or on again */
  putAdminLabsId: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /admin/marketplace/packages/{id}/featured: Öne çıkar */
  putAdminMarketplacePackagesIdFeatured: { params: { id: string | number }; query: Record<string, never>; body: { featured: boolean }; bodyRequired: true; response: unknown };
  /** PUT /admin/marketplace/publishers/{id}/suspended: Yayıncıyı askıya al ya da geri aç */
  putAdminMarketplacePublishersIdSuspended: { params: { id: string | number }; query: Record<string, never>; body: { suspended: boolean; reason?: string }; bodyRequired: true; response: unknown };
  /** PUT /admin/roles/{roleId}: Özel platform rolünü değiştir */
  putAdminRolesRoleId: { params: { roleId: string | number }; query: Record<string, never>; body: { name: string; capabilities: Array<string> }; bodyRequired: true; response: unknown };
  /** PUT /admin/users/{id}/creator-hold: Take a creator listing out of Discover, or put it back */
  putAdminUsersIdCreatorHold: { params: { id: string | number }; query: Record<string, never>; body: { held: boolean; reason?: string }; bodyRequired: true; response: unknown };
  /** PUT /admin/users/{userId}/roles/{roleId}: Kullanıcıya platform rolü ver */
  putAdminUsersUserIdRolesRoleId: { params: { userId: string | number; roleId: string | number }; query: Record<string, never>; body: { expiresAt?: number | null }; bodyRequired: false; response: unknown };
  /** PUT /channels/{cid}/forms/{id}: Change or close a form (its maker or a moderator) */
  putChannelForm: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /channels/{cid}/forms/{id}/response: Answer, or change the caller's answer, while the form is open */
  putChannelFormResponse: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /channels/{cid}/playlists/{id}: Share one of the caller's playlists to the channel */
  putChannelPlaylist: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /channels/{cid}/whiteboards/{id}: Rename a whiteboard, or replace its strokes, from a known version */
  putChannelWhiteboard: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: { title: string; version: number; strokes?: Array<{ tool: "pen" | "eraser" | "line" | "rect" | "circle" | "fill" | "text"; color: string; size: number; opacity?: number; points: Array<{ x: number; y: number }>; text?: string }> }; bodyRequired: true; response: unknown };
  /** PUT /channels/{cid}/world-room: Change the room (whoever may manage the channel); the world of the channel shows it at once */
  putChannelWorldRoom: { params: { cid: string | number }; query: Record<string, never>; body: { theme: "classic" | "night" | "garden" | "festival" | "winter"; items: Array<{ kind: "bench" | "table" | "plant" | "lamp" | "crate" | "tree" | "rug" | "flowers"; x: number; z: number; turned?: boolean }>; version: number }; bodyRequired: true; response: unknown };
  /** PUT /channels/{cid}/pages/{id}: Change a page made from a known version */
  putChannelsCidPagesId: { params: { cid: string | number; id: string | number }; query: Record<string, never>; body: { title: string; body: string; version: number }; bodyRequired: true; response: Schemas["ChannelPage"] };
  /** PUT /connections/me/{platform}: Sosyal bağlantı ekle veya güncelle */
  putConnectionsMePlatform: { params: { platform: string | number }; query: Record<string, never>; body: { username: string }; bodyRequired: true; response: unknown };
  /** PUT /guardian/{id}/locks: The guardian sets the locks */
  putGuardianLocks: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /labs/choice: Choose a Labs channel and the features to leave out or turn on */
  putLabsChoice: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /marketplace/publisher: Yayıncı ol ya da imza anahtarını değiştir */
  putMarketplacePublisher: { params: Record<string, never>; query: Record<string, never>; body: { handle: string; name?: string; publicKey: string; proof: string }; bodyRequired: true; response: unknown };
  /** PUT /notes/{id}: Change a note made from a known version */
  putNotesId: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /notification-prefs: Kanal bazlı bildirim tercihini güncelle */
  putNotificationPrefs: { params: Record<string, never>; query: Record<string, never>; body: { channelId: string; level: "all" | "mentions" | "mute" | "default" }; bodyRequired: true; response: unknown };
  /** PUT /notification-prefs/server: Sunucu bazlı bildirim tercihini güncelle */
  putNotificationPrefsServer: { params: Record<string, never>; query: Record<string, never>; body: { serverId: string; level: "all" | "mentions" | "mute" | "default" }; bodyRequired: true; response: unknown };
  /** PUT /saved/{id}/reminder: Set a saved-item reminder */
  putSavedIdReminder: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /servers/{serverId}/members/me/facet: The face put forward in a community, or none */
  putServerMemberFacet: { params: { serverId: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /server-templates/{id}: Şablon güncelle (sadece oluşturan) */
  putServerTemplatesId: { params: { id: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** PUT /servers/{serverId}/members/me/profile: Sunucu profilini güncelle */
  putServersServerIdMembersMeProfile: { params: { serverId: string | number }; query: Record<string, never>; body: { nickname?: string; bio?: string; pronouns?: string; bannerColor?: string }; bodyRequired: true; response: unknown };
  /** PUT /servers/{sid}/automation/workflows/{wid}: Save a new version */
  putServersSidAutomationWorkflowsWid: { params: { sid: string | number; wid: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** PUT /servers/{sid}/channel-perms/batch: Coklu izni tek seferde guncelle */
  putServersSidChannelPermsBatch: { params: { sid: string | number }; query: Record<string, never>; body: { updates?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** PUT /servers/{sid}/channels/{cid}/perms/{roleId}: Rol icin kanal izni ayarla */
  putServersSidChannelsCidPermsRoleId: { params: { sid: string | number; cid: string | number; roleId: string | number }; query: Record<string, never>; body: { allow?: number; deny?: number }; bodyRequired: true; response: unknown };
  /** PUT /servers/{sid}/dashboards/{id}: Change a dashboard made from a known version */
  putServersSidDashboardsId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /servers/{sid}/game-courses/{id}: Change a course made from a known version (MANAGE_SERVER); the course as it was is kept */
  putServersSidGameCoursesId: { params: { sid: string | number; id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** PUT /servers/{sid}/onboarding: Onboarding sorularini kaydet / guncelle */
  putServersSidOnboarding: { params: { sid: string | number }; query: Record<string, never>; body: { questions?: Array<{ [key: string]: unknown }> }; bodyRequired: true; response: unknown };
  /** PUT /servers/{sid}/slug: Sunucu slug'ını güncelle */
  putServersSidSlug: { params: { sid: string | number }; query: Record<string, never>; body: { slug: string }; bodyRequired: true; response: unknown };
  /** PUT /sso/servers/{serverId}/config: Sunucu SSO yapılandırmasını güncelle */
  putSsoServersServerIdConfig: { params: { serverId: string | number }; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** PUT /status/subscription: Be told of incidents in the app */
  putStatusSubscription: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
  /** GET /e2ee/conversations/{id}/log: Şifreli iletileri sırayla oku */
  readSealedLog: { params: { id: string | number }; query: { after?: number }; body: never; bodyRequired: false; response: unknown };
  /** POST /refresh: Access token yenile (httpOnly cookie ile) */
  refreshToken: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: { token?: string } };
  /** POST /register: Yeni kullanıcı kaydı */
  register: { params: Record<string, never>; query: Record<string, never>; body: Schemas["RegisterRequest"]; bodyRequired: true; response: Schemas["AuthResponse"] };
  /** POST /e2e/keys: Public key kaydet */
  registerE2EEKey: { params: Record<string, never>; query: Record<string, never>; body: { publicKey: string; keyVersion?: number; algorithm?: "X25519" }; bodyRequired: true; response: unknown };
  /** PUT /e2ee/devices/{id}: Bu cihazı şifreli konuşmalar için kaydet ve anahtar paketlerini ver */
  registerSealedDevice: { params: { id: string | number }; query: Record<string, never>; body: { packages: Array<string>; lastResort?: string | null }; bodyRequired: true; response: unknown };
  /** DELETE /e2ee/conversations/{id}/files/{file}: Kendi gönderdiği mühürlü dosyayı geri al */
  removeSealedFile: { params: { id: string | number; file: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** DELETE /e2ee/invitations/{id}: Kullanılan daveti kaldır */
  removeSealedInvitation: { params: { id: string | number }; query: Record<string, never>; body: never; bodyRequired: false; response: unknown };
  /** GET /servers/{serverId}/search: Sunucu içi tam metin arama */
  searchServer: { params: { serverId: string | number }; query: { q: string; type?: "messages" | "members" | "channels" | "files"; page?: number; limit?: number }; body: never; bodyRequired: false; response: { results?: Array<Schemas["SearchResult"]>; hasMore?: boolean; total?: number } };
  /** GET /servers/{serverId}/semantic-search: pgvector semantik arama */
  semanticSearchServer: { params: { serverId: string | number }; query: { q: string; limit?: number }; body: never; bodyRequired: false; response: { results?: Array<Schemas["SearchResult"]> } };
  /** POST /messages/{channelId}/send: Mesaj gönder */
  sendMessage: { params: { channelId: string | number }; query: Record<string, never>; body: Schemas["SendMessageRequest"]; bodyRequired: true; response: Schemas["Message"] };
  /** POST /2fa/setup: 2FA kurulumu başlat (TOTP QR kodu) */
  setup2FA: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: { qrCode?: string; secret?: string } };
  /** GET /sso/callback: SSO OAuth callback */
  ssoCallback: { params: Record<string, never>; query: { code: string; state: string }; body: never; bodyRequired: false; response: unknown };
  /** POST /e2ee/conversations/{id}/packages: Cihazlardan birer anahtar paketi al (paket kullanılınca biter) */
  takeSealedPackages: { params: { id: string | number }; query: Record<string, never>; body: { devices: Array<string> }; bodyRequired: true; response: unknown };
  /** POST /moderation/{serverId}/timeout: Üyeye timeout ver */
  timeoutMember: { params: { serverId: string | number }; query: Record<string, never>; body: Schemas["TimeoutRequest"]; bodyRequired: true; response: unknown };
  /** PATCH /channels/{channelId}: Kanal güncelle */
  updateChannel: { params: { channelId: string | number }; query: Record<string, never>; body: Schemas["UpdateChannelRequest"]; bodyRequired: false; response: Schemas["Channel"] };
  /** PATCH /users/me: Profil güncelle */
  updateMe: { params: Record<string, never>; query: Record<string, never>; body: Schemas["UpdateUserRequest"]; bodyRequired: false; response: Schemas["User"] };
  /** PATCH /servers/{serverId}: Sunucu bilgilerini güncelle (yalnızca sahip) */
  updateServer: { params: { serverId: string | number }; query: Record<string, never>; body: Schemas["UpdateServerRequest"]; bodyRequired: false; response: Schemas["Server"] };
  /** POST /2fa/verify: 2FA kodu doğrulayarak aktifleştir */
  verify2FA: { params: Record<string, never>; query: Record<string, never>; body: { code: string }; bodyRequired: true; response: { ok?: boolean; backupCodes?: Array<string> } };
  /** POST /webauthn/register/begin: Passkey kayıt sürecini başlat */
  webauthnRegisterBegin: { params: Record<string, never>; query: Record<string, never>; body: unknown; bodyRequired: false; response: { [key: string]: unknown } };
  /** POST /webauthn/register/finish: WebAuthn / Passkey kayıt tamamla */
  webauthnRegisterFinish: { params: Record<string, never>; query: Record<string, never>; body: { [key: string]: unknown }; bodyRequired: true; response: unknown };
  /** POST /appeals/{id}/withdraw: İtirazımı geri çek */
  withdrawAppeal: { params: { id: string | number }; query: Record<string, never>; body: unknown; bodyRequired: false; response: unknown };
}
