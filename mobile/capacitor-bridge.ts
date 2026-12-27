// mobile/capacitor-bridge.ts
// Capacitor native API'lerini Bridge web uygulamasına bağlar.
//
// Özellikler:
//   - Splash screen, status bar, klavye yönetimi
//   - Push bildirimleri (FCM / APNs)
//   - Haptic geri bildirim
//   - Ağ durumu takibi
//   - Uygulama yaşam döngüsü
//   - Deep link (bridge://...)
//   - Biometric auth (Face ID / Fingerprint)
//   - Camera & Gallery (fotoğraf/video gönderme)
//   - Badge sayacı (okunmamış mesaj)
//   - Share sheet
//
// NOT: Bu dosya build adımında www/js/capacitor-bridge.js olarak derlenir.

'use strict';

import { installRedactedCapacitorEcho } from './capacitor-log-redaction';

// ── Capacitor global tip tanımları ────────────────────────────────────────────

interface CapacitorPlugin { [key: string]: unknown }

interface PushPermissionResult  { receive: 'granted' | 'denied' | 'prompt' }
interface PushToken             { value: string }
interface PushNotification      { title?: string; body?: string; data?: Record<string, string> }
interface PushActionPerformed   { notification: PushNotification }
interface LocalNotificationItem { title: string; body: string; id: number; extra: Record<string, unknown>; smallIcon?: string; iconColor?: string }

interface IPushNotifications extends CapacitorPlugin {
  checkPermissions(): Promise<{ receive: string }>;
  requestPermissions(): Promise<PushPermissionResult>;
  register(): Promise<void>;
  unregister?(): Promise<void>;
  createChannel?(channel: { id: string; name: string; description?: string; importance?: number; visibility?: number; vibration?: boolean }): Promise<void>;
  addListener(event: 'registration',                    cb: (t: PushToken) => void): void;
  addListener(event: 'registrationError',               cb: (e: { error?: string }) => void): void;
  addListener(event: 'pushNotificationReceived',        cb: (n: PushNotification) => void): void;
  addListener(event: 'pushNotificationActionPerformed', cb: (a: PushActionPerformed) => void): void;
}
interface ILocalNotifications extends CapacitorPlugin {
  schedule(opts: { notifications: LocalNotificationItem[] }): Promise<void>;
}
interface IStatusBar extends CapacitorPlugin {
  setStyle(opts: { style: string }): Promise<void>;
  setBackgroundColor(opts: { color: string }): Promise<void>;
  setOverlaysWebView(opts: { overlay: boolean }): Promise<void>;
}
interface ISplashScreen extends CapacitorPlugin { hide(opts: { fadeOutDuration: number }): Promise<void> }
interface IKeyboard extends CapacitorPlugin {
  addListener(event: 'keyboardWillShow', cb: (info: { keyboardHeight: number }) => void): void;
  addListener(event: 'keyboardWillHide', cb: () => void): void;
}
interface IHaptics extends CapacitorPlugin {
  impact(opts: { style: string }): Promise<void>;
  notification(opts: { type: string }): Promise<void>;
}
interface INetwork extends CapacitorPlugin {
  addListener(event: 'networkStatusChange', cb: (s: { connected: boolean; connectionType: string }) => void): void;
}
interface IApp extends CapacitorPlugin {
  addListener(event: 'appUrlOpen',    cb: (e: { url: string }) => void): void;
  addListener(event: 'appStateChange',cb: (s: { isActive: boolean }) => void): void;
  addListener(event: 'backButton',    cb: () => void): void;
  getLaunchUrl(): Promise<{ url?: string } | null>;
  minimizeApp(): void;
}
interface IBiometricAuth extends CapacitorPlugin {
  checkBiometry(): Promise<{ isAvailable: boolean }>;
  authenticate(opts: { reason: string; cancelTitle?: string; allowDeviceCredential?: boolean; iosFallbackTitle?: string }): Promise<void>;
}
interface PhotoResult {
  format?: string;
  dataUrl?: string;
  base64String?: string;
}
interface MultiPickResult { photos?: PhotoResult[] }
interface ICamera extends CapacitorPlugin {
  getPhoto(opts: { quality: number; allowEditing: boolean; resultType: string; source: string; saveToGallery: boolean }): Promise<PhotoResult>;
  pickImages(opts: { quality: number; limit: number }): Promise<MultiPickResult>;
  checkPermissions(): Promise<{ camera: string }>;
  requestPermissions(opts: { permissions: string[] }): Promise<{ camera: string; photos: string }>;
}
interface IBadge extends CapacitorPlugin { set(opts: { count: number }): Promise<void> }
/** P4: native guard (mobile/android/.../BridgePushSupportPlugin.java) — is FCM configured in this APK? */
/** Android notification channel named by the server's FCM payloads (server/lib/pushSender.ts). */
const NATIVE_PUSH_CHANNEL_ID = 'bridge_default';

interface IBridgePushSupport extends CapacitorPlugin { status(): Promise<{ available: boolean; reason?: string }> }
interface IShare extends CapacitorPlugin {
  share(opts: { title?: string; text?: string; url?: string; dialogTitle?: string }): Promise<void>;
}

