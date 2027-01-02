<!-- client/js/core/ActivityHostPanel.svelte
═════════════════════════════════════════════════════════════════════════════
ACTIVITY KONAĞI — Round 8 Activities entegrasyonu (istemci yarısı, panel)
═════════════════════════════════════════════════════════════════════════════

Sesli kanal içinden activity başlatan/katılan konak yüzeyi. Sunucudaki MEVCUT
sözleşmeyi kullanır (handlers/activities.ts + chess-arbiter + draw-together);
yeni bir sunucu protokolü icat edilmez.

Sorumluluk bölüşümü:
  · Bu panel  — yaşam döngüsü, socket abonelikleri (+yeniden bağlanma),
                başlat/ayrıl kontrolleri, iframe render'ı, oturum resync.
  · activity-bridge.ts — saf postMessage ↔ socket çevirisi (ayrı test edilir).

KASITLI SINIRLAR (ürün kararı — Round 8):
  · Yalnız `chess` ve `draw-together` mount edilir. `watch-together`
    sunucu senkron arka ucu Round 9'da hazırdır (wt:* protokolü), ancak
    istemci montajı YouTube gömme için CSP `frame-src` istisnası ürün
    sahibinin kararına dek KAPALIDIR; `word-snack`/`trivia` sayfasız.
  · Başlat düğmeleri yalnız ses kanalında VE rtc().isInVoice() iken görünür —
    sunucu authz'ı zaten voice oda üyeliği ister (fail-closed).
  · iframe sandbox: YALNIZ `allow-scripts` (Round 9). Round 8'deki
    `allow-same-origin` bayrağı same-origin içerikte sandbox izolasyonunu
    KENDİ KENDİNE yenilgiye uğratıyordu: gömülü sayfa parent DOM'una,
    localStorage'a ve BridgeRegistry socket'ine erişebilir, kendi sandbox
    özniteliğini sökebilirdi (HTML spesifikasyonunun tam olarak uyduğu
    kombinasyon). Artık sayfa OPAK origin'de çalışır; protokol referrer
    origin hedefli postMessage ile uyumlu (activity-bridge.ts + sayfalar).
    Sunucu CSP frame-ancestors 'self' üçüncü taraf gömmeyi tarayıcı
    düzeyinde yasaklar; frame-src 'self' (createApp.ts) yerinde kalır.
  · NOT: bu HTML başlık yorumunda `/*` benzeri diziler YAZILMAZ — üretim
    erişilebilirlik tarayıcısı HTML yorumunu tanımaz; `/*` gördüğünde blok
    yorum açar ve kapanış `*/`'e kadar script bloğundaki İMPORT'LARI dahil
    her şeyi yutar (activity-bridge.ts bir kez "ulaşılamaz" sanıldı).
