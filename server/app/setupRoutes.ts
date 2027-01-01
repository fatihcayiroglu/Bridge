import { Application, Router, Request, Response, NextFunction } from 'express';
import { errorHandler, notFoundHandler } from '../middleware/errorHandler';

import { router as authRouter }             from '../routes/auth';
import serversRouter                        from '../routes/servers';
import { labsRouter }                       from '../routes/labs';
import { statusRouter }                     from '../routes/status';
import workspaceRouter                      from '../routes/workspace';
import notesRouter                          from '../routes/notes';
import messagesRouter, { messageItemRouter } from '../routes/messages';
import uploadRouter                         from '../routes/upload';
import { router as rolesRouter }            from '../routes/roles';
import channelsRouter                       from '../routes/channels/index';
import { router as dmRouter }               from '../routes/dm';
import serverGifsRouter                     from '../routes/serverGifs';
import scheduledRouter                      from '../routes/scheduled';
import healthRouter, { iceConfigHandler }  from '../routes/health';
import transportRouter from '../routes/transport';
import { swaggerRouter }                    from '../lib/swagger';
import mediaRouter                          from '../routes/media';
import customEmojiRouter                    from '../routes/customEmoji';
import serverAssetsRouter                   from '../routes/serverAssets';
import friendsRouter                        from '../routes/friends';
import categoriesRouter                     from '../routes/categories';
import moderationRouter                     from '../routes/moderation';
import voiceMsgRouter                       from '../routes/voicemsg';
import { createTranscriptionAssetsRouter } from '../routes/transcriptionAssets';
import gameActivityRouter from '../routes/gameActivity';
import { gameSdkGrantsRouter, sdkRouter } from '../routes/gameSdk';
import searchRouter                         from '../routes/search';
import pinsRouter                           from '../routes/pins';
import statsRouter                          from '../routes/stats';
import threadsRouter                        from '../routes/threads';
import usersRouter                          from '../routes/users';
import botsRouter                           from '../routes/bots';
import bridgeRouter                         from '../routes/bridge';
import botMarketplaceRouter                 from '../routes/bot-marketplace'; // Sprint 83
import webhooksRouter                       from '../routes/webhooks';
import pollsRouter                          from '../routes/polls';
import channelPagesRouter                   from '../routes/channelPages';
import channelFormsRouter                   from '../routes/channelForms';
import worldRoomsRouter                     from '../routes/worldRooms';
import accountMediaRouter                   from '../routes/mediaLibrary';
import myCalendarRouter                     from '../routes/myCalendar';
import channelPlaylistsRouter               from '../routes/channelPlaylists';
import gamesRouter                          from '../routes/games';
import serverGamesRouter                    from '../routes/serverGames';
import gameCoursesRouter                    from '../routes/gameCourses';
import serverTournamentsRouter              from '../routes/serverTournaments';
import soundboardRouter                     from '../routes/soundboard';
import discoverRouter, { adminDiscoverRouter } from '../routes/discover';
import badgesRouter                         from '../routes/badges';
import { pushRouter }                       from '../lib/notifications';
import aiRouter                             from '../routes/ai';
import { router as activityRouter }         from '../routes/activity';
import { router as e2eRouter }              from '../lib/e2e';
import federationRouter                     from '../routes/federation/index';
import twoFactorRouter                      from '../routes/twoFactor';
import stepUpRouter                         from '../routes/stepUp';
import accountsRouter from '../routes/accounts';
import pairingRouter from '../routes/pairing';
import webauthnRouter                       from '../routes/webauthn';
import emailRouter                          from '../routes/email';
import adminRouter                          from '../routes/admin';
import ssoRouter                            from '../routes/sso';
import invitePreviewRouter                  from '../routes/invitePreview';
import mobilePushRouter                     from '../routes/mobilePush';
import webpushRouter                        from '../routes/webpush';
import accountRouter                        from '../routes/account';
import guardianRouter                       from '../routes/guardian';
import feedbackRouter                       from '../routes/feedback';
import automationRouter                     from '../routes/automation';
import dashboardsRouter                     from '../routes/dashboards';
import whiteboardsRouter                    from '../routes/whiteboards';
import { securityTxt }                      from '../lib/securityTxt';
import { adminPersonalDataRequestsRouter }  from '../routes/personalDataRequests';
import interactionsRouter                   from '../routes/interactions';
import channelPermsRouter                   from '../routes/channelPerms';
import e2eeRouter                           from '../routes/e2ee';
import { appealsRouter, serverAppealsRouter } from '../routes/appeals';
import groupDmRouter                        from '../routes/groupDm';
import automodRouter                        from '../routes/automod';
import userConnectionsRouter                from '../routes/userConnections';
import { router as outgoingWebhooksRouter } from '../routes/outgoingWebhooks';
import { router as boostsRouter }           from '../routes/boosts'; // Sprint 93
import { router as spotifyOAuthRouter }     from '../routes/spotify-oauth'; // Sprint 93
import { router as announcementRouter } from '../routes/announcement'; // Sprint 94
import serverEventsRouter                   from '../routes/serverEvents';    // Sprint 95
import notificationPrefsRouter              from '../routes/notificationPrefs'; // Sprint 91
import inboxRouter                          from '../routes/inbox';
import savedRouter                          from '../routes/saved';
import serverMemberProfileRouter            from '../routes/serverMemberProfile'; // Sprint 91
import onboardingRouter                     from '../routes/onboarding';
import reactionRolesRouter                  from '../routes/reactionRoles';
import semanticRouter                       from '../routes/semantic';
import serverProfileRouter                  from '../routes/serverProfile';
import marketplaceRouter                    from '../routes/marketplace';
import serverTemplatesRouter                from '../routes/serverTemplates';
import clientErrorRouter                    from '../routes/client-error';
import podcastRouter                        from '../routes/podcast';
import linkPreviewRouter                    from '../routes/linkPreview';
import stickerPacksRouter                   from '../routes/sticker-packs'; // Sprint 82
import { metricsEndpoint }                  from '../middleware/metrics';
import { matrixAppServiceRouter }           from '../jobs/matrixLinks';
import { Users, Federation }               from '../db/repositories';
import pkg                                 from '../../package.json';