interface CapacitorGlobal {
  Plugins: {
    PushNotifications?: IPushNotifications;
    LocalNotifications?: ILocalNotifications;
    StatusBar?: IStatusBar;
    SplashScreen?: ISplashScreen;
    Keyboard?: IKeyboard;
    Haptics?: IHaptics;
    Network?: INetwork;
    App?: IApp;
    BiometricAuth?: IBiometricAuth;
    Camera?: ICamera;
    Badge?: IBadge;
    Share?: IShare;
    BridgePushSupport?: IBridgePushSupport;
  };
  getPlatform(): string;
}

declare const Capacitor: CapacitorGlobal | undefined;

// ── Public window API tipleri ─────────────────────────────────────────────────

export interface BridgeHapticAPI {
  light():   Promise<void>;
  medium():  Promise<void>;
  success(): Promise<void>;
  warning(): Promise<void>;
  error():   Promise<void>;
}

export interface BridgeBadgeAPI {
  set(count: number): Promise<void>;
  increment(): Promise<void>;
  clear(): Promise<void>;
}

export interface FormattedPhoto {
  dataUrl:  string;
  mimeType: string;
  fileName: string;
  toBlob(): Blob;
  toFile(): File;
}

export interface BridgeCameraAPI {
  takePhoto():         Promise<FormattedPhoto | null>;
  pickFromGallery():   Promise<FormattedPhoto | null>;
  pickMultiple():      Promise<FormattedPhoto[]>;
  isAvailable():       Promise<boolean>;
  requestPermissions(): Promise<boolean>;
}

export interface ShareOptions { title?: string; text?: string; url?: string }
export interface MessageLike  { channelId: string; id: string; content?: string }

export interface BridgeShareAPI {
  share(opts: ShareOptions): Promise<boolean>;
  shareMessage(message: MessageLike): Promise<boolean>;
  shareInvite(inviteCode: string): Promise<boolean>;
}

export interface BridgeBiometricAPI {
  isAvailable(): Promise<boolean>;
  authenticate(reason?: string): Promise<{ success: boolean; error?: string }>;
  isEnabled(): boolean;
  enable(): void;
  disable(): void;
}

/**
 * Push izni YÜZEYİ — izin bağlam içinde istenebilsin diye ürüne açılır.
 * Açılışta HİÇBİR ŞEY sorulmaz; bkz. `initPushNotifications`.
 */
export interface BridgePushAPI {
  /** Kullanıcı eylemiyle izin ister; verildiyse `true`. */
  enable(): Promise<boolean>;
  /**
   * Sormadan mevcut izin durumunu okur. `unavailable`: bu derlemede push yapılandırılmamış
   * (Android'de FCM yok) — izin verilse bile bildirim gelmez; kullanıcıya bu söylenmelidir.
   */
  status(): Promise<'granted' | 'denied' | 'prompt' | 'unknown' | 'unavailable'>;
}

// Genişletilmiş Window tipi
declare global {
  interface Window {
    bridgeHaptic:    BridgeHapticAPI;
    bridgeBadge:     BridgeBadgeAPI;
    bridgeCamera:    BridgeCameraAPI;
    bridgeShare:     BridgeShareAPI;
    bridgeBiometric: BridgeBiometricAPI;
    bridgeDeepLink:  { handle: (url: string) => void };
    bridgePush:      BridgePushAPI;
    /** mobile/index.template.html — HTML açılış katmanını kaldırır. */
    hideSplash?:     () => void;
  }
}

// ── Guard: Capacitor yoksa devre dışı ────────────────────────────────────────