-->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { BridgeRegistry } from './bridge-registry.js';
  import { createLogger } from './logger.js';
  import { createActivityBridge, type ActivityBridge, type ActivityId, type BoardList, type BoardVersions } from './activity-bridge.ts';
  import { apiFetch } from './api-fetch.ts';
  import { t } from './i18n/reactive.svelte.ts';

  const log = createLogger('ActivityHost');

  interface AppChannel { _id: string; name?: string; type?: string; [key: string]: unknown }
  interface SocketLike {
    id?: string;
    connected?: boolean;
    emit(event: string, payload?: unknown): void;
    on(event: string, handler: (...args: unknown[]) => void): void;
    off?(event: string, handler: (...args: unknown[]) => void): void;
  }
  interface RtcApi {
    isInVoice?(): boolean;
    currentChannelId?: string | null;
    /** The signaling socket that holds this client's `voice:<channel>` room — the
     *  dedicated SFU owner socket when the owner is another node, otherwise the app socket. */
    mediaSocket?: SocketLike | null;
  }

  type Phase = 'idle' | 'active';
  type Kind = 'none' | ActivityId;

  /** Sunucu allowlist'inde sayfası olan ve BU panelin mount ettiği kimlikler. */
  const MOUNTABLE: ReadonlySet<string> = new Set(['chess', 'draw-together']);
  /** Başlık (panel başlığı + iframe erişilebilirlik başlığı) — i18n. */
  function titleFor(id: ActivityId): string {
    return id === 'chess'
      ? t('activity_title_chess', '♟ Satranç')
      : t('activity_title_draw', '🎨 Birlikte Çiz');
  }

  // ── Durum ──────────────────────────────────────────────────────────────────
  let phase = $state<Phase>('idle');
  let kind = $state<Kind>('none');
  let sessionId = $state('');
  /** Aktif oturumun kanalı — yıkım karşılaştırması bunu kullanır (Round 8
   *  RED bulgusu: registry'deki GÜNCEL kanal okunursa kanal değişimi
   *  yıkımı asla tetiklemez, çünkü seçim olayı geldiğinde kayıt defteri
   *  zaten yeni kanalı gösterir). */
  let activeChannelId = $state('');
  let hostUserId = $state('');
  let participantIds = $state<string[]>([]);
  let lastError = $state('');
  let frameEl = $state<HTMLIFrameElement | null>(null);
  /** Bumped on a media-socket handover to force the iframe to remount and re-announce. */
  let frameGeneration = $state(0);
  /** Launcher görünür mü — ses kanalı + RTC bağlı; her tetikleyicide yeniden. */
  let launcherVisible = $state(false);

  let bridge: ActivityBridge | null = null;
  const voiceNames = new Map<string, string>();

  // ── Registry erişimleri ────────────────────────────────────────────────────
  /**
   * The socket the server authorises activity:* against. Activities are a
   * voice-room feature (`server/socket/handlers/activities.ts` checks
   * `voice:<channelId>`), and on a pinned SFU node the admitted voice socket is
   * the dedicated media socket, not the app socket. The app socket is in
   * `channel:<id>` only, so using it made the guest join fail with
   * `activity:error` and no snapshot (Azure pinned-node journey, Dec 5).
   * Outside a voice session `mediaSocket` is absent or the app socket itself.
   */
  function socket(): SocketLike | null {
    return activityMediaSocket() ?? BridgeRegistry.get('socket');
  }
  /** The dedicated SFU owner socket holding `voice:<channel>`, when one exists. */
  function activityMediaSocket(): SocketLike | null {
    const r = rtc();
    return r?.isInVoice?.() && r.mediaSocket ? r.mediaSocket : null;
  }
  function rtc(): RtcApi | null { return BridgeRegistry.get('rtc') as RtcApi | null; }
  function currentChannel(): AppChannel | null {
    return BridgeRegistry.get<() => AppChannel | null>('getCurrentChannel')?.() ?? null;
  }
  function currentServerId(): string | null {
    const server = BridgeRegistry.get<() => { _id?: string } | null>('getCurrentServer')?.();
    const viaChannel = currentChannel()?.serverId;
    return server?._id ?? (typeof viaChannel === 'string' ? viaChannel : null) ?? null;
  }
  function meId(): string | null {
    const me = BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe');
    return me?._id ?? me?.id ?? null;
  }

  function isVoiceChannel(channel: AppChannel | null): boolean {
    return String(channel?.type ?? '').toLowerCase() === 'voice';
  }

  /** Launcher görünürlüğü — ürün kuralı: activity bir ses odası özelliğidir. */
  function refreshLauncher(): void {
    const channel = currentChannel();
    launcherVisible = phase === 'idle'
      && kind === 'none'
      && isVoiceChannel(channel)
      && Boolean(rtc()?.isInVoice?.());
  }

  // ── Oturum yaşam döngüsü ────────────────────────────────────────────────────

  function activate(payload: {
    activityId: string; channelId: string; sessionId: string;
    hostUserId?: string; participants?: string[];
  }): void {
    if (!MOUNTABLE.has(payload.activityId)) {
      log.info(`Mount edilmeyen activity türü görüldü: ${payload.activityId}`);
      return;
    }
    const channel = currentChannel();
    if (!channel?._id || channel._id !== payload.channelId) return; // bizim kanalımız değil
    // AH-S16: the page must join again. With the same session id nothing else would rebuild the bridge.
    rebuildFrame();
    kind = payload.activityId as ActivityId;
    sessionId = payload.sessionId;
    activeChannelId = payload.channelId;
    hostUserId = typeof payload.hostUserId === 'string' ? payload.hostUserId : '';
    participantIds = Array.isArray(payload.participants)
      ? payload.participants.filter((p): p is string => typeof p === 'string')
      : [];
    phase = 'active';
    lastError = '';
    scheduledRequest = null; // a session in our channel consumes any scheduled start
    refreshLauncher();
    log.info(`Activity aktif: ${kind} (oturum ${sessionId.slice(0, 8)}…)`);
  }

  function deactivate(): void {
    disposeBridge();
    phase = 'idle';
    kind = 'none';
    sessionId = '';
    activeChannelId = '';
    hostUserId = '';
    participantIds = [];
    frameEl = null;   // {#if} bloğu iframe'i DOM'dan çıkarır
    refreshLauncher();
  }

  function disposeBridge(): void {
    bridge?.dispose();
    bridge = null;
  }

  /** {#key} remounts the iframe, so the page announces itself and joins on the current connection. */
  function rebuildFrame(): void {
    frameGeneration += 1;
    frameConnectionId = boundSocket?.id;
    disposeBridge();
  }

  // ── Kullanıcı eylemleri ─────────────────────────────────────────────────────

  function start(activityId: ActivityId): void {
    const channel = currentChannel();
    const serverId = currentServerId();
    if (!channel?._id || !serverId) return;
    emitRequest('activity:start', { activityId, channelId: channel._id, serverId });
  }

  // ── X-P10-C: scheduled activity start (server migration 105) ───────────────
  // The events panel opens an event's voice channel and hands over the activity the event was
  // scheduled for. It starts only in that channel, once connected to voice, after the server says
  // nothing runs there (activity:list_result null); a running session is joined by the existing
  // list path instead. Changing channel, any session appearing, or 60 s passing drops the request.
  const SCHEDULED_REQUEST_TTL_MS = 60_000;
  let scheduledRequest: { channelId: string; activityId: ActivityId; at: number } | null = null;
  /** AH-S10: the voice channel whose join the voice stage CONFIRMED (`bridge:voice-joined`, sent after joinVoice
   *  resolved). rtc.isInVoice() turns true when a join STARTS (webrtc-sfu sets currentChannelId before `sfu:join`), but the
   *  server authorizes `activity:start` only once this socket is in the `voice:<channelId>` room. A scheduled start sent
   *  in between is refused ("Bu kanala bağlanma izniniz yok."); browser run 20261203b-run1 showed exactly that. */
  let voiceConfirmedChannelId: string | null = null;
  /** Channel of a scheduled `activity:start` sent on the bound socket and not yet answered (started/error). */
  let scheduledStartInFlight: string | null = null;

  function requestScheduledActivity(channelId: unknown, activityId: unknown): boolean {
    if (typeof channelId !== 'string' || !channelId || typeof activityId !== 'string' || !MOUNTABLE.has(activityId)) return false;
    scheduledRequest = { channelId, activityId: activityId as ActivityId, at: Date.now() };
    if (phase === 'active') { scheduledRequest = null; return true; }
    refreshLauncher();
    // Not admitted to the voice room yet: the voice-joined confirmation asks the server instead.
    if (launcherVisible && currentChannel()?._id === channelId && voiceConfirmedChannelId === channelId) resyncList();
    return true;
  }

  /** Called with an `activity:list_result null` that answers our list request for `answeredChannelId`:
   *  start the pending activity if that answer is about its channel and the request still applies. */
  function startScheduledIfDue(answeredChannelId: string): void {
    const pending = scheduledRequest;
    if (!pending) return;
    if (Date.now() - pending.at > SCHEDULED_REQUEST_TTL_MS) { scheduledRequest = null; return; }
    // A null answer names no channel: one about another channel says nothing about this one.
    if (answeredChannelId !== pending.channelId) return;
    refreshLauncher();
    if (!launcherVisible || currentChannel()?._id !== pending.channelId) return;
    if (voiceConfirmedChannelId !== pending.channelId) return; // AH-S10: wait for the server's voice admission
    scheduledRequest = null; // at most once: consumed before the start leaves
    // AH-S9: a repeated request while our start is unanswered must not create a second session.
    if (scheduledStartInFlight === pending.channelId) return;
    start(pending.activityId);
    if (boundSocket && isReady(boundSocket)) scheduledStartInFlight = pending.channelId;
  }

  function leave(): void {
    const channel = currentChannel();
    if (!channel?._id) return;
    emitRequest('activity:leave', { channelId: channel._id });
    deactivate();
  }

  // ── Socket abonelikleri (+ yeniden bağlanma) ────────────────────────────────
  // Desen MessageLoader.svelte:326-348 ile aynı: canlı örnek değişirse
  // yalnız KENDİ dinleyicilerimiz çözülür ve yeni örneğe bağlanır.

  //
  // Socket lifecycle rules (requirement ids are used by client/tests/activity-host-socket-lifecycle.test.ts):
  //   AH-S1 listeners live only on the CURRENT registry socket; an obsolete one is detached.
  //   AH-S2 every request goes through emitRequest(), which binds the response handlers first.
  //   AH-S3 a handler that fires for an obsolete socket (one without off(), or mid-teardown) is ignored.
  //   AH-S4 binding the same socket twice is a no-op (ready + reconnected never duplicate listeners).
  //   AH-S5 reconnect (same socket) and replacement (auth transition, new socket) both resync.
  //   AH-S6 in-flight list requests are tied to the socket and connection they were sent on: replacement,
  //         disconnect and destroy cancel them, so a late or misattributed answer cannot start anything.
  //   AH-S7 requests wait for the socket's ready signal. Between `connect` and `userAuthenticated` the server
  //         has not registered its handlers and silently drops events; the ready signal resyncs instead.
  //   AH-S8 destroy releases every listener, request and registry entry.
  //   AH-S9 a scheduled activity is created at most once; a refused start (already running) joins via the list path.
  //   AH-S10 a scheduled start waits for the voice stage's confirmed join (see voiceConfirmedChannelId).
  //   AH-S11 activities are authorised by `voice:<channel>` membership, so traffic uses the admitted media socket
  //          (the dedicated SFU owner socket when the owner is another node), not the app socket.
  //   AH-S12 an SFU owner handover rebinds the listeners to the new media socket and rebuilds the frame so the
  //          page re-announces and rejoins (a stale frame would keep the old room membership and miss snapshots).
  //   AH-S13 leaving voice (hang-up/evict/media loss) closes the active activity and moves listeners back to the
  //          app socket; the released media socket no longer authorises activity:*.
  //   AH-S14 a voice recovery that kept the socket object but got a new connection id rebuilds the frame: the server
  //          dropped the old connection's activity and game membership.
  //   AH-S15 a lookup sent while a session was open is authoritative for it: none closes the panel, another replaces it.
  //   AH-S16 activity:started for a session that a lookup already opened rebuilds the frame (the server clears old
  //          game state between storing the session and this broadcast).
  //   AH-S17 the app socket's disconnect/reconnect does not touch requests on a live dedicated media socket.
  //   AH-S18 chess:state (rejoin, spectator) reaches the page as a board update.

  let boundSocket: SocketLike | null = null;
  const boundHandlers: Array<[string, (...args: unknown[]) => void]> = [];
  /** The socket the ready (or reconnected) signal last vouched for; null while (re)connecting. */
  let readySocket: SocketLike | null = null;
  /** Channels of `activity:list` requests sent on boundSocket and not yet answered, oldest first. Socket.IO
   *  delivers one socket's packets in order, and the server answers each list once: with `activity:list_result`, or
   *  with `error:ratelimit` / `error:message` naming the event when it refuses or fails it. */
  let pendingLists: Array<{ channelId: string; sessionId: string }> = [];
  /** Socket.IO connection id the current iframe joined on. */
  let frameConnectionId: string | undefined;
  let destroyed = false;

  function bindOne(sock: SocketLike, event: string, handler: (...args: unknown[]) => void): void {
    const guarded = (...args: unknown[]): void => {
      if (destroyed || sock !== boundSocket) return; // AH-S3
      handler(...args);
    };
    sock.on(event, guarded);
    boundHandlers.push([event, guarded]);
  }

  function unbindSocketEvents(): void {
    if (boundSocket) for (const [event, handler] of boundHandlers) boundSocket.off?.(event, handler);
    boundHandlers.length = 0;
    boundSocket = null;
    pendingLists = []; // AH-S6: answers on the obsolete socket no longer reach us
    scheduledStartInFlight = null;
  }

  /** The current registry socket with this panel's handlers on it, or null. */
  function boundCurrentSocket(): SocketLike | null {
    bindSocketEvents();
    return boundSocket;
  }

  function isReady(sock: SocketLike): boolean {
    return readySocket === sock && sock.connected !== false;
  }

  /** AH-S2/AH-S7: emit only on the current, ready socket, after its response handlers are bound. */
  function emitRequest(event: string, payload: unknown): boolean {
    if (destroyed) return false;
    const sock = boundCurrentSocket();
    if (!sock || !isReady(sock)) return false;
    sock.emit(event, payload);
    return true;
  }

  function bindSocketEvents(): void {
    if (destroyed) return;
    const sock = socket();
    if (!sock) { unbindSocketEvents(); return; }
    if (boundSocket === sock) return; // AH-S4
    unbindSocketEvents();             // AH-S1
    boundSocket = sock;

    // ── Activity yaşam döngüsü (kanal odasına yayın) ──────────────────────────
    bindOne(sock, 'activity:started', (...args: unknown[]) => {
      const p = args[0] as Parameters<typeof activate>[0] | undefined;
      if (!p || typeof p !== 'object') return;
      if (p.channelId === scheduledStartInFlight) scheduledStartInFlight = null;
      activate(p);
    });
    bindOne(sock, 'activity:participants_updated', (...args: unknown[]) => {
      const p = args[0] as { channelId?: string; participants?: string[] } | undefined;
      if (!p || typeof p !== 'object') return;
      const channel = currentChannel();
      if (!channel?._id || p.channelId !== channel._id) return;
      const me = meId();
      const wasParticipant = me !== null && participantIds.includes(me);
      participantIds = Array.isArray(p.participants)
        ? p.participants.filter((x): x is string => typeof x === 'string')
        : [];
      if (phase === 'active' && me && wasParticipant && !participantIds.includes(me)) {
        // İlk katılım onayı beklenirken oda listesi henüz bizi içermeyebilir.
        log.info('Aktivite katılımcı listesinden çıktık — konak kapatılıyor');
        deactivate();
      }
    });
    bindOne(sock, 'activity:ended', (...args: unknown[]) => {
      const p = args[0] as { channelId?: string; sessionId?: string } | undefined;
      const channel = currentChannel();
      // The end of the previous activity can arrive after the next one has started.
      if (p?.sessionId && sessionId && p.sessionId !== sessionId) return;
      if (p && typeof p === 'object' && p.channelId && p.channelId === channel?._id) {
        log.info('Activity sona erdi (host ayrıldı)');
        deactivate();
      }
    });
    bindOne(sock, 'activity:join_ok', (...args: unknown[]) => {
      const p = args[0] as { channelId?: string; participants?: string[] } | undefined;
      if (!p || typeof p !== 'object') return;
      const channel = currentChannel();
      if (p.channelId && p.channelId === channel?._id && Array.isArray(p.participants)) {
        participantIds = p.participants.filter((x): x is string => typeof x === 'string');
      }
    });
    bindOne(sock, 'activity:error', (...args: unknown[]) => {
      const p = args[0] as { message?: unknown } | undefined;
      lastError = typeof p?.message === 'string' ? p.message : t('activity_error', 'Aktivite hatası');
      scheduledStartInFlight = null; // refused (for example: already running) — the resync below joins instead
      // "Zaten aktif" gibi hatalar sonrası gerçek durumu öğren ve katıl.
      resyncList();
    });
    bindOne(sock, 'activity:list_result', (...args: unknown[]) => {
      const answered = pendingLists.shift(); // undefined: not an answer to a live request of ours
      const p = args[0] as Parameters<typeof activate>[0] | null | undefined;
      // AH-S15: the request was sent while this same session was open ('' when none was).
      const aboutOpenSession = phase === 'active' && answered?.sessionId === sessionId && answered.channelId === activeChannelId;
      if (p === null) {
        if (aboutOpenSession) deactivate();
        if (answered !== undefined) startScheduledIfDue(answered.channelId);
        return;
      }
      if (!p || typeof p !== 'object') return;
      // Any session in the requested channel (even one this host cannot mount) means: do not start another.
      if (scheduledRequest && p.channelId === scheduledRequest.channelId) scheduledRequest = null;
      if (p.channelId === scheduledStartInFlight) scheduledStartInFlight = null;
      if (phase !== 'idle' && !(aboutOpenSession && p.sessionId !== sessionId)) return;   // zaten aktif — çift mount yok
      activate(p);
    });

    // A list the server refused (rate limit) or failed gets no list_result: drop its entry so later answers stay matched.
    const onRefused = (...args: unknown[]): void => {
      const p = args[0] as { event?: unknown } | undefined;
      if (p && typeof p === 'object' && p.event === 'activity:list') pendingLists.shift();
    };
    bindOne(sock, 'error:ratelimit', onRefused);
    bindOne(sock, 'error:message', onRefused);

    // ── Oyun olayları → köprü (yalnız aktifken) ──────────────────────────────
    const forwardToBridge = (event: string) => (...args: unknown[]): void => {
      if (phase === 'active' && bridge) bridge.handleSocketEvent(event, args[0]);
    };
    bindOne(sock, 'chess:joined',      forwardToBridge('chess:joined'));
    // AH-S18: the bridge keeps chess:state for seat names only. After a rejoin the page also needs the position,
    // and a board update without a move carries exactly that.
    bindOne(sock, 'chess:state',       forwardToBridge('chess:move_applied'));
    bindOne(sock, 'chess:started',     forwardToBridge('chess:started'));
    bindOne(sock, 'chess:move_applied', forwardToBridge('chess:move_applied'));
    bindOne(sock, 'chess:invalid',     forwardToBridge('chess:invalid'));
    bindOne(sock, 'draw:state',        forwardToBridge('draw:state'));
    bindOne(sock, 'draw:stroke',       forwardToBridge('draw:stroke'));
    bindOne(sock, 'draw:stroke-end',   forwardToBridge('draw:stroke-end'));
    bindOne(sock, 'draw:undo',         forwardToBridge('draw:undo'));
    bindOne(sock, 'draw:clear',        forwardToBridge('draw:clear'));
    bindOne(sock, 'draw:cursor',       forwardToBridge('draw:cursor'));
    bindOne(sock, 'draw:participant-joined',  forwardToBridge('draw:participant-joined'));
    bindOne(sock, 'draw:participant-left',    forwardToBridge('draw:participant-left'));
    bindOne(sock, 'draw:error',        forwardToBridge('draw:error'));
    bindOne(sock, 'draw:board-saved',  forwardToBridge('draw:board-saved'));
    bindOne(sock, 'draw:board-opened', forwardToBridge('draw:board-opened'));
    bindOne(sock, 'draw:board-error',  forwardToBridge('draw:board-error'));

    // ── Chess katılımcı adları: ses odası peer listesi ────────────────────────
    bindOne(sock, 'voice:room-update', (...args: unknown[]) => {
      const p = args[0] as { channelId?: string; peers?: Array<{ userId?: string; displayName?: string }> } | undefined;
      if (!p || typeof p !== 'object' || !Array.isArray(p.peers)) return;
      const channel = currentChannel();
      if (p.channelId && channel?._id && p.channelId !== channel._id) return;
      for (const peer of p.peers) {
        if (peer && typeof peer === 'object'
          && typeof peer.userId === 'string' && typeof peer.displayName === 'string') {
          voiceNames.set(peer.userId, peer.displayName);
        }
      }
    });
  }

  /** AH-S5: the registry socket is (again) authenticated and its server handlers are registered. */
  function onSocketReconnected(): void {
    if (destroyed) return;
    bindSocketEvents();
    readySocket = boundSocket;
    // AH-S6: requests of the previous connection were dropped or answered already
    if (!onLiveDedicatedSocket()) pendingLists = [];
    // Yeni bağlantı kanal odasına yeniden katılır (MessageLoader channel:join);
    // activity durumunu sunucudan yeniden öğren.
    resyncList();
  }

  function onSocketReady(): void {
    // An auth transition creates a new socket and emits ready without reconnected. A ready for the socket
    // we already treat as ready (it follows reconnected on the same socket) needs no second resync.
    const sock = socket();
    if (sock && sock === boundSocket && isReady(sock)) return;
    onSocketReconnected();
  }

  /** AH-S17: activity traffic runs on a connected SFU owner socket that is not the app socket. */
  function onLiveDedicatedSocket(): boolean {
    const appSocket: SocketLike | null = BridgeRegistry.get('socket');
    return boundSocket !== null && boundSocket === activityMediaSocket()
      && boundSocket !== appSocket && boundSocket.connected !== false;
  }

  function onSocketDisconnected(): void {
    if (onLiveDedicatedSocket()) return;
    // AH-S6/AH-S7: Socket.IO buffers emits while disconnected and flushes them on `connect`, before the server is
    // ready for them. Nothing is sent until the next ready signal, and the requests in flight are abandoned.
    readySocket = null;
    pendingLists = [];
    scheduledStartInFlight = null;
    // Voice membership is RTC's state: it dispatches bridge:voice-left when the media session is really lost.
  }

  function resyncList(): void {
    const channel = currentChannel();
    if (!channel?._id) return;
    if (emitRequest('activity:list', { channelId: channel._id })) pendingLists.push({ channelId: channel._id, sessionId });
  }

  // ── Sayfa mesajı → köprü ────────────────────────────────────────────────────

  function onWindowMessage(event: MessageEvent): void {
    if (phase === 'active' && bridge) bridge.handlePageMessage(event);
  }

  // ── Kanal/ses geçişleri ─────────────────────────────────────────────────────

  function onChannelSelected(event: Event): void {
    const detail = (event as CustomEvent<{ channelId?: string | null }>).detail;
    if (scheduledRequest && detail?.channelId !== scheduledRequest.channelId) scheduledRequest = null;
    if (scheduledStartInFlight && detail?.channelId !== scheduledStartInFlight) scheduledStartInFlight = null;
    // Yıkım karşılaştırması OTURUMUN kanalıyla yapılır — kayıt defterindeki
    // güncel kanalla değil (seçim olayı geldiğinde o zaten değişmiştir).
    if (phase === 'active' && detail?.channelId !== activeChannelId) {
      // Farklı kanala geçildi; activity başka kullanıcılar için sürer.
      deactivate();
    }
    const channel = currentChannel();
    refreshLauncher();
    if (channel?._id && phase === 'idle') resyncList();
  }

  function onVoiceJoined(event: Event): void {
    const detail = (event as CustomEvent<{ channelId?: string }>).detail;
    voiceConfirmedChannelId = typeof detail?.channelId === 'string' && detail.channelId ? detail.channelId : null;
    refreshLauncher();
    // The join completes the SFU owner handover, so the activity socket may have changed.
    switchActivityMediaSocket();
    // Selection can request an activity before the server has joined this socket to voice.
    if (launcherVisible && detail?.channelId === currentChannel()?._id) resyncList();
  }

  /**
   * Move the activity listeners to the dedicated media socket when the SFU owner
   * handover (initial redirect or recovery) replaced it. Returns true on a switch.
   * Only a genuine media-socket change is authenticated by the voice join; a plain
   * app-socket replacement still waits for `bridge:socket-ready` (AH-S7).
   */
  function switchActivityMediaSocket(): boolean {
    const media = activityMediaSocket();
    if (!media || media === boundSocket) return false;
    bindSocketEvents();
    readySocket = boundSocket;
    pendingLists = []; // answers belong to the connection that is gone
    if (phase === 'active') rebuildFrame();
    return true;
  }

  /** `bridge:voice-reconnected`: the media session (and possibly its owner socket) is back. */
  function onActivitySocketChanged(): void {
    if (destroyed) return;
    if (!switchActivityMediaSocket() && phase === 'active' && boundSocket?.id !== frameConnectionId) rebuildFrame(); // AH-S14
    resyncList();
  }

  function onVoiceLeft(): void {
    voiceConfirmedChannelId = null;
    // AH-S13: leaving voice ends this client's activity session. The server authorises
    // activity:* by `voice:<channel>` membership, so once we leave that room the open
    // panel can no longer be driven and would keep a dead iframe on screen (Azure guest
    // journey, Dec 6). Drop the active session and return the listeners to the app socket
    // because the dedicated media socket is released on leave.
    if (phase === 'active') deactivate();
    const app = BridgeRegistry.get<SocketLike>('socket');
    if (app && app !== boundSocket) {
      bindSocketEvents();
      readySocket = app;
      pendingLists = [];
    }
    refreshLauncher();
    resyncList();
  }

  // ── Yaşam döngüsü ───────────────────────────────────────────────────────────

  // The shim mounts this panel from inside the socket-ready dispatch (activity-host-svelte.ts), so a connected
  // registry socket at mount time is the one that signal vouched for.
  const mountSocket = boundCurrentSocket();
  if (mountSocket && mountSocket.connected !== false) readySocket = mountSocket;
  // Mounted while already in voice (the shim normally mounts before any join): that join has completed.
  if (rtc()?.isInVoice?.()) voiceConfirmedChannelId = rtc()?.currentChannelId ?? currentChannel()?._id ?? null;
  refreshLauncher();
  resyncList();
  BridgeRegistry.register('requestScheduledActivity', requestScheduledActivity);
  // D10-17-06: which game runs here, so that it can be carried to another device (the call is joined there anew).
  BridgeRegistry.register('getActivityState', () => (phase === 'active' && kind !== 'none' ? { activity: kind, channelId: activeChannelId } : null));

  window.addEventListener('message', onWindowMessage);
  document.addEventListener('bridge:channel-selected', onChannelSelected);
  document.addEventListener('bridge:voice-joined', onVoiceJoined);
  document.addEventListener('bridge:voice-reconnected', onActivitySocketChanged);
  document.addEventListener('bridge:voice-left', onVoiceLeft);
  document.addEventListener('bridge:socket-ready', onSocketReady);
  document.addEventListener('bridge:socket-reconnected', onSocketReconnected);
  document.addEventListener('bridge:socket-disconnected', onSocketDisconnected);

  onDestroy(() => { // AH-S8
    BridgeRegistry.unregister('requestScheduledActivity');
    BridgeRegistry.unregister('getActivityState');
    disposeBridge();
    unbindSocketEvents();
    destroyed = true;
    readySocket = null;
    scheduledRequest = null;
    window.removeEventListener('message', onWindowMessage);
    document.removeEventListener('bridge:channel-selected', onChannelSelected);
    document.removeEventListener('bridge:voice-joined', onVoiceJoined);
    document.removeEventListener('bridge:voice-reconnected', onActivitySocketChanged);
    document.removeEventListener('bridge:voice-left', onVoiceLeft);
    document.removeEventListener('bridge:socket-ready', onSocketReady);
    document.removeEventListener('bridge:socket-reconnected', onSocketReconnected);
    document.removeEventListener('bridge:socket-disconnected', onSocketDisconnected);
  });

  /** D10-11-07: the channel's saved whiteboards, read with the user's own session (the page cannot). */
  async function listBoards(channelId: string): Promise<BoardList> {
    const res = await apiFetch<BoardList>(`/api/channels/${encodeURIComponent(channelId)}/whiteboards`);
    if (!res.ok) throw new Error(`whiteboards ${res.status}`);
    return res.typed();
  }

  /** D10-20-10: what a saved board was before each change, read with the user's own session. */
  async function listBoardVersions(channelId: string, boardId: string): Promise<BoardVersions> {
    const res = await apiFetch<BoardVersions>(`/api/channels/${encodeURIComponent(channelId)}/whiteboards/${encodeURIComponent(boardId)}/versions`);
    if (!res.ok) throw new Error(`whiteboard versions ${res.status}`);
    return res.typed();
  }

  /** D10-11-07: a board as an SVG file, fetched with the user's session and saved through a link of this page. */
  async function downloadBoard(channelId: string, boardId: string): Promise<void> {
    const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/whiteboards/${encodeURIComponent(boardId)}/svg`);
    if (!res.ok) { lastError = t('draw_board_download_failed', 'Tahta indirilemedi.'); return; }
    lastError = '';
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `whiteboard-${boardId}.svg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  /** The drawing page's words in the user's language; the page keeps its Turkish words for any left out. */
  function drawLabels(): Record<string, string> {
    return {
      title: t('draw_title', '🎨 Birlikte Çiz'),
      connecting: t('draw_connecting', 'Bağlanıyor…'),
      participants: t('draw_participants', 'Katılımcılar'),
      count: t('draw_count', '{count} kişi'),
      pen: t('draw_tool_pen', '✏️ Kalem'),
      line: t('draw_tool_line', '📏 Çizgi'),
      rect: t('draw_tool_rect', '⬜ Dikdörtgen'),
      circle: t('draw_tool_circle', '⭕ Daire'),
      eraser: t('draw_tool_eraser', '🧹 Sil'),
      color: t('draw_color', 'Renk'),
      size: t('draw_size', 'Boyut'),
      undo: t('draw_undo', '↩️ Geri'),
      undoHint: t('draw_undo_hint', 'Geri al (Ctrl+Z)'),
      clear: t('draw_clear', '🗑️ Temizle'),
      boards: t('draw_boards', 'Kayıtlı tahtalar'),
      boardTitle: t('draw_board_title', 'Tahta adı'),
      save: t('draw_board_save', '💾 Kaydet'),
      saveNew: t('draw_board_save_new', 'Yeni tahta olarak kaydet'),
      open: t('draw_board_open', 'Aç'),
      download: t('draw_board_download', 'SVG indir'),
      none: t('draw_boards_none', 'Henüz kayıtlı tahta yok.'),
      listFailed: t('draw_boards_failed', 'Tahtalar yüklenemedi.'),
      saved: t('draw_board_saved', '{name}, “{title}” tahtasını kaydetti.'),
      opened: t('draw_board_opened', '“{title}” açıldı.'),
      strokes: t('draw_board_strokes', '{count} çizgi'),
      versions: t('draw_board_versions', 'Sürümler'),
      versionsNone: t('draw_board_versions_none', 'Henüz önceki sürüm yok.'),
      versionsFailed: t('draw_board_versions_failed', 'Sürümler yüklenemedi.'),
      versionRow: t('draw_board_version_row', 'Sürüm {version} · {count} çizgi'),
      openedEarlier: t('draw_board_opened_earlier', '“{title}”, {version}. sürümüyle açıldı; saklamak için kaydet.'),
      openHostOnly: t('draw_board_host_only', 'Bir tahtayı yalnız oturumu başlatan açabilir.'),
      errTITLE: t('draw_board_err_title', 'Tahtaya 1–80 karakterlik bir ad ver.'),
      errFORBIDDEN: t('draw_board_err_forbidden', 'Bu tahtayı değiştirme iznin yok; yeni tahta olarak kaydedebilirsin.'),
      errINVALID: t('draw_board_err_invalid', 'Tahta kaydedilemedi.'),
      errNOT_FOUND: t('draw_board_err_not_found', 'Bu tahta artık yok.'),
      errCHANGED: t('draw_board_err_changed', 'Tahta bu arada değişti; listeyi yenileyip tekrar dene.'),
      errFULL: t('draw_board_err_full', 'Bu kanal en fazla 50 tahta tutar; önce birini sil.'),
      errHOST_ONLY: t('draw_board_host_only', 'Bir tahtayı yalnız oturumu başlatan açabilir.'),
    };
  }

  // Köprüyü iframe render olduğunda kur; kapatırken çöz.
  $effect(() => {
    if (phase === 'active' && frameEl && kind !== 'none' && sessionId && !bridge) {
      const identityUser = meId() ?? '';
      const me = BridgeRegistry.call<{ displayName?: string; avatarColor?: string } | null>('getMe');
      bridge = createActivityBridge({
        activityId: kind,
        channelId: activeChannelId,
        sessionId,
        isHost: hostUserId !== '' && hostUserId === identityUser,
        identity: {
          userId: identityUser,
          displayName: me?.displayName ?? t('activity_anonymous', 'Anonim'),
          avatarColor: me?.avatarColor ?? '#2d9cdb',
        },
        socket: {
          // AH-S2: game requests also leave only after the forwarding handlers are on the same socket.
          emit: (event: string, payload?: unknown) => { emitRequest(event, payload); },
        },
        getFrameWindow: () => frameEl?.contentWindow ?? null,
        resolveUserName: (uid: string) => voiceNames.get(uid) ?? null,
        ...(kind === 'draw-together' ? {
          listBoards: () => listBoards(activeChannelId),
          listBoardVersions: (boardId: string) => listBoardVersions(activeChannelId, boardId),
          downloadBoard: (boardId: string) => { void downloadBoard(activeChannelId, boardId); },
          labels: drawLabels(),
        } : {}),
      });
      log.info('Activity köprüsü kuruldu');
    }
  });

  // ── Türetilmiş ──────────────────────────────────────────────────────────────

  const frameSrc = $derived(
    phase === 'active' && kind !== 'none' && sessionId
      ? `/activities/${kind}/index.html?channel=${encodeURIComponent(activeChannelId)}&session=${encodeURIComponent(sessionId)}`
      : ''
  );
  const isHostView = $derived(hostUserId !== '' && hostUserId === (meId() ?? ''));
</script>

{#if phase === 'active' && kind !== 'none'}
  {#key frameGeneration}
  <section class="activity-host" data-activity-host={kind}>
    <header class="activity-host-bar">
      <strong>{titleFor(kind)}</strong>
      <span class="activity-host-meta">
        {t('activity_participants', '{count} katılımcı', { count: participantIds.length })}{isHostView ? ` · ${t('activity_host_badge', 'hostsun')}` : ''}
      </span>
      <button type="button" class="activity-host-leave" onclick={leave}>{t('activity_leave', 'Ayrıl')}</button>
    </header>
    {#if lastError}<p class="activity-host-error" role="alert">{lastError}</p>{/if}
    <iframe
      bind:this={frameEl}
      title={titleFor(kind)}
      src={frameSrc}
      sandbox="allow-scripts"
    ></iframe>
  </section>
  {/key}
{:else if launcherVisible}
  <section class="activity-host activity-host--launcher" data-activity-host="launcher">
    <header class="activity-host-bar"><strong>{t('activity_launcher_title', 'Aktiviteler')}</strong></header>
    <div class="activity-host-actions">
      <button type="button" class="activity-host-start" onclick={() => start('chess')}>
        {t('activity_start_chess', '♟ Satranç Başlat')}
      </button>
      <button type="button" class="activity-host-start" onclick={() => start('draw-together')}>
        {t('activity_start_draw', '🎨 Birlikte Çiz')}
      </button>
    </div>
    {#if lastError}<p class="activity-host-error" role="alert">{lastError}</p>{/if}
  </section>
{/if}

<style>
  /* Not: üretim derlemesinde bileşen CSS'i `css: 'external'` ile 'self'
     kaynaklı harici dosyaya çıkar (scripts/build.js) — CSP nonce gerektirmez.
     Renkler YALNIZ tasarım token'ıdır (design-system-tokens sözleşmesi);
     var() fallback'i bilinçli olarak YOK — fallback yazmak tema körü olur. */
  .activity-host {
    display: flex;
    flex-direction: column;
    /* As much room as an activity wants, but the people and the controls of the call keep theirs. */
    flex: 0 1 460px;
    width: 100%;
    min-height: min(240px, 45vh);
    border: 1px solid var(--border);
    border-radius: var(--radius-surface);
    overflow: hidden;
    background: var(--surface-overlay);
    margin-top: var(--space-2);
  }
  /* Two buttons need the room of two buttons: this used to take a third of the window from the call. */
  .activity-host--launcher { flex: none; min-height: 0; }
  @media (max-height: 480px) {
    .activity-host--launcher .activity-host-bar { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); }
    .activity-host--launcher .activity-host-actions { padding: 4px 8px; }
  }
  .activity-host-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 10px;
    background: var(--bg-1);
    font-size: var(--text-sm-p);
  }
  .activity-host-meta { color: var(--text-muted); flex: 1; }
  .activity-host-leave, .activity-host-start {
    border: 1px solid var(--border);
    background: var(--surface-raised);
    color: var(--text-primary);
    border-radius: var(--radius-control);
    padding: 4px 10px;
    cursor: pointer;
    font-size: var(--text-sm-p);
  }
  .activity-host-actions {
    display: flex;
    gap: var(--space-2);
    padding: 10px;
  }
  .activity-host-error {
    color: var(--danger);
    font-size: var(--text-sm);
    margin: 0 10px 10px;
  }
  iframe {
    flex: 1;
    width: 100%;
    min-height: 0;
    border: 0;
    /* Gömülü sayfa kendi zeminini boyar; konak burada renk varsayımı yapmaz. */
    background: transparent;
  }
</style>
