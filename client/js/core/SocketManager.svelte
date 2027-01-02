<!-- client/js/core/SocketManager.svelte -->
<!-- Sprint 116 — socket.ts → Svelte 5 Runes (ADR-0008 Faz 3) -->
<!-- WebSocket bağlantı yöneticisi -->
<!--
  Faz 1 (toparlama): Uygulamadaki TEK Socket.IO bağlantısının sahibi burasıdır.

  Sözleşme (server/socket/index.ts:130 — verifyToken(socket.handshake.auth.token)):
    io(API, { auth: { token }, transports: ['websocket', 'polling'] })
  Legacy servers.ts:63-66 ile aynı seçenekler; backend sözleşmesi değişmedi.

  Paylaşım yalnızca BridgeRegistry üzerinden yapılır (window.socket YOK).
  socket-svelte.ts:36-45 proxy'si 'socket' kaydını okuyarak çalışmaya devam eder.
-->
<script module lang="ts">
  // Modül kapsamı = uygulama ömrü boyunca tek örnek.
  // Bileşen iki kez mount edilse bile ikinci bir bağlantı açılmaz.
  interface SocketLike {
    connected: boolean;
    id?: string;
    on(event: string, handler: (...args: unknown[]) => void): void;
    /** Tek seferlik dinleyici — `userAuthenticated` hazır sinyali için. */
    once(event: string, handler: (...args: unknown[]) => void): void;
    off(event: string, handler: (...args: unknown[]) => void): void;
    removeAllListeners(): void;
    emit(event: string, ...args: unknown[]): void;
    connect(): void;
    disconnect(): void;
    /** Engine.IO's connection, to read which transport carries it. */
    io?: { engine?: { transport?: { name?: string } } };
  }
  type IoFactory = (url: string, opts: Record<string, unknown>) => SocketLike;

  let _socket: SocketLike | null = null;
  /** D10-05-02: the transports the open connection was asked to try, and whether the door was probed on this page. */
  let _transportsTried: SocketTransportOptions = { transports: ['websocket', 'polling'] };
  let _webTransportProbed = false;
  let _socketToken: string | null = null;
  /** Açık bağlantının jetonunu süresi dolmadan yenileyen döngüyü bitirir. */
  let _stopRenewal: (() => void) | null = null;
  let _readyDispatched = false;
  let _cancelSocketReady: (() => void) | null = null;
  let _authorityReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let _authorityReconnectAttempts = 0;

  // ── Auth kurtarma durumu (Faz 7) ───────────────────────────────────────────
  /** Aynı anda yalnızca tek yenileme+yeniden bağlanma denemesi. */
  let _reauthInFlight = false;
  /** Art arda başarısız auth denemesi — backoff ve döngü koruması için. */
  let _reauthAttempts = 0;
  let _reauthTimer: ReturnType<typeof setTimeout> | null = null;
  // A refresh response can arrive after logout, replacement, or destruction.
  let _reauthGeneration = 0;
  /** İlk bağlantıdan sonraki her başarılı bağlantı bir "reconnect"tir. */
  let _hasConnectedOnce = false;

  /** `userAuthenticated` beklerken üst sınır — sinyal kaybolursa ürün kilitlenmesin. */
  const READY_SIGNAL_FALLBACK_MS = 3000;

  const MAX_REAUTH_ATTEMPTS = 5;
  const REPLACEMENT_WAIT_MS = 15_000;
  const REPLACEMENT_POLL_MS = 100;
  const MAX_AUTHORITY_RECONNECT_ATTEMPTS = 5;
  const BASE_BACKOFF_MS     = 1000;
  const MAX_BACKOFF_MS      = 30_000;
</script>