if (typeof Capacitor === 'undefined') {
  console.debug('[Bridge Mobile] Capacitor bulunamadı, native modül devre dışı.');
} else {

  // P7 log privacy: before any plugin call, stop Capacitor's Debug-build echo of call options
  // and results (it reaches logcat on Android and the inspector on iOS). Names, ids, ok/failed
  // and error codes are still logged. See capacitor-log-redaction.ts.
  installRedactedCapacitorEcho(Capacitor);

  const {
    PushNotifications, LocalNotifications,
    StatusBar, SplashScreen, Keyboard,
    Haptics, Network, App,
    BiometricAuth, Camera, Badge, Share,
    BridgePushSupport,
  } = Capacitor.Plugins;

  // ── P4: PUSH KAYDI YALNIZCA ÇALIŞABİLECEĞİ YERDE ─────────────────────────
  // ÖLÇÜLDÜ (Android 14 emülatörü, belgelenen yolla derlenen APK, google-services.json YOK —
  // kendi sunucusunu barındıranların varsayılanı): bildirim izni verildiği anda açılışta
  // `register()` → FirebaseMessaging.getInstance() → IllegalStateException ve süreç ÖLDÜ.
  // Android 12 ve öncesinde bildirim izni varsayılan olarak verilidir: her açılış çökerdi.
  // iOS'ta APNs kaydı Firebase gerektirmez. Android'de yerel koruma yoksa (eski kabuk) kayıt
  // YAPILMAZ: çökme riskine karşı sessiz ama güvenli taraf.
  let pushAvailability: Promise<boolean> | null = null;
  function nativePushAvailable(): Promise<boolean> {
    if (!pushAvailability) {
      pushAvailability = (async () => {
        if (Capacitor!.getPlatform() !== 'android') return true;
        if (!BridgePushSupport) return false;
        try { return (await BridgePushSupport.status()).available === true; } catch { return false; }
      })();
    }
    return pushAvailability;
  }
  async function registerIfAvailable(): Promise<boolean> {
    if (!PushNotifications || !(await nativePushAvailable())) return false;
    await PushNotifications.register();
    return true;
  }

  // ── SPLASH SCREEN ─────────────────────────────────────────────────────────
  // Final21 Faz 19 (19-28): yalnızca YEREL açılış ekranı gizleniyordu; şablondaki HTML katmanı
  // (#native-splash) Capacitor varken HİÇ kaldırılmıyordu (şablonun 800 ms yedeği yalnız Capacitor YOKKEN
  // çalışır) ve uygulama — giriş formu dahil — kalıcı olarak onun arkasında kalıyordu (emülatörde ölçüldü).
  window.addEventListener('DOMContentLoaded', async () => {
    try { await SplashScreen?.hide({ fadeOutDuration: 300 }); } catch (_) {}
    window.hideSplash?.();
  });

  // ── STATUS BAR ────────────────────────────────────────────────────────────
  async function applyStatusBar(isDark: boolean): Promise<void> {
    try {
      await StatusBar?.setStyle({ style: isDark ? 'Dark' : 'Light' });
      await StatusBar?.setBackgroundColor({ color: isDark ? '#1a1a2e' : '#ffffff' });
    } catch (_) {}
  }
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
  // The plugin lays the page under the status bar unless it is told otherwise. Up to Android 14 that hid the header of a
  // channel for good (WebView reports no safe area there), and Android does not make such a window smaller for the keyboard:
  // the composer was behind it. From Android 15 on the system bars are Capacitor's own (SystemBars) and this does nothing.
  const ownRow = Capacitor!.getPlatform() === 'android' ? StatusBar?.setOverlaysWebView({ overlay: false }).catch(() => {}) : undefined;
  void Promise.resolve(ownRow).then(() => applyStatusBar(prefersDark.matches));
  prefersDark.addEventListener('change', (e: MediaQueryListEvent) => applyStatusBar(e.matches));

  // ── KLAVYE ────────────────────────────────────────────────────────────────
  if (Keyboard) {
    Keyboard.addListener('keyboardWillShow', (info) => {
      document.documentElement.style.setProperty('--keyboard-height', `${info.keyboardHeight}px`);
      document.body.classList.add('keyboard-open');
    });
    Keyboard.addListener('keyboardWillHide', () => {
      document.documentElement.style.setProperty('--keyboard-height', '0px');
      document.body.classList.remove('keyboard-open');
    });
  }

  // ── HAPTIC ────────────────────────────────────────────────────────────────
  const bridgeHaptic: BridgeHapticAPI = {
    light:   () => Haptics?.impact({ style: 'Light' }).catch(() => {}) ?? Promise.resolve(),
    medium:  () => Haptics?.impact({ style: 'Medium' }).catch(() => {}) ?? Promise.resolve(),
    success: () => Haptics?.notification({ type: 'Success' }).catch(() => {}) ?? Promise.resolve(),
    warning: () => Haptics?.notification({ type: 'Warning' }).catch(() => {}) ?? Promise.resolve(),
    error:   () => Haptics?.notification({ type: 'Error' }).catch(() => {}) ?? Promise.resolve(),
  };
  window.bridgeHaptic = bridgeHaptic;

  document.addEventListener('click', (e: MouseEvent) => {
    if ((e.target as Element).closest('#sendButton, .send-btn, [data-haptic]')) {
      void bridgeHaptic.light();
    }
  });

  // ── BADGE SAYACI ──────────────────────────────────────────────────────────
  const bridgeBadge: BridgeBadgeAPI = {
    _count: 0,
    async set(count: number): Promise<void> {
      (this as unknown as { _count: number })._count = Math.max(0, count);
      try { if (Badge) await Badge.set({ count: (this as unknown as { _count: number })._count }); } catch (_) {}
      window.dispatchEvent(new CustomEvent('bridge:badge', { detail: { count: (this as unknown as { _count: number })._count } }));
    },
    async increment(): Promise<void> {
      await this.set((this as unknown as { _count: number })._count + 1);
    },
    async clear(): Promise<void> {
      await this.set(0);
      // P4: the server-side count is cleared by the app (client/js/core/native-push.ts) through
      // its authenticated client. This used to be a RELATIVE fetch without the CSRF header: in
      // the packaged app it reached https://localhost (the app itself), never the server.
      window.dispatchEvent(new CustomEvent('bridge:badge-cleared'));
    },
  } as unknown as BridgeBadgeAPI;
  window.bridgeBadge = bridgeBadge;

  // ══════════════════════════════════════════════════════════════════════════
  // PUSH BİLDİRİMLERİ — İZİN BAĞLAM İÇİNDE İSTENİR
  // ══════════════════════════════════════════════════════════════════════════
  //
  // ── KAPATILAN GERÇEK KUSUR (Final21, Faz 3) ──────────────────────────────
  // `setupPushNotifications()` `window.load` üzerinde koşuyor ve İLK İŞ olarak
  // `requestPermissions()` çağırıyordu. Emülatörde ölçüldü: uygulama SOĞUK
  // AÇILIŞTA, kullanıcı hiçbir şey yapmadan sistem izin penceresini açıyor
  // (`GrantPermissionsActivity` odakta, logcat kanıtı: out/android/logcat.txt).
  //
  // Bu, kullanıcının HENÜZ GİRİŞ BİLE YAPMADIĞI anda olabiliyordu — nitekim
  // aşağıdaki `registration` dinleyicisi `bridge_token` yoksa sessizce
  // vazgeçiyor: yani izin, hiçbir işe yaramayacağı anda isteniyordu.
  //
  // Bedeli somuttur: Android 13+ ve iOS'ta reddedilen bildirim izni tekrar
  // SORULAMAZ — kullanıcı sistem ayarlarına gitmek zorundadır. Bağlamsız
  // sorulan izin daha çok reddedilir; yani bu davranış kalıcı olarak bildirim
  // katılımını düşürüyordu.
  //
  // ── YENİ DAVRANIŞ ────────────────────────────────────────────────────────
  //   · Açılışta: izin DURUMU okunur. Zaten verilmişse token kaydı yapılır —
  //     pencere AÇILMAZ.
  //   · Verilmemişse HİÇBİR ŞEY sorulmaz; dinleyiciler yine de bağlanır.
  //   · Ürün, kullanıcı bir eylem yaptığında (ayarlarda bildirimi açmak,
  //     sunucuya katılmak, ...) `window.bridgePush.enable()` çağırır ve izin
  //     O ZAMAN, bağlam içinde istenir.
  async function attachPushListeners(): Promise<void> {
    if (!PushNotifications) return;

    // P4: server FCM payloads name the `bridge_default` channel, which the app never created —
    // Android filed every Bridge push under the generic "Miscellaneous" channel, so it could not
    // be tuned or silenced separately. Creating a channel needs no Firebase; it is idempotent.
    if (Capacitor!.getPlatform() === 'android') {
      void PushNotifications.createChannel?.({
        id: NATIVE_PUSH_CHANNEL_ID, name: 'Bridge', description: 'Messages, mentions and calls',
        importance: 4, visibility: 0, vibration: true,
      }).catch(() => {});
    }

    // ── P4: TOKEN KAYDI UYGULAMAYA DEVREDİLDİ ──────────────────────────────
    // Burada eskiden `fetch('/api/mobile/push/register-native')` vardı: GÖRELİ
    // adres (paketlenmiş uygulamanın kökeni https://localhost → istek uygulamanın
    // KENDİSİNE gidiyordu) ve CSRF başlığı yoktu (Bearer istek 403). Yerel cihaz
    // push için HİÇ kaydolamıyordu. Köprü artık yalnızca jetonu bildirir; sunucu
    // konuşması uygulamanındır (client/js/core/native-push.ts → apiFetch).
    PushNotifications.addListener('registration', (token: PushToken) => {
      if (!token?.value) return;
      window.dispatchEvent(new CustomEvent('bridge:native-push-token', {
        detail: { token: token.value, platform: Capacitor!.getPlatform() },
      }));
    });

    PushNotifications.addListener('registrationError', (error) => {
      console.warn('[Bridge Mobile] Push kaydı başarısız:', error?.error ?? error);
      window.dispatchEvent(new CustomEvent('bridge:native-push-error', { detail: { error: String(error?.error ?? 'unknown') } }));
    });

    // ── P4: PUSH OTURUMLA BİRLİKTE BİTER ───────────────────────────────────
    // Çıkış: sunucu satırı çıkış isteğiyle silinir; burada cihaz jetonu da
    // bırakılır ki kaçırılmış bir çıkış isteği teslimatı canlı tutamasın.
    // Giriş: izin zaten verilmişse yeniden kaydolunur (yeni jeton → yeni hesap).
    // `unregister()` also calls FirebaseMessaging.getInstance(): on an Android build without
    // Firebase config that throws on the plugin thread and kills the process — signing out would
    // crash the app. There is no device token to release there, so nothing is called.
    document.addEventListener('bridge:auth-logout', () => {
      void nativePushAvailable()
        .then((available) => (available ? PushNotifications.unregister?.() : undefined))
        .catch(() => {});
    });
    document.addEventListener('bridge:auth-success', () => {
      void PushNotifications.checkPermissions()
        .then((current) => (current.receive === 'granted' ? registerIfAvailable() : undefined))
        .catch(() => {});
    });

    // P4: uygulama ÖNDEYKEN gelen push, uygulama içi bildirimle (soket) AYNI olayı ikinci kez
    // gösteriyordu. Görünür uygulamada sistem bildirimi planlanmaz; arka planda/kilitliyken
    // davranış değişmez.
    PushNotifications.addListener('pushNotificationReceived', (notification: PushNotification) => {
      if (document.visibilityState === 'visible') return;
      void showLocalNotification(notification.title ?? '', notification.body ?? '', notification.data ?? {});
      void bridgeBadge.increment();
    });

    // P4: bildirime dokunmak hiçbir yere gitmiyordu — `bridge:navigate`in tek dinleyicisi (mobil
    // şablon) var olmayan `selectServer`/`selectChannel` global'lerini çağırıyordu. Dokunuş artık
    // derin bağlantıyla AYNI, izin denetimli yoldan geçer (client/js/core/native-deeplink.ts).
    PushNotifications.addListener('pushNotificationActionPerformed', (action: PushActionPerformed) => {
      const data = action.notification.data ?? {};
      void bridgeBadge.clear();
      if (data.type === 'dm' && data.fromUserId) {
        emitDeepLink({ type: 'navigate:dm', userId: data.fromUserId });
      } else if (data.type === 'gdm' && data.groupId) {
        emitDeepLink({ type: 'navigate:gdm', groupId: data.groupId });
      } else if (data.channelId) {
        emitDeepLink({ type: 'navigate:channel', channelId: data.channelId, serverId: data.serverId });
      }
    });
  }

  /** Açılış: SORMADAN, yalnızca zaten verilmiş izni kullanır. */
  async function initPushNotifications(): Promise<void> {
    if (!PushNotifications) return;
    await attachPushListeners();
    try {
      const current = await PushNotifications.checkPermissions();
      if (current.receive === 'granted') {
        if (!(await registerIfAvailable())) console.warn('[Bridge Mobile] Push bu derlemede yapılandırılmamış — kayıt atlandı.');
      } else {
        console.debug('[Bridge Mobile] Push izni yok — SORULMADI (baglam icinde istenecek).');
      }
    } catch (err) {
      console.warn('[Bridge Mobile] Push izin durumu okunamadi:', err);
    }
  }

  /**
   * Kullanıcı eylemiyle çağrılır (ayarlarda bildirimi açmak gibi).
   * İzni O AN ister — bağlam içinde.
   */
  const bridgePush: BridgePushAPI = {
    async enable(): Promise<boolean> {
      if (!PushNotifications) return false;
      // Yapılandırılmamış bir derlemede izin İSTENMEZ: işe yaramayacak bir izin penceresi açılmaz.
      if (!(await nativePushAvailable())) return false;
      try {
        const permission = await PushNotifications.requestPermissions();
        if (permission.receive !== 'granted') {
          console.warn('[Bridge Mobile] Push izni verilmedi');
          return false;
        }
        return await registerIfAvailable();
      } catch (err) {
        console.error('[Bridge Mobile] Push etkinlestirilemedi:', err);
        return false;
      }
    },
    async status(): Promise<'granted' | 'denied' | 'prompt' | 'unknown' | 'unavailable'> {
      if (!PushNotifications) return 'unknown';
      if (!(await nativePushAvailable())) return 'unavailable';
      try {
        const current = await PushNotifications.checkPermissions();
        const value = current.receive;
        return value === 'granted' || value === 'denied' || value === 'prompt' ? value : 'unknown';
      } catch { return 'unknown'; }
    },
  };
  window.bridgePush = bridgePush;

  async function showLocalNotification(
    title: string, body: string, data: Record<string, unknown>,
  ): Promise<void> {
    if (!LocalNotifications) return;
    try {
      await LocalNotifications.schedule({
        notifications: [{
          title, body,
          id: Date.now(),
          extra: data,
          // [FINAL21 Faz 3] `ic_stat_bridge` DEPODA YOKTU: manifest ve
          // kaynaklar `ic_notification` tanimliyor. Var olmayan bir drawable
          // istendiginde Android uygulama ikonuna duser ve durum cubugunda
          // BEYAZ KARE gosterir. Renk de markadan sapmisti (#2d9cdb);
          // kanonik deger `client/css/tokens.css` → hsl(210,88%,58%).
          smallIcon: 'ic_notification',
          iconColor: '#3694F2',
        }],
      });
    } catch (_) {}
  }

  // ── DEEP LINK ─────────────────────────────────────────────────────────────
  // P4: `auth:callback` (bridge://auth/callback?token=…) KALDIRILDI. Herhangi bir uygulama veya
  // sayfa `bridge://` açabilir; bağlantıdan jeton kabul etmek, kurbanı saldırganın hesabına
  // sokmanın (oturum sabitleme) kapısıydı. Tüketen kod yoktu; kapı açık bırakılmaz.
  type DeepLinkPayload =
    | { type: 'navigate:channel';  channelId: string; serverId?: string }
    | { type: 'navigate:dm';       userId: string }
    | { type: 'navigate:gdm';      groupId: string }
    | { type: 'navigate:profile';  userId: string }
    | { type: 'navigate:server';   serverId: string }
    | { type: 'navigate:invite';   code: string }
    | { type: 'navigate:activity'; channelId: string; activityId: string }
    | { type: 'navigate:settings'; tab: string };

  // Soğuk açılışta (ve bildirim dokunuşunda) bağlantı, uygulama paketi yüklenmeden ÖNCE gelebilir.
  // Her bağlantı `window.__bridgePendingDeepLinks` kuyruğuna da bırakılır; uygulama hazır olunca
  // kuyruğu boşaltır (native-deeplink.ts). Olay yalnızca "kuyruğa bak" sinyalidir.
  function emitDeepLink(payload: DeepLinkPayload): void {
    const w = window as Window & { __bridgePendingDeepLinks?: DeepLinkPayload[] };
    (w.__bridgePendingDeepLinks ??= []).push(payload);
    window.dispatchEvent(new CustomEvent('bridge:deeplink', { detail: payload }));
  }

  function handleDeepLink(url: string): void {
    if (!url) return;
    let parsed: URL;
    try { parsed = new URL(url); } catch (_) { return; }

    // P4 (MEASURED, iOS simulator I06): `bridge` is declared by Apple's Watch app (com.apple.Bridge);
    // iOS resolves bridge:// to it and the link never reaches Bridge. `com.bridge.app://` is the
    // app's own scheme on iOS and Android; `bridge://` keeps working where the OS lets it.
    const isCustomScheme = parsed.protocol === 'com.bridge.app:' || parsed.protocol === 'bridge:';
    const rawPath = isCustomScheme
      ? (parsed.hostname + parsed.pathname).replace(/^\/+/, '')
      : parsed.pathname.replace(/^\/+/, '');
    const parts   = rawPath.split('/').filter(Boolean);
    const section = parts[0];
    const rest    = parts.slice(1);

    const navPayload = ((): DeepLinkPayload | null => {
      switch (section) {
        case 'channel':  return { type: 'navigate:channel', channelId: rest[0] };
        case 'dm':       return { type: 'navigate:dm',      userId: rest[0] };
        case 'user':     return { type: 'navigate:profile', userId: rest[0] };
        case 'server':
          return rest[1] === 'channel'
            ? { type: 'navigate:channel', serverId: rest[0], channelId: rest[2] }
            : { type: 'navigate:server',  serverId: rest[0] };
        case 'invite':   return { type: 'navigate:invite',   code: rest[0] };
        case 'activity': return { type: 'navigate:activity', channelId: rest[0], activityId: rest[1] };
        case 'settings': return { type: 'navigate:settings', tab: rest[0] ?? 'account' };
        default:
          console.warn('[Bridge Mobile] Bilinmeyen deep link:', section, '| URL:', url);
          return null;
      }
    })();

    if (navPayload) {
      void bridgeHaptic.light();
      emitDeepLink(navPayload);
      console.debug('[Bridge Mobile] Deep link dispatched:', navPayload.type);
    }
  }

  if (App) {
    App.addListener('appUrlOpen', (event) => handleDeepLink(event.url));
    App.getLaunchUrl()
      .then((result) => { if (result?.url) handleDeepLink(result.url); })
      .catch(() => {});
  }
  window.bridgeDeepLink = { handle: handleDeepLink };

  // ── BİOMETRİK AUTH ────────────────────────────────────────────────────────
  const bridgeBiometric: BridgeBiometricAPI = {
    async isAvailable(): Promise<boolean> {
      if (!BiometricAuth) return false;
      try { const r = await BiometricAuth.checkBiometry(); return r.isAvailable; } catch (_) { return false; }
    },
    async authenticate(reason?: string): Promise<{ success: boolean; error?: string }> {
      if (!BiometricAuth) return { success: false, error: 'plugin_unavailable' };
      try {
        await BiometricAuth.authenticate({
          reason: reason ?? "Bridge'e giriş yapmak için kimliğinizi doğrulayın",
          cancelTitle: 'İptal',
          allowDeviceCredential: true,
          iosFallbackTitle: 'Şifre Kullan',
        });
        return { success: true };
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string };
        return { success: false, error: e.code ?? e.message };
      }
    },
    isEnabled():  boolean { return localStorage.getItem('bridge_biometric_enabled') === 'true'; },
    enable():     void    { localStorage.setItem('bridge_biometric_enabled', 'true'); },
    disable():    void    { localStorage.removeItem('bridge_biometric_enabled'); },
  };
  window.bridgeBiometric = bridgeBiometric;

  window.addEventListener('load', async () => {
    const jwt = localStorage.getItem('bridge_token');
    if (jwt && bridgeBiometric.isEnabled()) {
      const available = await bridgeBiometric.isAvailable();
      if (available) window.dispatchEvent(new CustomEvent('bridge:biometric:prompt'));
    }
  });

  // ── KAMERA & GALERİ ───────────────────────────────────────────────────────
  function formatPhoto(photo: PhotoResult): FormattedPhoto {
    const ext      = (photo.format ?? 'jpeg').toLowerCase();
    const mimeType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
    const dataUrl  = photo.dataUrl ?? `data:${mimeType};base64,${photo.base64String ?? ''}`;

    return {
      dataUrl,
      mimeType,
      fileName: `bridge_${Date.now()}.${ext}`,
      toBlob(): Blob {
        const base64 = dataUrl.split(',')[1];
        const binary = atob(base64);
        const bytes  = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: mimeType });
      },
      toFile(): File {
        return new File([this.toBlob()], this.fileName, { type: mimeType });
      },
    };
  }

  const bridgeCamera: BridgeCameraAPI = {
    takePhoto:       () => _capture('CAMERA'),
    pickFromGallery: () => _capture('PHOTOS'),

    async pickMultiple(): Promise<FormattedPhoto[]> {
      if (!Camera) return [];
      try {
        const result = await Camera.pickImages({ quality: 85, limit: 10 });
        return (result.photos ?? []).map(formatPhoto);
      } catch (err: unknown) {
        const e = err as { message?: string };
        if (e.message?.includes('cancelled') || e.message?.includes('User cancelled')) return [];
        console.error('[Bridge Mobile] Çoklu galeri hatası:', err);
        return [];
      }
    },

    async isAvailable(): Promise<boolean> {
      if (!Camera) return false;
      try { const p = await Camera.checkPermissions(); return p.camera !== 'denied'; } catch (_) { return false; }
    },

    async requestPermissions(): Promise<boolean> {
      if (!Camera) return false;
      try {
        const r = await Camera.requestPermissions({ permissions: ['camera', 'photos'] });
        return r.camera === 'granted' || r.photos === 'granted';
      } catch (_) { return false; }
    },
  };

  async function _capture(source: string): Promise<FormattedPhoto | null> {
    if (!Camera) return null;
    try {
      const photo = await Camera.getPhoto({
        quality: 85, allowEditing: false, resultType: 'dataUrl', source, saveToGallery: false,
      });
      return formatPhoto(photo);
    } catch (err: unknown) {
      const e = err as { message?: string };
      if (e.message?.includes('cancelled') || e.message?.includes('User cancelled')) return null;
      console.error('[Bridge Mobile] Kamera/galeri hatası:', err);
      return null;
    }
  }

  window.bridgeCamera = bridgeCamera;

  document.addEventListener('click', async (e: MouseEvent) => {
    const trigger = (e.target as Element).closest('[data-native-camera], [data-native-gallery]');
    if (!trigger) return;
    e.preventDefault();
    e.stopPropagation();
    void bridgeHaptic.light();
    const isCamera = trigger.hasAttribute('data-native-camera');
    const photo    = isCamera
      ? await bridgeCamera.takePhoto()
      : await bridgeCamera.pickFromGallery();
    if (photo) {
      trigger.dispatchEvent(new CustomEvent('bridge:file:selected', {
        bubbles: true,
        detail: { file: photo.toFile(), photo },
      }));
    }
  });

  // ── SHARE SHEET ───────────────────────────────────────────────────────────
  const bridgeShare: BridgeShareAPI = {
    async share(opts: ShareOptions): Promise<boolean> {
      if (Share) {
        try {
          await Share.share({ title: opts.title, text: opts.text, url: opts.url, dialogTitle: 'Paylaş' });
          return true;
        } catch (_) {}
      }
      if (navigator.share) {
        try { await navigator.share(opts); return true; } catch (_) {}
      }
      return false;
    },
    shareMessage(message: MessageLike): Promise<boolean> {
      const url = `${window.location.origin}/channel/${message.channelId}?msg=${message.id}`;
      return this.share({ title: 'Bridge mesajı', text: (message.content ?? '').slice(0, 100), url });
    },
    shareInvite(inviteCode: string): Promise<boolean> {
      return this.share({
        title: "Bridge'e katıl",
        text:  "Bridge'de benimle sohbet et!",
        url:   `https://bridge.app/invite/${inviteCode}`,
      });
    },
  };
  window.bridgeShare = bridgeShare;

  // ── AĞ DURUMU ─────────────────────────────────────────────────────────────
  if (Network) {
    Network.addListener('networkStatusChange', (status) => {
      window.dispatchEvent(new CustomEvent('bridge:network', {
        detail: { connected: status.connected, type: status.connectionType },
      }));
      let banner = document.getElementById('offline-banner') ?? createOfflineBanner();
      banner.textContent = '⚠️  İnternet bağlantısı yok';
      banner.style.display = status.connected ? 'none' : 'block';
    });
  }

  function createOfflineBanner(): HTMLDivElement {
    const el = document.createElement('div');
    el.id = 'offline-banner';
    Object.assign(el.style, {
      position: 'fixed', top: '0', left: '0', right: '0',
      background: '#ed4245', color: '#fff', textAlign: 'center',
      padding: '8px', zIndex: '9999', display: 'none', fontSize: '13px',
    });
    document.body.prepend(el);
    return el;
  }

  // ── UYGULAMA YAŞAM DÖNGÜSÜ ────────────────────────────────────────────────
  if (App) {
    App.addListener('appStateChange', (state) => {
      window.dispatchEvent(new CustomEvent('bridge:appstate', { detail: { active: state.isActive } }));
      if (state.isActive) void bridgeBadge.clear();
    });

    // ══════════════════════════════════════════════════════════════════════
    // ANDROID GERİ TUŞU — ÜRÜNÜN GERÇEK DOM SÖZLEŞMESİNE BAĞLI
    // ══════════════════════════════════════════════════════════════════════
    //
    // ── KAPATILAN GERÇEK KUSUR (Final21, Faz 3) ──────────────────────────
    // Önceki gövde ÜÇ seçiciye bakıyordu ve ÜÇÜ DE ÖLÜYDÜ:
    //
    //     .modal.active · .overlay.active · [data-modal].active
    //     [data-view="channel"]
    //
    // İstemci Svelte 5'e taşındığında bu sınıflar kalmadı. Bugünkü ürün
    // diyalogları `role="dialog" aria-modal="true"` taşıyor (`.search-overlay`,
    // `#settings-modal-content`, `.inbox-panel`, `.dm-panel`, `.modal-overlay`,
    // ...), mobil çekmeceler ise `.open` + `#mobile-backdrop.active` ile
    // açılıyor (`js/mobile.ts`). Depoda `data-view="channel"` HİÇ YOK.
    //
    // Kullanıcıya görünen sonuç: Android'de GERİ tuşu açık ayar penceresini
    // kapatmıyor, kanaldan geri gitmiyordu — DOĞRUDAN UYGULAMAYI KÜÇÜLTÜYORDU.
    // Yani platformun en temel gezinme jesti bozuktu.
    //
    // ── NEDEN SENTETİK TIKLAMA / ESCAPE ──────────────────────────────────
    // `BridgeRegistry` BİLEREK `window`a atanmaz (bkz. client/js/core/
    // shell-actions.ts: global atamak çift tetikleme üretiyordu). Mobil köprü
    // bu yüzden kaydı çağıramaz. Bunun yerine KULLANICININ yolunu kullanır:
    //   · Diyalog  → Escape (her panel Escape ile kapanır)
    //   · Çekmece  → `#mobile-backdrop` tıklaması
    //                (`data-bridge-action="closeMobilePanels"`)
    //   · Sohbet   → `#mnav-channels` tıklaması
    //                (`data-bridge-action="mobileNav" data-bridge-arg="channels"`)
    // Üçü de ürünün kendi delege dinleyicisinden geçer; ayrı bir kod yolu
    // icat edilmez, dolayısıyla ürün değişirse burası da onunla uyumlu kalır.
    App.addListener('backButton', () => {
      // 1) AÇIK DİYALOG — en üstteki modal diyalog kapatılır.
      const dialogs = Array.from(
        document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
      ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
      if (dialogs.length > 0) {
        const top = dialogs[dialogs.length - 1]!;
        // K01: the Svelte Settings dialog owns a REAL close button whose
        // onClose callback unmounts the modal. Synthesising Escape at both
        // `top` and `document` can be intercepted by focus traps / overlays,
        // leaving the dialog visible after native Back. Follow the same
        // actual button path used by a person; keep Escape for other modals.
        const settingsClose = top.id === 'settings-modal-content'
          ? top.querySelector<HTMLButtonElement>('.settings-close')
          : null;
        if (settingsClose) {
          settingsClose.click();
        } else {
          top.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
          }));
        }
        void bridgeHaptic.light();
        return;
      }

      // 2) AÇIK MOBİL ÇEKMECE — arka planı tıklamak hepsini kapatır.
      const backdrop = document.getElementById('mobile-backdrop');
      if (backdrop?.classList.contains('active')) {
        backdrop.click();
        void bridgeHaptic.light();
        return;
      }

      // 3) SOHBET GÖRÜNÜMÜ — geri, kanal listesine döner.
      //    Alt gezinme yalnızca dar görünümde vardır; yoksa bu adım atlanır.
      const chatTab = document.getElementById('mnav-chat');
      const channelsTab = document.getElementById('mnav-channels');
      const narrow = channelsTab !== null && channelsTab.offsetParent !== null;
      if (narrow && chatTab?.classList.contains('active')) {
        channelsTab!.click();
        void bridgeHaptic.light();
        return;
      }

      // 4) Kök — uygulama küçültülür (kapatılmaz: Android beklentisi budur).
      App?.minimizeApp();
    });
  }

  // ── BAŞLAT ────────────────────────────────────────────────────────────────
  window.addEventListener('load', () => {
    void initPushNotifications();
    console.log('[Bridge Mobile] Capacitor entegrasyonu hazır —', Capacitor!.getPlatform());
    console.log('[Bridge Mobile] Özellikler: push, badge, deep-link, biometric, camera, share');
  });

} // end Capacitor guard

export const capacitorBridgeReady = true;