export function setupRoutes(app: Application): void {
  // Sprint D: /api/v1 canonical, /api versionless deprecated
  const deprecationMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    // The versionless mount of the auth router sits at `/api` itself, so it also sees every `/api/v1/...` request on
    // its way to the canonical router: those are not deprecated (tests/api-versioning-contract.test.ts).
    if (/^\/v1(\/|$)/.test(req.path)) { next(); return; }
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', '</api/v1>; rel="successor-version"');
    next();
  };

  const mountApi = (suffix: string, router: Router): void => {
    // Versionless route: deprecated — Deprecation: true header ekle
    app.use(`/api${suffix}`, deprecationMiddleware, router);
    // Canonical versioned route
    app.use(`/api/v1${suffix}`, router);
  };

  mountApi('', authRouter);
  mountApi('/servers', serversRouter);
  mountApi('/labs', labsRouter); // D10-24 Bridge Labs
  mountApi('/status', statusRouter); // D10-39-01/07/08/09 public status and incidents
  mountApi('/servers', workspaceRouter); // D10-11 Workspace across a community
  mountApi('/notes', notesRouter); // D10-12 a person's own notes
  mountApi('/channels', messagesRouter);
  mountApi('/messages', messageItemRouter);
  mountApi('/upload', uploadRouter);
  mountApi('/servers', rolesRouter);
  mountApi('/servers/:sid/emojis', customEmojiRouter);
  mountApi('/servers/:sid', serverAssetsRouter);
  // Voice REST routes (`/:channelId/voice-state|voice-members`) — OpenAPI
  // publishes them under `/channels/{channelId}/…`. Mounted under `/servers`
  // since the Sprint 108 split, the documented URLs answered 404 and the
  // handlers sat at `/api/servers/<channelId>/…` (voice-route-mount-contract.test.ts).
  mountApi('/channels', channelsRouter);
  // C3 sınıfı — YÖNLENDİRME DÜZELTMESİ. Router `mergeParams: true` kullanır ve
  // handler'lar `req.params.serverId` okur; eski `/servers` mount'unda bu
  // parametre HİÇ dolmuyordu. OpenAPI `/servers/{serverId}/categories` ilan
  // ediyor ve tests/categories.test.ts zaten bu yolla mount ediyordu.
  mountApi('/servers/:serverId/categories', categoriesRouter);
  mountApi('/dm', dmRouter);
  // C3 sınıfı — YÖNLENDİRME DÜZELTMESİ. Handler'lar `req.params.id` okur
  // (serverId DEĞİL); parametre adı BİLEREK korunur — kaynak değiştirilmez,
  // yalnız eksik ebeveyn segmenti eklenir. OpenAPI `/servers/{sid}/gifs`,
  // tests/serverGifs.test.ts ise `/api/servers/:id/gifs` ile mount ediyor.
  mountApi('/servers/:id/gifs', serverGifsRouter);
  mountApi('/scheduled', scheduledRouter);
  mountApi('/health', healthRouter);
  // D10-05-02: whether this server offers WebTransport beside WebSocket.
  mountApi('/transport', transportRouter);
  // Sprint 120: I7 — /api/rtc/ice-config yalnızca bu endpoint'i açar.
  // Önceden tüm healthRouter /api/rtc'ye mount ediliyordu; bu /api/rtc/stats,
  // /api/rtc/ready gibi istenmeyen path'leri açıyordu.
  app.get('/api/rtc/ice-config', iceConfigHandler);
  app.get('/api/v1/rtc/ice-config', iceConfigHandler);
  mountApi('/docs', swaggerRouter);
  mountApi('/media', mediaRouter);
  mountApi('/friends', friendsRouter);
  // C3 — YÖNLENDİRME DÜZELTMESİ: eskiden `/servers` altına mount ediliyordu.
  // moderationRouter `mergeParams: true` kullanır ve 6 handler'ın tamamı
  // `req.params.serverId` okur; ancak mount yolunda `:serverId` segmenti YOKTU.
  // Sonuç: gerçek yollar `/api/servers/audit-log`, `/api/servers/bans` oluyor,
  // `serverId` her zaman '' kalıyordu — belgelenen ve istemcinin çağırdığı
  // `/api/servers/:serverId/...` uçları ise 404 dönüyordu.
  // Sözleşme beş bağımsız kaynakla doğrulandı: handler'ların params kullanımı,
  // mergeParams, OpenAPI (`/servers/{sid}/audit-log`), istemci çağrıları ve
  // komşu sunucu-kapsamlı mount deseni. Param adı `serverId` OLMALIDIR —
  // handler'lar bu adı okur. (Sticker paketlerinde düzeltilen hatayla aynı sınıf.)
  mountApi('/servers/:serverId', moderationRouter);
  mountApi('/voice-messages', voiceMsgRouter);
  // P8-07: static, allow-listed model/runtime files for opt-in on-device transcription (no audio, no user data).
  // New route: canonical /api/v1 only (no deprecated versionless alias).
  app.use('/api/v1/transcription-assets', createTranscriptionAssetsRouter());
  // D10-05-45: what a Matrix homeserver calls; answered only while the operator's links run, with its token.
  app.use('/_matrix/app/v1', matrixAppServiceRouter());
  // X-P8-D / P8-06: user-set game activity presence; visibility evaluated per viewer on every read.
  app.use('/api/v1/game-activity', gameActivityRouter);
  // P8-06 game SDK (off unless BRIDGE_GAME_SDK): the user's grants, and the API a game calls with its grant token.
  app.use('/api/v1/game-sdk', gameSdkGrantsRouter);
  app.use('/api/v1/sdk', sdkRouter);
  mountApi('/search', searchRouter);
  mountApi('/servers', searchRouter);
  mountApi('/channels', pinsRouter);
  mountApi('/servers', statsRouter);
  mountApi('/threads', threadsRouter);
  mountApi('/threads/channel', threadsRouter);
  mountApi('/users', usersRouter);
  mountApi('/servers', botsRouter);
  mountApi('/bot', botsRouter);
  mountApi('/bots', botsRouter);
  mountApi('/bridges', bridgeRouter);
  mountApi('/bots/marketplace', botMarketplaceRouter); // Sprint 83: marketplace catalog
  mountApi('/push', pushRouter);
  mountApi('/channels', pollsRouter);
  mountApi('/channels', channelPagesRouter);
  mountApi('/channels', channelFormsRouter); // D10-20-06 forms of a channel
  mountApi('/channels', worldRoomsRouter); // D10-09-03 the room of a voice channel's world
  mountApi('/channels', whiteboardsRouter); // D10-11-07 whiteboards a channel keeps
  mountApi('/channels', channelPlaylistsRouter); // D10-21-04 playlists shared to a channel
  mountApi('/account/media', accountMediaRouter); // D10-21-05/06/08 a person's own media library
  mountApi('/account/calendar', myCalendarRouter); // D10-11-05 a person's own calendar across their communities
  mountApi('/servers', serverGamesRouter);
  mountApi('/servers', gameCoursesRouter); // D10-20-02: Mini Golf courses a community draws
  mountApi('/servers', serverTournamentsRouter);
  mountApi('/games', gamesRouter);
  mountApi('/polls', pollsRouter);
  mountApi('/servers/:sid/soundboard', soundboardRouter);
  mountApi('/discover', discoverRouter);
  mountApi('/admin/discover', adminDiscoverRouter);
  mountApi('', badgesRouter);

  mountApi('/ai', aiRouter);
  mountApi('/activity', activityRouter);
  mountApi('/e2e', e2eRouter);
  mountApi('/federation', federationRouter);
  mountApi('/2fa', twoFactorRouter);
  mountApi('/step-up', stepUpRouter);       // P7 B2: password step-up proof
  mountApi('/webauthn', webauthnRouter);
  mountApi('/pair', pairingRouter);
  mountApi('/refresh', accountsRouter);     // below the path of the refresh cookies, or the browser does not send them
  mountApi('/email', emailRouter);
  mountApi('/admin/data-requests', adminPersonalDataRequestsRouter); // P10: personal-data access requests
  mountApi('/admin', adminRouter);
  mountApi('/sso', ssoRouter);
  app.use('/invite', invitePreviewRouter);
  mountApi('/mobile', mobilePushRouter);
  mountApi('/webpush', webpushRouter);
  // Kisisel veri disa aktarma + hesap silme (FAZ 5/6).
  mountApi('/account', accountRouter);
  mountApi('/guardian', guardianRouter);
  mountApi('/feedback', feedbackRouter);
  mountApi('/interactions', interactionsRouter);
  mountApi('/servers/:sid/channels/:cid/permissions', channelPermsRouter);
  mountApi('/webhooks', botsRouter);
  // C3 sınıfı — YÖNLENDİRME DÜZELTMESİ. Handler'lar `req.params.channelId`
  // okur; eski `/channels` mount'unda hiç dolmuyordu. Bu ailenin CANLI bir
  // istemci çağıranı vardır (WebhookTab: `/api/channels/${id}/webhooks`),
  // OpenAPI aynı yolu ilan eder ve tests/webhooks.test.ts da onu kullanır.
  mountApi('/channels/:channelId/webhooks', webhooksRouter);
  mountApi('/gdm', groupDmRouter);
  mountApi('/e2ee', e2eeRouter);
  mountApi('/appeals', appealsRouter);
  mountApi('/servers/:serverId/appeals', serverAppealsRouter);
  mountApi('/servers/:sid/automod', automodRouter);
  mountApi('', userConnectionsRouter);
  mountApi('/servers', outgoingWebhooksRouter);
  mountApi('/servers', onboardingRouter);
  mountApi('/servers', automationRouter);    // D10-15: workflows of a community
  mountApi('/servers', dashboardsRouter);    // D10-20-07: dashboards of a community
  mountApi('/servers', boostsRouter);        // Sprint 93: Boost ekonomisi + vanity URL
  mountApi('/oauth',   spotifyOAuthRouter);   // Sprint 93: Spotify OAuth
  mountApi('/channels', announcementRouter);    // Sprint 94: Announcement crosspost/follow

  mountApi('/servers', serverEventsRouter);           // Sprint 95: Sunucu Etkinlikleri
  mountApi('/notification-prefs', notificationPrefsRouter); // Sprint 91: Bildirim tercihleri
  mountApi('/inbox', inboxRouter);
  mountApi('/saved', savedRouter);
  // Sunucu-kapsamlı üye profili: handler'lar `req.params.serverId` okur, mount onu SAĞLAMALI.
  // Final21 Faz 19: `/servers` altına bağlıydı → belgelenen `/api/servers/{serverId}/members/me/*`
  // uçlarının hepsi 404 dönüyordu (moderation/categories/GIF/webhook ile aynı sınıf;
  // genel koruma: tests/route-mount-params-contract.test.ts).
  mountApi('/servers/:serverId', serverMemberProfileRouter);    // Sprint 91: Per-server member profil
  mountApi('/servers/:sid/reaction-roles', reactionRolesRouter);
  mountApi('/semantic', semanticRouter);
  mountApi('/servers', serverProfileRouter);
  app.use('/s', serverProfileRouter);
  mountApi('/server-templates', serverTemplatesRouter);
  mountApi('/marketplace', marketplaceRouter);
  mountApi('/client-error', clientErrorRouter);
  mountApi('/podcast', podcastRouter);
  mountApi('/link-preview', linkPreviewRouter);
  // Faz 12 — YÖNLENDİRME DÜZELTMESİ: eskiden `/servers` altına mount ediliyordu.
  // Router yolları `/`, `/:packId`, `/:packId/stickers/:stickerId` olduğundan
  // belgelenen `/api/servers/:serverId/sticker-packs` uçları 404 dönüyor,
  // `mergeParams` için `:serverId` hiç doldurulmuyor (handler'lar '' görüyordu)
  // ve `/api/servers/:packId` serversRouter ile çakışıyordu.
  mountApi('/servers/:serverId/sticker-packs', stickerPacksRouter); // Sprint 82: sticker packs
  app.get('/metrics', metricsEndpoint);

  app.get(
    '/.well-known/webfinger',
    (req: Request, res: Response, next: NextFunction) => {
      const parsedUrl = (req as Request & { _parsedUrl?: { search?: string } })._parsedUrl;
      req.url = '/webfinger' + (parsedUrl?.search || '');
      federationRouter(req, res, next);
    }
  );

  // RFC 9116: how to report a security hole (lib/securityTxt.ts; directive 44).
  app.get('/.well-known/security.txt', (_req: Request, res: Response) => {
    res.type('text/plain; charset=utf-8').set('Cache-Control', 'public, max-age=86400').send(securityTxt());
  });

  app.get('/.well-known/nodeinfo', async (_req: Request, res: Response) => {
    const instanceUrl =
      process.env.INSTANCE_URL || `http://localhost:${process.env.PORT || 3001}`;
    res.json({
      links: [
        {
          rel: 'http://nodeinfo.diaspora.software/ns/schema/2.1',
          href: `${instanceUrl}/nodeinfo/2.1`,
        },
      ],
    });
  });

  app.get('/nodeinfo/2.1', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const userCount = await Users.count({}).catch(() => 0);
      const postCount = await Federation.countActivities({ type: 'Create' }).catch(() => 0);
      res.json({
        version: '2.1',
        software: { name: 'bridge', version: (pkg as { version: string }).version },
        protocols: ['activitypub'],
        usage: {
          users:      { total: userCount || 0, activeMonth: 0, activeHalfyear: 0 },
          localPosts: postCount || 0,
        },
        openRegistrations: !(process.env.DISABLE_REGISTRATION === 'true'),
        metadata: {
          nodeName:        process.env.INSTANCE_NAME || 'Bridge Instance',
          nodeDescription: process.env.INSTANCE_DESC || 'A Bridge chat server',
        },
      });
    } catch (e: unknown) {
      next(e);
    }
  });

  // Plugin HTTP surface: GET /api/plugins and each plugin's /api/plugins/<id>/* routes.
  // They are registered at runtime, after plugins load (runtime.ts), so they get their own
  // router mounted HERE, before the 404 handler. Registering them on `app` afterwards —
  // as runtime.ts did until Final21 Phase 14 — put them behind notFoundHandler: every
  // plugin request answered 404 and the marketplace, the server-settings Plugins tab and
  // the plugin page could never list a plugin.
  const pluginRouter = Router();
  app.use(pluginRouter);
  app.set(PLUGIN_ROUTER_SETTING, pluginRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
}

const PLUGIN_ROUTER_SETTING = 'bridge.pluginRouter';

/** The router plugin routes must be registered on (mounted before the 404 handler). */
export function pluginRouterOf(app: Application): Router {
  const router = app.get(PLUGIN_ROUTER_SETTING) as Router | undefined;
  if (!router) throw new Error('setupRoutes(app) must run before plugin routes are registered');
  return router;
}