<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte';
  import { applyOwnChange } from './own-changes.ts';
  import { BridgeRegistry, type AnyFn } from './bridge-registry.js';
  import { createLogger } from './logger.js';
  import { getAPI } from './globals.js';
  import { readToken, logout } from './auth-compat.js';
  import { t } from './i18n/index.js';
  // Faz 7: token yenileme REST katmanıyla ORTAK (tek uçuşlu paylaşılan promise).
  import { refreshAccessToken, wasLastRefreshFailureTransient } from './api-fetch.js';
  import { keepSignedIn } from './socket-token-renewal.ts';
  import {
    doorUrl,
    learnWebTransport,
    noteConnectedTransport,
    socketTransports,
    type KeyValue,
    type SocketTransportOptions,
  } from './webtransport-choice.ts';
  import { CONNECTION_LIMIT_UNAVAILABLE, isConnectionAuthorityError } from './socket-authority.ts';
  const log = createLogger('SocketManager');

  let { children }: { children?: Snippet } = $props();

  // User-visible copy must never echo transport/auth middleware internals.
  // Detailed reasons stay in the structured logger below.
  let lastError = $state('');

  function connectionProblemMessage(): string {
    return t('socket_connection_problem', 'Gerçek zamanlı bağlantı kurulamadı. Yeniden bağlanılıyor…');
  }

  function socketClientUnavailableMessage(): string {
    return t('socket_client_unavailable', 'Gerçek zamanlı özellikler yüklenemedi. Sayfayı yenileyin.');
  }

  function setConnectedState(value: boolean): void {
    // Bağlantı durumunun kanonik sahibi AppState'tir (tek state kaynağı kuralı).
    BridgeRegistry.call('setSocketConnected', value);
  }

  /** Socket hazır sinyali. Mevcut dinleyicilerin tamamı `document` üzerinde
   *  (app.ts:54 ve ~100 adet *-svelte.ts shim'i), bu nedenle her iki hedefe de
   *  yayılır; window'a dispatch edilen olay document dinleyicilerine ulaşmaz. */
  function dispatchSocketReady(): void {
    if (_readyDispatched) return;
    _readyDispatched = true;
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    window.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    log.info('bridge:socket-ready yayıldı');
  }

  /** Jeton açık bağlantı üzerinde değişir: sesli görüşme 15 dakikada bir kesilmez. */
  function startRenewal(socket: SocketLike, auth: { token: string }): void {
    _stopRenewal?.();
    _stopRenewal = keepSignedIn(
      socket,
      auth.token,
      { read: readToken, refresh: refreshAccessToken },
      (token) => {
        if (_socket !== socket) return;
        _socketToken = token;
        // Socket.IO'nun kendi yeniden bağlanması da bu jetonla kimlik doğrular.
        auth.token = token;
      },
    );
  }

  function memory(): KeyValue | null {
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  }

  function apiOrigin(): string {
    try {
      return new URL(getAPI()).origin;
    } catch {
      return location.origin;
    }
  }

  /**
   * D10-05-02: remembers whether WebTransport carried the connection and, when it did not, asks once per page whether
   * the server offers it and this browser reaches its door, for the next connection. Never holds this one up.
   */
  function noteTransport(socket: SocketLike): void {
    const used = socket.io?.engine?.transport?.name;
    noteConnectedTransport(apiOrigin(), memory(), _transportsTried, used);
    if (used === 'webtransport' || _webTransportProbed) return;
    _webTransportProbed = true;
    const Transport = (globalThis as { WebTransport?: new (url: string) => { ready: Promise<unknown>; close: () => void } }).WebTransport;
    void learnWebTransport(apiOrigin(), doorUrl(getAPI(), location.href), {
      fetchOffer: async () => {
        const res = await fetch(`${getAPI()}/api/transport`, { headers: { Accept: 'application/json' }, credentials: 'omit' });
        if (!res.ok) throw new Error(`transport offer ${res.status}`);
        return res.json();
      },
      openTransport: typeof Transport === 'function' ? (url) => new Transport(url) : null,
      store: memory(),
    });
  }

  function bindLifecycle(socket: SocketLike, auth: { token: string }, userId: string | undefined): void {
    let authorityUnavailable = false;
    socket.on('connect', () => {
      if (_socket !== socket) return;
      noteTransport(socket);
      authorityUnavailable = false;
      cancelAuthorityReconnect();
      cancelSocketReady();
      cancelReauth();
      setConnectedState(true);
      lastError = '';
      _reauthAttempts = 0;   // sağlıklı bağlantı → backoff sıfırlanır
      startRenewal(socket, auth);
      // Kişisel oda: DM/bildirim yönlendirmesi için (server/socket/index.ts:183)
      if (userId) socket.emit('user:join-room', userId);
      // Registry kaydı: bağlantı gerçekten kurulduktan sonra.
      // register() imzası fonksiyon bekliyor (bridge-registry.ts:42), proxy ise
      // 'socket' altında OBJE okuyor (socket-svelte.ts:38) — API'yi değiştirmemek
      // için tek noktada cast ediliyor.
      BridgeRegistry.register('socket', socket as unknown as AnyFn);
      log.info(`Socket bağlandı (id: ${socket.id ?? '?'})`);

      // ══════════════════════════════════════════════════════════════════════
      // HAZIR SİNYALLERİ `connect` DEĞİL, `userAuthenticated` İLE TETİKLENİR
      // ══════════════════════════════════════════════════════════════════════
      // KAPATILAN GERÇEK KUSUR: `bridge:socket-ready` ve
      // `bridge:socket-reconnected` doğrudan `connect` içinde yayılıyordu.
      // Dinleyiciler (özellikle MessageLoader) bu sinyalde HEMEN
      // `channel:join` yayar.
      //
      // Sunucu ise özellik dinleyicilerini (`channel:join`, `message:*`,
      // `voice:*` …) DÖRT ardışık `await` SONRASINDA kaydeder
      // (server/socket/index.ts: findById → trackSocket → Users.update →
      // setupMemberships). Socket.IO, dinleyicisi olmayan olayı SESSİZCE
      // ATAR — hata yok, log yok, ack yok (`channel:join` zaten ack'sizdir).
      //
      // DOĞRUDAN ÖLÇÜLDÜ (iki gerçek sunucu, deterministik):
      //     connect → join gecikmesi = 0 ms    → teslim 0/1  (6 denemede)
      //     connect → join gecikmesi ≥ 500 ms  → teslim 1/1
      //
      // GERÇEK ETKİ yeniden bağlanmada ağırdır: kopukken sunucudaki oda
      // üyeliği düşer (aşağıdaki `disconnect` ve MessageLoader notları).
      // Yeniden bağlanınca gönderilen `channel:join` düşerse kullanıcı
      // BAĞLI görünür ama CANLI MESAJ ALMAZ — kanal değiştirene veya sayfayı
      // yenileyene kadar. Wi-Fi kesintisi, uyku/uyanma ve sunucu yeniden
      // başlatması bu yolu her gün tetikler.
      //
      // Sunucu `userAuthenticated`ı TÜM dinleyiciler kaydedildikten SONRA
      // yayar (server/socket/index.ts — "HAZIR SİNYALİ" notu). Doğru sözleşme
      // budur; istemci de artık onu bekler.
      //
      // YEDEK SÜRE: sinyal beklenmedik biçimde gelmezse (eski sunucu, ağ
      // kaybı) sinyaller yine de yayılır — özellik kaybı yerine kısa bir
      // yarış riski tercih edilir. Bu, E2E `openSocket` yardımcısındaki
      // kalıbın aynısıdır (e2e/helpers/socket.ts).
      const wasReconnect = _hasConnectedOnce;
      _hasConnectedOnce = true;

      let signalled = false;
      let cancelled = false;
      const emitReadySignals = (authoritative = false): void => {
        if (cancelled || _socket !== socket || !socket.connected) return;
        const needsReconciliation = signalled;
        if (signalled && !authoritative) return;
        signalled = true;
        // The fallback keeps legacy servers usable, but cannot prove that room
        // admission/handlers finished. Keep listening for the real signal and
        // reconcile once if it arrives later. Teardown still cancels both paths.
        if (authoritative) cancelSocketReady();
        if (wasReconnect || needsReconciliation) {
          // Yeniden bağlanma: oda üyelikleri kaybolmuştur ve kopukken gelen
          // mesajlar kaçmıştır. Dinleyen katmanlar (MessageLoader) kanala
          // yeniden katılıp eksik mesajları çeker.
          log.info('Socket yeniden bağlandı — senkronizasyon sinyali yayılıyor');
          document.dispatchEvent(new CustomEvent('bridge:socket-reconnected'));
        }
        if (_socket === socket && socket.connected) dispatchSocketReady();
      };

      const fallback = setTimeout(() => {
        if (cancelled || signalled || _socket !== socket || !socket.connected) return;
        log.warn('userAuthenticated gelmedi — hazır sinyali yedek süreyle yayılıyor');
        emitReadySignals();
      }, READY_SIGNAL_FALLBACK_MS);

      const onAuthenticated = (): void => {
        clearTimeout(fallback);
        emitReadySignals(true);
      };
      _cancelSocketReady = () => {
        cancelled = true;
        clearTimeout(fallback);
        socket.off('userAuthenticated', onAuthenticated);
      };
      socket.once('userAuthenticated', onAuthenticated);
    });

    socket.on('error', (...args: unknown[]) => {
      if (_socket !== socket) return;
      if (isConnectionAuthorityError(args[0])) authorityUnavailable = true;
    });

    socket.on('disconnect', (...args: unknown[]) => {
      if (_socket !== socket) return;
      const recoverAuthority = authorityUnavailable && args[0] === 'io server disconnect';
      authorityUnavailable = false;
      cancelSocketReady();
      setConnectedState(false);
      document.dispatchEvent(new CustomEvent('bridge:socket-disconnected'));
      log.warn('Socket bağlantısı koptu:', args[0] ?? '');
      if (recoverAuthority) {
        lastError = connectionProblemMessage();
        scheduleAuthorityReconnect(socket);
      }
    });

    socket.on('connect_error', (...args: unknown[]) => {
      if (_socket !== socket) return;
      cancelSocketReady();
      setConnectedState(false);
      const err = args[0] as { message?: string } | undefined;
      const technicalMessage = err?.message ?? 'bilinmeyen bağlantı hatası';
      lastError = connectionProblemMessage();
      if (technicalMessage === CONNECTION_LIMIT_UNAVAILABLE) {
        scheduleAuthorityReconnect(socket);
        return;
      }

      // Auth hatasında Socket.IO'nun kendi döngüsü AYNI bayat token'la tekrar
      // dener ve asla toparlanmaz. Token'ı yenileyip yeni bağlantı kuruyoruz.
      if (isAuthError(technicalMessage)) {
        log.warn('Socket auth hatası:', technicalMessage);
        cancelAuthorityReconnect();
        scheduleReauth();
        return;
      }
      log.error('Socket bağlantı hatası:', technicalMessage);
    });

    // Sunucu tarafı uzun ömürlü bağlantıyı fail-closed kapatabilir. Sebep
    // önemlidir: token süresinin dolması / auth-store geçici arızası YENİDEN
    // KİMLİK DOĞRULAMA gerektirir; parola değişimi / logout-all / token-version
    // iptali ise gerçekten oturumu bitirir. Eski kod her sebepte yalnız
    // `teardown()` yapıyordu: access token süresi dolunca UI giriş yapmış
    // görünmeye devam ediyor ama realtime kalıcı olarak ölüyordu.
    socket.on('account:notice', (...args: unknown[]) => {
      if (_socket === socket) document.dispatchEvent(new CustomEvent('bridge:account-notice', { detail: args[0] }));
    });

    socket.on('me:changed', (...args: unknown[]) => { if (_socket === socket) applyOwnChange(args[0]); });

    socket.on('auth:revoked', (...args: unknown[]) => {
      if (_socket !== socket) return;
      const payload = args[0] as { reason?: unknown } | undefined;
      const reason = typeof payload?.reason === 'string' ? payload.reason : 'unknown';

      // The password or the second step was changed in this very session: it goes on with the token
      // in the answer to that request, which may arrive a moment after this.
      if (reason === 'session_replaced') {
        log.info('Oturum yenileniyor');
        const old = _socketToken;
        teardown();
        awaitReplacement(old, Date.now() + REPLACEMENT_WAIT_MS);
        return;
      }

      if (reason === 'token_expired' || reason === 'auth_check_failed') {
        log.warn(`Socket kimliği yeniden doğrulanmalı (${reason})`);
        teardown();
        lastError = connectionProblemMessage();
        scheduleReauth();
        return;
      }

      log.warn(`Oturum sunucu tarafında iptal edildi (${reason}) — çıkış yapılıyor`);
      teardown();
      logout();
    });
  }

  function awaitReplacement(old: string | null, until: number): void {
    const token = readToken();
    if (!token) return;
    if (token !== old) { connect(); return; }
    if (Date.now() >= until) { scheduleReauth(); return; }
    _reauthTimer = setTimeout(() => { _reauthTimer = null; awaitReplacement(old, until); }, REPLACEMENT_POLL_MS);
  }

  function cancelAuthorityReconnect(): void {
    if (_authorityReconnectTimer !== null) clearTimeout(_authorityReconnectTimer);
    _authorityReconnectTimer = null;
    _authorityReconnectAttempts = 0;
  }

  function scheduleAuthorityReconnect(socket: SocketLike): void {
    if (_authorityReconnectTimer !== null || _authorityReconnectAttempts >= MAX_AUTHORITY_RECONNECT_ATTEMPTS) return;
    const delay = Math.min(BASE_BACKOFF_MS * 2 ** _authorityReconnectAttempts, MAX_BACKOFF_MS);
    _authorityReconnectAttempts += 1;
    _authorityReconnectTimer = setTimeout(() => {
      _authorityReconnectTimer = null;
      // A fresh Socket.IO handshake still has to acquire the shared lease.
      if (_socket === socket && !socket.connected) socket.connect();
    }, delay);
  }

  /** Sunucunun auth middleware'inin döndürdüğü hatalar (socket/index.ts:131-140). */
  function isAuthError(message: string): boolean {
    return /unauthorized|token revoked|auth check failed|jwt|expired/i.test(message);
  }

  /**
   * Auth hatasından kurtarma: access token'ı yenile, eski soketi tamamen kapat
   * (dinleyiciler dahil) ve taze token'la yeniden bağlan.
   *
   * - Tek uçuş: aynı anda yalnızca bir deneme (_reauthInFlight).
   * - Exponential backoff: 1s, 2s, 4s, 8s, 16s (max 30s).
   * - Döngü koruması: MAX_REAUTH_ATTEMPTS sonrası vazgeçilir ve oturum kapatılır.
   * - Yenileme mantığı api-fetch.ts ile ORTAK (paylaşılan promise) — REST tarafı
   *   aynı anda yenileme yapıyorsa ikinci bir /api/refresh isteği gitmez.
   */
  function scheduleReauth(): void {
    if (_reauthInFlight) return;

    if (_reauthAttempts >= MAX_REAUTH_ATTEMPTS) {
      log.error(`Socket yeniden kimlik doğrulama ${MAX_REAUTH_ATTEMPTS} denemede başarısız — oturum kapatılıyor`);
      teardown();
      logout();
      return;
    }

    _reauthInFlight = true;
    const delay = Math.min(BASE_BACKOFF_MS * 2 ** _reauthAttempts, MAX_BACKOFF_MS);
    _reauthAttempts += 1;
    log.info(`Socket yeniden bağlanma denemesi ${_reauthAttempts}/${MAX_REAUTH_ATTEMPTS} — ${delay} ms sonra`);

    if (_reauthTimer) clearTimeout(_reauthTimer);
    let generation = _reauthGeneration;
    _reauthTimer = setTimeout(() => {
      _reauthTimer = null;
      void (async () => {
        try {
          const refreshed = await refreshAccessToken();
          if (generation !== _reauthGeneration) return;
          // Eski soketi (ve tüm dinleyicilerini) bırak — duplicate bağlantı ve
          // listener sızıntısı olmaz.
          teardown();
          generation = _reauthGeneration;

          if (!refreshed) {
            if (wasLastRefreshFailureTransient()) {
              // DB/refresh servisi gecici olarak yoksa oturumu silmek fail-open
              // degildir: sunucu socket'i zaten fail-closed kapatmistir. Kimlik
              // reddedilmedigi icin kullaniciyi login ekranina atmak yerine
              // kontrollu backoff ile yeniden deneriz.
              log.warn('Token yenileme geçici olarak kullanılamıyor — oturum korunuyor');
              _reauthInFlight = false;
              _reauthAttempts = Math.min(_reauthAttempts, MAX_REAUTH_ATTEMPTS - 1);
              scheduleReauth();
              return;
            }
            log.warn('Token yenilenemedi — oturum kapatılıyor');
            logout();
            return;
          }
          connect(); // taze token localStorage'da; connect() onu okur
        } catch (error) {
          if (generation !== _reauthGeneration) return;
          log.error('Yeniden kimlik doğrulama hatası', error);
          _reauthInFlight = false;
        }
      })();
    }, delay);
  }

  function connect(): void {
    if (typeof window === 'undefined') return;

    const token = readToken();
    if (!token) return; // Oturum yok — auth-success beklenecek.

    // Aynı token ile zaten bağlıysa ikinci bağlantı açma.
    if (_socket && _socketToken === token) return;

    // Kullanıcı değiştiyse (logout → başka hesapla login) eski soketi kapat.
    if (_socket && _socketToken !== token) teardown();

    const io = (globalThis as { io?: IoFactory }).io;
    if (typeof io !== 'function') {
      lastError = socketClientUnavailableMessage();
      log.error('window.io bulunamadı — /socket.io/socket.io.js yüklenmemiş olabilir');
      return;
    }

    const user = BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe')
      ?? (globalThis as { currentUser?: { _id?: string; id?: string } }).currentUser
      ?? null;

    _socketToken = token;
    const auth = { token };
    // WebSocket, or WebTransport first where this browser reached the server's door before (D10-05-02).
    _transportsTried = socketTransports(apiOrigin(), memory(), typeof (globalThis as { WebTransport?: unknown }).WebTransport === 'function');
    _socket = io(getAPI(), {
      auth,
      ..._transportsTried,
    });
    bindLifecycle(_socket, auth, user?._id ?? user?.id);
    log.info('Socket bağlantısı başlatıldı');
  }

  function teardown(): void {
    cancelAuthorityReconnect();
    cancelReauth();
    cancelSocketReady();
    _stopRenewal?.();
    _stopRenewal = null;
    const socket = _socket;
    // Invalidate callbacks before disconnect(), which can emit synchronously.
    _socket = null;
    _socketToken = null;
    _readyDispatched = false;
    if (!socket) return;
    const wasConnected = socket.connected;
    socket.removeAllListeners();
    try { socket.disconnect(); } catch { /* bağlantı zaten kapalı olabilir */ }
    BridgeRegistry.unregister('socket');
    setConnectedState(false);
    if (wasConnected) document.dispatchEvent(new CustomEvent('bridge:socket-disconnected'));
  }

  function cancelSocketReady(): void {
    _cancelSocketReady?.();
    _cancelSocketReady = null;
  }

  function cancelReauth(): void {
    _reauthGeneration += 1;
    if (_reauthTimer) { clearTimeout(_reauthTimer); _reauthTimer = null; }
    // `refreshAccessToken() === false` yolunda teardown() sonrası logout()
    // gerçekleşir. Bu bayrak serbest bırakılmazsa kullanıcı daha sonra tekrar
    // giriş yaptığında bir sonraki socket auth hatası sonsuza kadar yutulur.
    _reauthInFlight = false;
  }

  function onAuthSuccess(): void {
    cancelReauth();
    _reauthAttempts = 0;
    connect();
  }
  function onAuthLogout(): void {
    teardown();
    _reauthAttempts = 0;
    _hasConnectedOnce = false;
    lastError = '';
  }
  document.addEventListener('bridge:auth-success', onAuthSuccess);
  document.addEventListener('bridge:auth-logout', onAuthLogout);
  document.addEventListener('bridge:auth-transition', onAuthLogout);

  // Diğer katmanların (Faz 2+, logout) kullanabilmesi için.
  BridgeRegistry.register('connectSocket', connect);
  BridgeRegistry.register('disconnectSocket', teardown);

  // Geç mount senaryosu: auth-success bu bileşen yüklenmeden önce yayılmış olabilir.
  connect();

  onDestroy(() => {
    document.removeEventListener('bridge:auth-success', onAuthSuccess);
    document.removeEventListener('bridge:auth-logout', onAuthLogout);
    document.removeEventListener('bridge:auth-transition', onAuthLogout);
    onAuthLogout();
    if (BridgeRegistry.get('connectSocket') === connect) BridgeRegistry.unregister('connectSocket');
    if (BridgeRegistry.get('disconnectSocket') === teardown) BridgeRegistry.unregister('disconnectSocket');
    log.info('SocketManager destroyed');
  });
</script>

{#if lastError}
  <div class="socket-manager-error" role="status" aria-live="polite">{lastError}</div>
{/if}
{@render children?.()}

<style>
.socket-manager-error {
  position: fixed;
  bottom: 8px;
  left: 8px;
  /* Baglanti hatasi bildirimi — toast katmani. */
    z-index: var(--z-toast);
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--bridge-surface, #1e2124);
  color: var(--bridge-danger, #e05260);
  font-size: var(--text-sm);
  pointer-events: none;
}
</style>
