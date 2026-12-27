// client/js/core/auth-compat.ts
// HTML'deki legacy auth handler'ları için geçiş katmanı.

import { readableTextOn } from './avatar-color.ts';
import { getAPI } from './globals.ts';
import { createLogger } from './logger.ts';
import { BridgeRegistry } from './bridge-registry.ts';
import { captchaToken, hideCaptcha, knownSignUpRules, showCaptcha, signUpRules } from './auth-captcha.ts';
import { atButton, checkConnection, drawStrength, drawTerms, toggleReveal, unreachableText } from './auth-screen.ts';
import { drawWait, noteRefusal, waitOf } from './auth-wait.ts';
import { t } from './i18n/index.ts';
import { ApiResponseError, isNetworkFailure, safeApiErrorMessage } from './api-error.ts';
import {
  clearOfflineSession, recordOfflineSession, tokenAccountId, unlockOfflineSession, type OfflineUser,
} from './local-first/offline-session.ts';
import { startPairing, stopPairing } from './pairing.ts';
import { passwordProblem } from './password-policy.ts';
import { noteLeaked, registrationProblem } from './registration-rules.ts';
import { ACCOUNTS_KEY, pushTargetsForLogout } from './push-installation.ts';
import { rememberSignInGrants } from './step-up.ts';
import { sessionAuthority as currentAuthority, setSessionAuthority } from './session-authority.ts';

type AuthTab = 'login' | 'register';

type AuthUser = {
  _id?: string;
  id?: string;
  username?: string;
  displayName?: string;
  avatarColor?: string;
  /** Varlik durumu — sunucu allowlist'i: online | idle | dnd | offline. */
  status?: string;
  /** Ozel durum (sema: users.statusText / users.statusEmoji). */
  statusText?: string;
  statusEmoji?: string;
  /** Kullanicinin SECTIGI varlik (Ayarlar > Profil): online | idle | dnd | offline (gorunmez). */
  presenceStatus?: string;
  [key: string]: unknown;
};

type AuthPayload = {
  token?: unknown;
  user?: unknown;
  error?: unknown;
  message?: unknown;
  requiresTwoFactor?: unknown;
  tempToken?: unknown;
  code?: unknown;
  /** The minimum age of the installation, with AGE_TOO_YOUNG. */
  minimumAge?: unknown;
  /** Seconds until it is worth trying again. */
  retryAfter?: unknown;
  /** The same from an address that is shut out altogether. */
  remainingSeconds?: unknown;
  requireCaptcha?: unknown;
  requiresEmailVerification?: unknown;
  /** Lets somebody who gave the right password ask for the link again without being signed in. */
  resendToken?: unknown;
  /** P7 B2: one short-lived step-up grant per scope; kept in memory only. */
  stepUp?: unknown;
};

const log = createLogger('AuthCompat');

function el<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function text(id: string): string {
  return el<HTMLInputElement>(id)?.value.trim() ?? '';
}

/** Oturum token'ı — SocketManager.svelte de aynı depolama anahtarlarını kullanır. */
export function readToken(): string | null {
  const token = storedToken();
  // Another tab may have changed to another account: what this page shows and asks is never sent with that one's token.
  return token && isOfAnother(token) ? null : token;
}

function storedToken(): string | null {
  try {
    return localStorage.getItem('token') || localStorage.getItem('bridge_token');
  } catch {
    return null;
  }
}

function isOfAnother(token: string): boolean {
  const shown = currentAuthority() === 'none' ? null : sessionUserId();
  const owner = shown ? tokenAccountId(token) : null;
  return owner !== null && owner !== shown;
}

/** Whose page this is: the account that is shown, or, before anything is shown, the one that is stored. */
export function accountHere(): string | null {
  return sessionUserId() ?? tokenAccountId(storedToken() ?? '');
}

/** Everything of an account goes with the page itself: no store, socket or cache outlives it. */
export const page = {
  startOver(): void {
    document.dispatchEvent(new CustomEvent('bridge:account-left'));
    window.location.replace('/');
  },
};

/** This page is done with its account; the next one starts from nothing, with `token` or at the sign-in screen (accounts.ts). */
export async function leaveAccount(token: string | null): Promise<void> {
  await clearOfflineSession(sessionUserId()).catch(error => log.warn('Offline grant could not be removed', error));
  if (token) writeToken(token); else clearToken();
  page.startOver();
}

/** Another tab signed out or uses another account now. */
function followOtherTabs(): void {
  if (!sessionUserId() || _loggingOut) return;
  const token = storedToken();
  if (!token || isOfAnother(token)) page.startOver();
}

/** The user of the current server-validated or local-only session (session-authority.ts). */
let sessionUser: AuthUser | null = null;

function sessionUserId(): string | null {
  const id = sessionUser?._id ?? sessionUser?.id;
  return typeof id === 'string' && id ? id : null;
}

function recordCurrentOfflineSession(user: AuthUser, token: string): Promise<void> {
  const transition = authTransition;
  const userId = user._id ?? user.id;
  return recordOfflineSession(user, token, undefined, () =>
    isCurrentAuthTransition(transition) && currentAuthority() === 'server'
    && sessionUserId() === userId && readToken() === token);
}

/** Access token'ı mevcut depolama sözleşmesiyle yazar — api-fetch.ts yenileme sonrası kullanır. */
export function saveToken(token: string): void {
  writeToken(token);
  // A refresh inside a server-validated session moves the offline grant to the
  // new token; the grant always names the token stored now.
  if (currentAuthority() === 'server' && sessionUser) {
    void recordCurrentOfflineSession(sessionUser, token).catch(error => log.warn('Offline grant could not be renewed', error));
  }
}

function writeToken(token: string): void {
  try {
    localStorage.setItem('token', token);
    localStorage.setItem('bridge_token', token);
  } catch {
    // Depolama kapalıysa geçerli sayfa oturumu yine çalışabilir.
  }
}

function purgeLegacyRefreshTokens(): void {
  try {
    // Historical builds exposed refresh tokens to JavaScript under these keys.
    // Browser sessions now use only the httpOnly `bridge_refresh` cookie.
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('bridge_refresh_token');
  } catch {
    // Storage may be unavailable (privacy mode / test environment).
  }
}

// One-time migration cleanup for users upgrading from legacy builds.
purgeLegacyRefreshTokens();

function clearToken(): void {
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('bridge_token');
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('bridge_refresh_token');
  } catch {
    // no-op
  }
}

type AuthFlowKind = 'login' | 'register' | 'twoFactor' | 'sso' | 'recovery';

class AuthFlowError extends Error {
  constructor(message: string) { super(message); this.name = 'AuthFlowError'; }
}

/**
 * Authentication responses use endpoint-specific product language instead of
 * reflecting arbitrary backend `error`/`message` bodies into the DOM. This is
 * both safer (no stack/SQL/proxy leakage) and clearer than generic HTTP text.
 */
function authResponseText(response: Response, fallback: string, flow: AuthFlowKind, payload: AuthPayload = {}): string {
  if (payload.code === 'MAIL_PAUSE') return t('auth_mail_pause');
  if (payload.code === 'EMAIL_INVALID') return t('auth_forgot_invalid');
  const refused = problemText(payload.code);
  if (refused) return refused;
  const wait = Number(payload.retryAfter ?? payload.remainingSeconds);
  if ((response.status === 429 || payload.remainingSeconds !== undefined) && wait > 90)
    return t('auth_retry_minutes', undefined, { count: Math.ceil(wait / 60) });
  if (response.status === 429) return t('auth_too_many_attempts', 'Çok fazla deneme yapıldı. Biraz bekleyip tekrar dene.');
  if (response.status >= 500) return t('auth_service_unavailable', 'Kimlik doğrulama hizmeti şu anda kullanılamıyor. Birazdan tekrar dene.');

  if (flow === 'login' && (response.status === 400 || response.status === 401))
    return t('auth_invalid_credentials', 'Kullanıcı adı veya şifre hatalı.');
  if (flow === 'register' && response.status === 409)
    return t('auth_username_taken', 'Bu kullanıcı adı zaten kullanılıyor.');
  if (flow === 'register' && response.status === 400)
    return t('auth_invalid_registration', 'Kayıt bilgileri geçersiz. Kullanıcı adı ve şifreyi kontrol et.');
  if (flow === 'twoFactor' && (response.status === 400 || response.status === 401))
    return t('auth_invalid_code', 'Doğrulama kodu geçersiz veya süresi dolmuş.');
  if (flow === 'sso' && response.status >= 400 && response.status < 500)
    return t('auth_sso_invalid', 'SSO oturumu geçersiz veya süresi dolmuş. Lütfen yeniden giriş yap.');
  return fallback;
}

function authExceptionText(error: unknown, fallback: string): string {
  if (error instanceof AuthFlowError) return error.message;
  // No answer at all: is it this device or the server?
  if (isNetworkFailure(error) || (error as { name?: string } | null)?.name === 'TimeoutError') { void checkConnection(); return unreachableText(); }
  return safeApiErrorMessage(error, fallback, { report: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isUser(value: unknown): value is AuthUser {
  if (!isRecord(value)) return false;
  return [value._id, value.id, value.username]
    .some(identity => typeof identity === 'string' && identity.trim().length > 0);
}

export function showAuthMsg(message: string, type: 'error' | 'success' = 'error'): void {
  const node = el<HTMLElement>('auth-msg');
  if (!node) return;
  atButton()?.before(node);
  node.className = type === 'success' ? 'auth-success' : 'auth-error';
  node.textContent = message;
  node.style.display = '';
}

let pendingTwoFactorToken: string | null = null;
let authTransition = 0;
let sessionRestoreAttempt: { transition: number } | null = null;
let cancelSessionRecovery: (() => void) | null = null;

function clearSessionRecovery(): void {
  cancelSessionRecovery?.();
  cancelSessionRecovery = null;
}

function beginAuthTransition(): number {
  authTransition += 1;
  setSessionAuthority('none');
  clearSessionRecovery();
  sessionRestoreAttempt = null;
  // Cancel the previous session's refresh before a login can replace its
  // HttpOnly cookie, and fence delayed HTTP retries/CSRF results as well.
  document.dispatchEvent(new CustomEvent('bridge:auth-transition'));
  return authTransition;
}

function isCurrentAuthTransition(transition: number): boolean {
  return transition === authTransition;
}

// A failed offline bootstrap is not an identity rejection. Wait for an actual
// foreground/connectivity signal instead of polling indefinitely. Listen only
// while recovery is pending, and keep every attempt in the same auth generation.
function deferSessionRecovery(transition: number): void {
  if (!isCurrentAuthTransition(transition) || !readToken()) return;
  clearSessionRecovery();
  const recover = (): void => {
    if (!isCurrentAuthTransition(transition)) return;
    void restoreSession();
  };
  const onNetwork = (event: Event): void => {
    if ((event as CustomEvent<{ connected?: boolean }>).detail?.connected === true) recover();
  };
  const onResume = (event: Event): void => {
    if ((event as CustomEvent<{ active?: boolean }>).detail?.active === true) recover();
  };
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') recover();
  };
  window.addEventListener('online', recover);
  window.addEventListener('bridge:network', onNetwork);
  window.addEventListener('bridge:appstate', onResume);
  document.addEventListener('visibilitychange', onVisible);
  cancelSessionRecovery = () => {
    window.removeEventListener('online', recover);
    window.removeEventListener('bridge:network', onNetwork);
    window.removeEventListener('bridge:appstate', onResume);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

function setTwoFactorStep(active: boolean): void {
  const credentials = el<HTMLElement>('login-credentials');
  const secondFactor = el<HTMLElement>('twofactor-login-form');
  if (credentials) credentials.style.display = active ? 'none' : '';
  if (secondFactor) secondFactor.style.display = active ? '' : 'none';
  if (active) el<HTMLInputElement>('l-2fa-code')?.focus();
  drawWait();
}

export function cancelTwoFactorLogin(): void {
  beginAuthTransition();
  pendingTwoFactorToken = null;
  const code = el<HTMLInputElement>('l-2fa-code');
  if (code) code.value = '';
  setTwoFactorStep(false);
}

export async function completeTwoFactorLogin(): Promise<void> {
  if (waitOf('complete-2fa')) return;
  const code = text('l-2fa-code');
  if (!pendingTwoFactorToken || !code) {
    showAuthMsg(t('ui_dogrulama_kodunu_girin', 'Doğrulama kodunu girin.'));
    return;
  }
  const tempToken = pendingTwoFactorToken;
  const transition = beginAuthTransition();
  setBusy('#twofactor-login-form .btn-primary', true, t('auth_verify', 'Doğrula'));
  try {
    const { response, payload } = await postAuth('/api/2fa/check', {
      tempToken,
      code,
    });
    if (!isCurrentAuthTransition(transition)) return;
    if (!response.ok) {
      showAuthMsg(authResponseText(response, t('auth_twofactor_failed', 'İki adımlı doğrulama başarısız.'), 'twoFactor', payload));
      return;
    }
    if (typeof payload.token !== 'string' || !isUser(payload.user)) {
      throw new AuthFlowError(t('auth_session_failed', 'Oturum kurulamadı. Lütfen tekrar dene.'));
    }
    pendingTwoFactorToken = null;
    await startApp(payload.token, payload.user, payload.stepUp);
  } catch (error) {
    if (isCurrentAuthTransition(transition)) {
      showAuthMsg(authExceptionText(error, t('auth_twofactor_failed', 'İki adımlı doğrulama başarısız.')));
    }
  } finally {
    setBusy('#twofactor-login-form .btn-primary', false, t('auth_verify', 'Doğrula'));
  }
}

export function switchAuthTab(tab: AuthTab): void {
  cancelTwoFactorLogin();
  document.querySelectorAll<HTMLElement>('.auth-tab').forEach((node, index) => {
    const chosen = (tab === 'login' && index === 0) || (tab === 'register' && index === 1);
    node.classList.toggle('active', chosen);
    node.setAttribute('aria-selected', String(chosen));
    node.tabIndex = chosen ? 0 : -1;
  });
  const loginForm = el<HTMLElement>('login-form');
  const registerForm = el<HTMLElement>('register-form');
  if (loginForm) loginForm.style.display = tab === 'login' ? '' : 'none';
  if (registerForm) registerForm.style.display = tab === 'register' ? '' : 'none';
  hideCaptcha();
  if (tab === 'register') void prepareRegistration();
  const message = el<HTMLElement>('auth-msg');
  if (message) message.style.display = 'none';
  drawWait();
}

// NOT: `label` MUTLAKA cevrilmis metin olmalidir. Bu cagrilar eskiden sabit
// `'Sign In'` / `'Create Account'` gonderiyordu; butonlar `data-i18n` ile
// cevrildigi icin, islem bitince metin INGILIZCEYE geri doniyordu.
function setBusy(selector: string, busy: boolean, label: string): void {
  const button = document.querySelector<HTMLButtonElement>(selector);
  if (!button) return;
  // A button that is disabled loses the keyboard; it gets it back, unless it has gone elsewhere meanwhile.
  if (busy && document.activeElement === button) button.dataset.focused = '';
  button.disabled = busy;
  if (!busy && 'focused' in button.dataset) {
    delete button.dataset.focused;
    if (document.activeElement === document.body) button.focus();
  }
  if (busy) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
  button.textContent = busy
    ? (selector.includes('login') ? t('auth_signing_in', 'Giriş yapılıyor…') : t('auth_creating_account', 'Hesap oluşturuluyor…'))
    : label;
}

/** A server that does not answer for this long is treated like one that is not there. */
const ANSWER_MS = 20_000;

async function postAuth(path: string, body: Record<string, string>): Promise<{ response: Response; payload: AuthPayload }> {
  const response = await fetch(`${getAPI()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    redirect: 'error',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ANSWER_MS),
  });

  let payload: AuthPayload = {};
  try {
    payload = await response.json() as AuthPayload;
  } catch {
    // Sunucu JSON dışı hata döndürürse genel mesaj kullanılacak.
  }
  noteRefusal(path, response, payload);
  return { response, payload };
}

// Kullanici panelinin son cizildigi kullanici ve canli soket durumu (U-04). `null`: henuz
// bilinmiyor (oturum acilisi) — o anda secilen durum gosterilir, soket bagi gelince kesinlesir.
let panelUser: AuthUser | null = null;
let panelSocketLive: boolean | null = null;
if (typeof document !== 'undefined') {
  const redraw = (live: boolean) => () => {
    panelSocketLive = live;
    if (panelUser) updateUserPanel(panelUser);
  };
  document.addEventListener('bridge:socket-ready', redraw(true));
  document.addEventListener('bridge:socket-reconnected', redraw(true));
  document.addEventListener('bridge:socket-disconnected', redraw(false));
}

export function updateUserPanel(user: AuthUser): void {
  const name = typeof user.displayName === 'string' && user.displayName
    ? user.displayName
    : typeof user.username === 'string' ? user.username : t('ui_bridge_user');

  const avatar = el<HTMLElement>('my-avatar');
  const username = el<HTMLElement>('my-username');

  if (avatar) {
    avatar.textContent = name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase() ?? '').join('') || 'B';
    if (typeof user.avatarColor === 'string' && user.avatarColor) {
      // Arka plan kullanıcı seçimidir; metin rengi CSS'te sabit beyazdı ve
      // açık renklerde WCAG 1.4.3'ü ihlal ediyordu (ölçüldü: #00aff4 üzerinde
      // 2.48:1). Okunabilir mürekkep arka planın parlaklığından hesaplanır.
      avatar.style.background = user.avatarColor;
      avatar.style.color = readableTextOn(user.avatarColor);
    }
  }
  // ── FAZ K1 — DOCK VARLIK DURUMU ARTIK GERCEK ──────────────────────────────
  // BULUNAN KUSUR: kabuk `#my-status-dot`u sabit `online` sinifiyla ve
  // `#my-tag`i sabit "Online" metniyle basiyordu; HICBIR kod bunlari
  // guncellemiyordu (canli olcum: /api/me `status:"offline"` donerken dock
  // yesil nokta + "Online" gosteriyordu). Kullaniciya kendi durumu hakkinda
  // YANLIS bilgi veriliyordu.
  //
  // Artik tek kaynak sunucudan gelen kullanicidir. Ozel durum metni varsa
  // (statusEmoji/statusText — sema: users.statusText/statusEmoji) ikinci
  // satirda o gosterilir; yoksa gercek varlik etiketi yazilir.
  const PRESENCE_LABEL: Record<string, string> = {
    online:  t('presence_online', 'Çevrimiçi'),
    idle:    t('presence_idle', 'Boşta'),
    dnd:     t('presence_dnd', 'Rahatsız etmeyin'),
    offline: t('presence_offline', 'Çevrimdışı'),
  };
  // Final21 UX (U-04): `user.status` bir HTTP YANITININ ANLIK GÖRÜNTÜSÜDÜR. Sunucu oluşturma
  // soketi kısa süreliğine kapatıp açıyor; aradaki `/api/me` yanıtı `status: offline` döndü
  // ve panel, üye listesi kullanıcıyı çevrimiçi gösterirken, yeniden yüklemeye dek
  // "Çevrimdışı" kaldı (ölçüldü: tools/ux/probe-self-presence.cjs). Panel artık canlı
  // bağlantıya bağlıdır: bağlıyken kullanıcının SEÇTİĞİ durum (presenceStatus), bağlantı
  // yokken çevrimdışı. Seçim yoksa (eski yanıt) anlık görüntüye düşülür.
  panelUser = user;
  const chosen = typeof user.presenceStatus === 'string' && user.presenceStatus in PRESENCE_LABEL
    ? user.presenceStatus
    : typeof user.status === 'string' && user.status in PRESENCE_LABEL ? user.status : 'offline';
  const status = panelSocketLive === false ? 'offline' : chosen;

  const dot = el<HTMLElement>('my-status-dot');
  if (dot) {
    dot.classList.remove('online', 'idle', 'dnd', 'offline');
    dot.classList.add(status);
    dot.dataset.status = status;
  }

  const tag = el<HTMLElement>('my-tag');
  if (tag) {
    const emoji = typeof user.statusEmoji === 'string' ? user.statusEmoji.trim() : '';
    const text  = typeof user.statusText  === 'string' ? user.statusText.trim()  : '';
    const custom = [emoji, text].filter(Boolean).join(' ');
    const label = PRESENCE_LABEL[status]!;
    tag.textContent = custom || label;
    // Ozel durum gosteriliyorsa gercek varlik yine de erisilebilir kalmali.
    tag.title = custom ? `${custom} — ${label}` : label;
  }

  if (username) {
    username.textContent = name;
    // CANLI OLCUM (1366/1536/1920 hepsinde ayni): kimlik sutununa yalnizca
    // ~48px kaliyor (avatar + dort kontrol 255px'lik paneli paylasiyor), oysa
    // ornek ad 121px istiyor. Ad ellipsis ile kesiliyor ve TAM HALI HICBIR
    // YERDE GORULEMIYORDU. Duzen riski almadan adi geri kazandirmak icin
    // yerel baslik (tooltip) verilir.
    username.title = name;
  }
}

export async function startApp(token: string, user: AuthUser, stepUp?: unknown): Promise<void> {
  if (!token || !isUser(user)) throw new Error('Geçersiz oturum yanıtı.');

  // P7 B2: a fresh sign-in is a fresh proof — its step-up grants are held in
  // memory for their short lifetime. A restored session (page reload) carries
  // none, and any grant of an earlier session is dropped either way.
  // Any successfully validated session supersedes pending restore/login work.
  const previousUserId = sessionUserId();
  beginAuthTransition();
  rememberSignInGrants(stepUp);
  // Yeni oturum: bir sonraki gerçek süre dolumu yine temiz bir çıkış yapabilsin.
  _loggingOut = false;

  saveToken(token);
  updateUserPanel(user);

  (globalThis as Record<string, unknown>).currentUser = user;
  (globalThis as Record<string, unknown>).me = user;

  // Faz 8.2: AppState tek durum sahibidir ama `setMe` HİÇ çağrılmıyordu —
  // `getMe()` production'da her zaman null dönüyordu. Kullanıcı bazlı taslak
  // izolasyonu (ve onboarding anahtarı) doğru kimliği buradan alır.
  BridgeRegistry.call('setMe', user);

  // Server authority: from now on this device may reopen this account's local
  // history offline (owner decision on #497). Another account's grant goes.
  setSessionAuthority('server');
  sessionUser = user;
  const userId = sessionUserId();
  if (previousUserId && previousUserId !== userId) void clearOfflineSession(previousUserId);
  void recordCurrentOfflineSession(user, readToken() ?? token)
    .catch(error => log.warn('Offline grant could not be stored', error));

  const authScreen = el<HTMLElement>('auth-screen');
  const app = el<HTMLElement>('app');
  if (authScreen) authScreen.style.display = 'none';
  if (app) app.style.display = 'flex';

  // Nobody who signs out here later may leave a password or a name to the next person.
  document.querySelectorAll<HTMLInputElement>('#auth-screen input').forEach((input) => { input.value = ''; });
  document.dispatchEvent(new CustomEvent('bridge:auth-success', { detail: user }));
}

/**
 * Offline reload: shows the signed-in shell for an account whose offline grant
 * this device verified, with no server authority. Components read their
 * encrypted local snapshots (`bridge:auth-local`); the socket is not started,
 * no step-up grants exist and api-fetch.ts sends nothing but the /api/me
 * check. restoreSession keeps waiting for the network and then either enters
 * the normal startApp path or ends the session.
 */
function startLocalApp(offlineUser: OfflineUser): void {
  const user: AuthUser = { ...offlineUser };
  setSessionAuthority('local');
  sessionUser = user;
  _loggingOut = false;
  updateUserPanel(user);
  (globalThis as Record<string, unknown>).currentUser = user;
  (globalThis as Record<string, unknown>).me = user;
  BridgeRegistry.call('setMe', user);

  const authScreen = el<HTMLElement>('auth-screen');
  const app = el<HTMLElement>('app');
  if (authScreen) authScreen.style.display = 'none';
  if (app) app.style.display = 'flex';

  document.dispatchEvent(new CustomEvent('bridge:auth-local', { detail: user }));
}

/** Server unreachable: open the account's local history if this device holds a valid offline grant. */
async function enterLocalSession(token: string, transition: number): Promise<void> {
  if (currentAuthority() !== 'none') return;
  const result = await unlockOfflineSession(token).catch(() => ({ ok: false as const, reason: 'corrupt' as const }));
  if (!isCurrentAuthTransition(transition) || currentAuthority() !== 'none' || readToken() !== token) return;
  if (!result.ok) {
    log.info('Offline session unavailable', { reason: result.reason });
    return;
  }
  startLocalApp(result.user);
}

export async function login(): Promise<void> {
  if (waitOf('login')) return;
  const username = text('l-username');
  const password = el<HTMLInputElement>('l-password')?.value ?? '';
  if (!username || !password) {
    showAuthMsg(t('adm_all_required'));
    return;
  }

  const transition = beginAuthTransition();
  setBusy('#login-form .btn-primary', true, t('sign_in'));
  try {
    const { response, payload } = await postAuth('/api/login', { username, password, ...solved() });
    if (!isCurrentAuthTransition(transition)) return;
    if (response.status === 202 && payload.requiresTwoFactor === true && typeof payload.tempToken === 'string') {
      pendingTwoFactorToken = payload.tempToken;
      setTwoFactorStep(true);
      showAuthMsg(t('auth_enter_2fa_or_backup', 'Doğrulama uygulamanızdaki kodu veya yedek kodu girin.'), 'success');
      return;
    }
    if (response.status === 403 && payload.error === 'EMAIL_NOT_VERIFIED') {
      askToVerify('', payload.resendToken);
      return;
    }
    if (payload.requireCaptcha === true || (!response.ok && captchaToken())) {
      const drawn = await showCaptcha(atButton());
      if (payload.requireCaptcha === true) {
        showAuthMsg(drawn ? t('auth_captcha_needed') : t('auth_captcha_unavailable'));
        return;
      }
    }
    if (!response.ok) {
      showAuthMsg(authResponseText(response, t('auth_login_failed', 'Giriş başarısız.'), 'login', payload));
      // Both, always: which of them was wrong is not told.
      if (response.status === 400 || response.status === 401) for (const id of ['l-username', 'l-password']) el(id)?.setAttribute('aria-invalid', 'true');
      return;
    }
    if (typeof payload.token !== 'string' || !isUser(payload.user)) {
      throw new AuthFlowError(t('auth_session_failed', 'Oturum kurulamadı. Lütfen tekrar dene.'));
    }
    await startApp(payload.token, payload.user, payload.stepUp);
  } catch (error) {
    if (isCurrentAuthTransition(transition)) {
      showAuthMsg(authExceptionText(error, t('auth_connection_failed', 'Sunucuya bağlanılamadı. İnternet bağlantını kontrol edip tekrar dene.')));
    }
  } finally {
    setBusy('#login-form .btn-primary', false, t('sign_in'));
  }
}

/** Anahtarlar LİTERAL kalır: i18n kullanım kapısı her anahtarın kaynakta görünmesini ister. */
function problemText(problem: unknown): string | null {
  switch (problem) {
    case 'username_length':  return t('auth_err_username_length');
    case 'username_chars':   return t('auth_err_username_chars');
    case 'PASSWORD_SHORT':   return t('auth_err_password_short');
    case 'PASSWORD_LONG':    return t('auth_err_password_long');
    case 'PASSWORD_COMMON':  return t('auth_err_password_common');
    case 'PASSWORD_IS_NAME': return t('auth_err_password_is_name');
    case 'PASSWORD_LEAKED':  return t('auth_err_password_leaked');
    default: return null;
  }
}

/** What is wrong, said once, and the field it is about. */
function complain(message: string, ...fields: string[]): void {
  showAuthMsg(message);
  for (const id of fields) el(id)?.setAttribute('aria-invalid', 'true');
  if (fields[0]) el<HTMLInputElement>(fields[0])?.focus();
}

const solved = (): Record<string, string> => {
  const token = captchaToken();
  return token ? { captchaToken: token } : {};
};

/** What this server asks of a new account; drawn when the form is opened. */
async function prepareRegistration(): Promise<void> {
  const rules = await signUpRules();
  const form = el<HTMLElement>('register-form');
  if (!rules || !form || form.style.display === 'none') return;
  drawTerms(rules);
  const hint = el<HTMLElement>('r-email-hint');
  if (rules.emailRequired && hint) { hint.dataset.i18n = 'auth_email_needed'; hint.textContent = t('auth_email_needed'); }
  el('r-email')?.toggleAttribute('required', rules.emailRequired);
  if (rules.enabled) await showCaptcha(form.querySelector('.btn-primary'));
}

// ── An address that has to be verified first ────────────────────────────────
let resendTicket: string | null = null;

function askToVerify(email: string, ticket: unknown): void {
  resendTicket = typeof ticket === 'string' && ticket ? ticket : null;
  setRecoveryView('verify');
  const words = el<HTMLElement>('verify-text');
  if (words) words.textContent = email ? t('auth_check_mail_text', undefined, { email }) : t('auth_unverified');
  const again = document.querySelector<HTMLElement>('[data-auth-action="verify-resend"]');
  if (again) again.hidden = !resendTicket;
}

export async function resendVerification(): Promise<void> {
  if (waitOf('verify-resend')) return;
  const button = document.querySelector<HTMLButtonElement>('[data-auth-action="verify-resend"]');
  if (!resendTicket || !button || button.disabled) return;
  button.disabled = true;
  try {
    const { response, payload } = await postAuth('/api/email/resend', { resendToken: resendTicket });
    if (response.ok) showAuthMsg(t('tfa_mail_sent', 'Doğrulama e-postası gönderildi'), 'success');
    else showAuthMsg(authResponseText(response, t('auth_service_unavailable'), 'recovery', payload));
  } catch (error) {
    showAuthMsg(authExceptionText(error, t('auth_service_unavailable')));
  } finally {
    button.disabled = false;
  }
}

export async function register(): Promise<void> {
  if (waitOf('register')) return;
  const username = text('r-username');
  const displayName = text('r-displayname');
  const email = text('r-email');
  const password = el<HTMLInputElement>('r-password')?.value ?? '';
  const birthDate = el<HTMLInputElement>('r-birthdate')?.value ?? '';
  if (!username || !password) {
    complain(t('adm_all_required'), username ? 'r-password' : 'r-username');
    return;
  }
  // Sunucunun kuralları istek atılmadan denetlenir ve HANGİ kuralın ihlal edildiği
  // söylenir. Eskiden form "min. 6" diyor, sunucu 8'in altını reddediyordu ve kişi yalnız
  // "Kayıt bilgileri geçersiz" görüyordu (Final21 Faz 18, canlı doğrulandı).
  const problem = registrationProblem(username, password);
  if (problem) {
    complain(problemText(problem) ?? '', problem.startsWith('username') ? 'r-username' : 'r-password');
    return;
  }
  // The age policy: a date of birth is asked for and is not kept (server/lib/ageAssurance.ts).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
    complain(t('auth_birth_required', 'Enter your date of birth.'), 'r-birthdate');
    return;
  }
  const required = el<HTMLInputElement>('r-email')?.required === true;
  if ((email || required) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    complain(t('auth_forgot_invalid', 'Geçerli bir e-posta adresi gir.'), 'r-email');
    return;
  }
  const rules = knownSignUpRules();
  if (rules?.enabled && !captchaToken()) {
    const there = el<HTMLElement>('captcha-widget-wrap')?.hidden === false || await showCaptcha(atButton());
    showAuthMsg(there ? t('auth_captcha_needed') : t('auth_captcha_unavailable'));
    return;
  }

  const transition = beginAuthTransition();
  setBusy('#register-form .btn-primary', true, t('create_account'));
  try {
    const { response, payload } = await postAuth('/api/register', { username, password, displayName, birthDate, ...(email ? { email } : {}), ...solved() });
    if (!isCurrentAuthTransition(transition)) return;
    if (!response.ok) {
      if (rules?.enabled) await showCaptcha(atButton());
      const why = authResponseText(response, t('auth_register_failed', 'Kayıt oluşturulamadı.'), 'register', payload);
      if (payload.code === 'AGE_TOO_YOUNG') {
        const age = typeof payload.minimumAge === 'number' ? payload.minimumAge : 13;
        complain(t('auth_age_too_young', 'Bridge is for people aged {age} and over.', { age }), 'r-birthdate');
      } else if (payload.code === 'AGE_INVALID') complain(t('auth_birth_required', 'Enter your date of birth.'), 'r-birthdate');
      else if (response.status === 409) complain(why, 'r-username');
      else if (payload.code === 'PASSWORD_LEAKED') { noteLeaked(password); drawStrength(); complain(why, 'r-password'); }
      else showAuthMsg(why);
      return;
    }
    if (payload.requiresEmailVerification === true) {
      const secret = el<HTMLInputElement>('r-password');
      if (secret) secret.value = '';
      switchAuthTab('login');
      askToVerify(email, payload.resendToken);
      return;
    }
    if (typeof payload.token !== 'string' || !isUser(payload.user)) {
      throw new AuthFlowError(t('auth_session_failed', 'Oturum kurulamadı. Lütfen tekrar dene.'));
    }
    await startApp(payload.token, payload.user, payload.stepUp);
  } catch (error) {
    if (isCurrentAuthTransition(transition)) {
      showAuthMsg(authExceptionText(error, t('auth_connection_failed', 'Sunucuya bağlanılamadı. İnternet bağlantını kontrol edip tekrar dene.')));
    }
  } finally {
    setBusy('#register-form .btn-primary', false, t('create_account'));
  }
}

// ── ÇIKIŞ İDEMPOTANLIĞI — TEK OTURUM, TEK GEÇİŞ ─────────────────────────────
// CANLI GÖZLEM (denetim): oturum süresi dolduğunda konsol bir HATA FIRTINASI
// üretiyordu — "çıkış yapılıyor" ~10 kez, kanal listesi mount hatası ~8 kez.
// KÖK NEDEN: `api-fetch.ts` içindeki `refreshAccessToken()` tek-uçuşlu (doğru),
// ama refresh başarısız olunca UÇUŞTAKİ HER 401 çağıranı ayrı ayrı `logout()`
// çağırıyor. `logout()` idempotent değildi: her çağrı bir `POST /api/logout`,
// bir `bridge:auth-logout` olayı (dinleyicilerde ardışık temizlik), DOM takası
// ve `switchAuthTab` yürütüyordu. N eşzamanlı 401 → N tam çıkış → fırtına.
// Çözüm: çıkış tek seferliktir. Bayrak yeni oturum kurulunca (`startApp`)
// sıfırlanır; böylece sonraki gerçek bir süre dolumu yine temiz çalışır.
let _loggingOut = false;

/** Test/kurtarma için görünür sıfırlama (yalnızca `startApp` çağırır). */
export function resetLogoutGuard(): void { _loggingOut = false; }

export function logout(): void {
  // Aynı oturum için ikinci ve sonraki çağrılar sessizce yok sayılır.
  if (_loggingOut) return;
  _loggingOut = true;
  // Çıkıştan sonra gelen soket olayı önceki kullanıcıyı panele yeniden çizmesin (U-04).
  panelUser = null;
  panelSocketLive = null;

  // An explicit logout (or a 401/403 that ended the session) removes this
  // device's offline grant: the next offline cold start shows sign-in.
  const endedUserId = sessionUserId() ?? tokenAccountId(readToken() ?? '');
  sessionUser = null;
  void clearOfflineSession(endedUserId);

  beginAuthTransition();
  // ══════════════════════════════════════════════════════════════════════
  // P4 — ÇIKIŞ OTURUMU GERÇEKTEN BİTİRİR
  // ══════════════════════════════════════════════════════════════════════
  // Yenileme çerezi `/api/refresh` yoluna kapsamlıdır; tarayıcı onu
  // `/api/logout`a HİÇ göndermez. O uç 307 ile `/api/refresh/logout`a
  // yönlendirir; ama bu istek `redirect: 'error'` taşıdığı için yönlendirme
  // izlenmiyordu (servis çalışanı altında 503 "çevrimdışı" dönüyordu).
  // ÖLÇÜLDÜ (gerçek Chromium): çıkıştan sonra `/api/refresh` → 200 — oturum
  // yaşıyordu. İstek artık doğrudan kapsamlı uca gider. Gövde, bu kurulumun
  // push hedeflerini adlandırır; sunucu yalnızca oturumun KENDİ kullanıcısına
  // ait olanları siler (bkz. server/routes/auth.ts endPushForInstallation).
  const sent = fetch(`${getAPI()}/api/refresh/logout`, {
    method: 'POST', credentials: 'include', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ push: pushTargetsForLogout(), ...(endedUserId ? { account: endedUserId } : {}) }),
  }).catch(() => {});
  clearToken();

  // Faz 8.2: oturum kimliği bırakılır ve çıkış duyurulur. Öncesinde hiçbir
  // olay yayınlanmıyordu; taslak gibi kullanıcıya özel görünür durumlar
  // ekranda kalıp bir sonraki kullanıcıya sızabiliyordu.
  (globalThis as Record<string, unknown>).currentUser = null;
  (globalThis as Record<string, unknown>).me = null;
  BridgeRegistry.call('setMe', null);

  const app = el<HTMLElement>('app');
  const authScreen = el<HTMLElement>('auth-screen');
  if (app) app.style.display = 'none';
  if (authScreen) authScreen.style.display = '';

  switchAuthTab('login');
  document.dispatchEvent(new CustomEvent('bridge:auth-logout', { detail: { account: endedUserId } }));
  void Promise.resolve(sent).then(offerAccounts);
}

/** Accounts that wait in this browser can go on from the sign-in screen. Nothing is asked where there never was a second one. */
async function offerAccounts(): Promise<void> {
  try { if (!localStorage.getItem(ACCOUNTS_KEY)) return; } catch { return; }
  const { offerWaiting } = await import('./accounts.ts');
  await offerWaiting(() => currentAuthority() === 'none' && !storedToken());
}

async function restoreSession(): Promise<void> {
  const token = readToken();
  if (!token || sessionRestoreAttempt) return;
  const transition = authTransition;
  const attempt = { transition };
  sessionRestoreAttempt = attempt;
  clearSessionRecovery();

  try {
    // Faz 7: ham fetch yerine apiFetch — access token süresi dolmuşsa (15 dk)
    // refresh cookie'si ile yenileyip isteği bir kez tekrarlar. Eskiden 401
    // alınca token siliniyordu ve kullanıcı geçerli oturumu varken giriş
    // ekranına düşüyordu. Dinamik import: api-fetch.ts bu modülü import ettiği
    // için statik import döngü yaratırdı.
    const { apiFetch } = await import('./api-fetch.ts');
    let response = await apiFetch(`${getAPI()}/api/me`, { redirect: 'error' });
    if (!isCurrentAuthTransition(transition)) return;

    // ══════════════════════════════════════════════════════════════════════
    // KAPATILAN GERÇEK KUSUR — GEÇİCİ HATA "ÇIKIŞ YAPILMIŞ" GİBİ GÖRÜNÜYORDU
    // ══════════════════════════════════════════════════════════════════════
    // Burada koşulsuz `if (!response.ok) return;` vardı. `return` demek
    // `startApp` HİÇ çağrılmaz demektir; kullanıcı GEÇERLİ bir token'ı varken
    // giriş ekranında kalır.
    //
    // 401/403 için bu doğrudur — `apiFetch` zaten `logout()` çağırmıştır.
    // Ama 429 (hız sınırı) ve 5xx GEÇİCİDİR ve oturumun bittiği anlamına
    // GELMEZ. Kullanıcı yalnızca beklemelidir.
    //
    // ÖLÇÜLDÜ (gerçek tarayıcı): açılışta `/api/servers`, `/api/dm` ve
    // `/api/rtc/ice-config` 429 döndüğünde sayfa "Giriş Yap / Hesap Oluştur"
    // ekranını gösterdi; `#app` `display:none` kaldı ve `localStorage`da
    // geçerli token DURUYORDU.
    //
    // Bu, daha önce `EmptyServerStart` içinde kapatılan kusurla AYNI sınıftır:
    // başarısız bir istek, olumsuz bir GERÇEK sanılıyordu.
    const TRANSIENT_RETRIES = 3;
    // No network (the service worker's offline answer): retrying cannot help.
    const unreachable = isNetworkFailure(response);
    for (let attempt = 0; attempt < TRANSIENT_RETRIES && !response.ok && !unreachable; attempt++) {
      const transient = response.status === 429 || response.status >= 500;
      if (!transient) break;
      // Hız sınırı penceresine saygı: artan bekleme.
      const waitMs = 1_000 * Math.pow(2, attempt);
      log.warn(`Oturum doğrulaması geçici olarak başarısız (${response.status}) — `
        + `${waitMs} ms sonra yeniden denenecek`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      if (!isCurrentAuthTransition(transition)) return;
      response = await apiFetch(`${getAPI()}/api/me`, { redirect: 'error' });
      if (!isCurrentAuthTransition(transition)) return;
    }

    // Yenileme de başarısızsa apiFetch zaten logout() çağırmıştır.
    if (!response.ok) {
      if (unreachable || isNetworkFailure(response) || response.status === 429 || response.status >= 500) {
        // The server was not reached or could not answer: this is not an
        // identity rejection. A device holding a valid offline grant opens the
        // account's local history meanwhile (P7, owner decision on #497).
        await enterLocalSession(token, transition);
        if (isCurrentAuthTransition(transition)) deferSessionRecovery(transition);
      } else if (response.status === 401 || response.status === 403 || response.status === 404) {
        // An explicit refusal (or an account that no longer exists) ends any
        // local-only session and its offline grant.
        void clearOfflineSession(tokenAccountId(token));
        if (currentAuthority() === 'local') logout();
      }
      return;
    }

    const payload = await response.json() as unknown;
    const user = isRecord(payload) && isUser(payload.user)
      ? (payload as { user: AuthUser }).user
      : payload;

    // Yenileme olduysa depodaki token güncellenmiştir.
    if (isUser(user) && isCurrentAuthTransition(transition)) {
      await startApp(readToken() ?? token, user);
    }
  } catch (error) {
    if (!isCurrentAuthTransition(transition)) return;
    log.warn('Oturum geri yüklenemedi', error);
    if (isNetworkFailure(error)) await enterLocalSession(token, transition);
    if (isCurrentAuthTransition(transition)) deferSessionRecovery(transition);
  } finally {
    if (sessionRestoreAttempt === attempt) sessionRestoreAttempt = null;
  }
}

/**
 * Completes the one-time server-side SSO handoff.
 *
 * Provider callbacks deliberately put no bearer token in the URL. The
 * short-lived HttpOnly handoff cookie is consumed by exactly one POST, then we
 * resolve `/api/me` with the returned access token and enter the same
 * `startApp` path used by password, 2FA and passkey login.
 *
 * @returns true when this document is the callback route (success or handled
 * failure), false on every ordinary application route.
 */
export async function consumeSsoSessionHandoff(): Promise<boolean> {
  const callbackPath = window.location.pathname.replace(/\/+$/, '') || '/';
  if (callbackPath !== '/sso-callback') return false;
  const transition = beginAuthTransition();

  try {
    // This endpoint is single-use. In particular, never auto-retry a 401: the
    // server consumes invalid/replayed handoffs on the first POST as well.
    const response = await fetch(`${getAPI()}/api/sso/session`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      credentials: 'include',
      redirect: 'error',
    });
    if (!isCurrentAuthTransition(transition)) return true;
    let payload: AuthPayload = {};
    try { payload = await response.json() as AuthPayload; } catch { /* generic error below */ }

    if (!response.ok) {
      showAuthMsg(authResponseText(response, t('auth_sso_complete_failed', 'SSO oturumu tamamlanamadı. Lütfen yeniden deneyin.'), 'sso'));
      return true;
    }
    if (typeof payload.token !== 'string' || !payload.token) {
      throw new AuthFlowError(t('auth_sso_session_failed', 'SSO oturumu kurulamadı. Lütfen yeniden giriş yap.'));
    }

    const token = payload.token;
    const meResponse = await fetch(`${getAPI()}/api/me`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      credentials: 'include',
      redirect: 'error',
    });
    if (!isCurrentAuthTransition(transition)) return true;

    let mePayload: unknown = null;
    try { mePayload = await meResponse.json() as unknown; } catch { /* validated below */ }
    if (!meResponse.ok) {
      throw new ApiResponseError(meResponse);
    }
    const user = isRecord(mePayload) && isUser(mePayload.user)
      ? (mePayload as { user: AuthUser }).user
      : mePayload;
    if (!isUser(user)) {
      throw new AuthFlowError(t('auth_sso_user_unverified', 'SSO kullanıcı oturumu doğrulanamadı.'));
    }

    if (!isCurrentAuthTransition(transition)) return true;
    await startApp(token, user, payload.stepUp);
    return true;
  } catch (error) {
    showAuthMsg(authExceptionText(error, t('auth_sso_complete_failed_short', 'SSO oturumu tamamlanamadı.')));
    return true;
  } finally {
    // The handoff is consumed even on failure. Remove the callback path so a
    // reload does not present a stale/replay-looking URL or repeat the POST.
    window.history.replaceState(null, '', '/');
  }
}


// ── Final21 UX (U-01): hesap kurtarma ─────────────────────────────────────────
// Sunucuda şifre sıfırlama vardı (`/api/email/forgot`, `/api/email/reset-password`) ama
// istemcide HİÇBİR giriş noktası yoktu: girişte "şifremi unuttum" yoktu, e-postadaki
// `/reset-password?token=…` bağlantısı API 404 JSON'una düşüyordu ve kullanıcının e-posta
// ekleyebileceği bir yer de yoktu. Şifresini unutan herkes hesabını KAYBEDİYORDU.
type RecoveryView = 'none' | 'forgot' | 'reset' | 'verify' | 'pair';
let resetToken: string | null = null;

function setRecoveryView(view: RecoveryView): void {
  const show = (id: string, visible: boolean) => { const node = el<HTMLElement>(id); if (node) node.style.display = visible ? '' : 'none'; };
  show('login-credentials', view === 'none');
  show('forgot-form', view === 'forgot');
  show('reset-form', view === 'reset');
  show('verify-form', view === 'verify');
  show('pair-form', view === 'pair');
  el<HTMLElement>('auth-screen')?.setAttribute('data-view', view);
  if (view !== 'pair') stopPairing();
  hideCaptcha();
  const tabs = document.querySelector<HTMLElement>('.auth-tabs');
  if (tabs) tabs.style.display = view === 'none' ? '' : 'none';
  const message = el<HTMLElement>('auth-msg');
  if (message) message.style.display = 'none';
  drawWait();
  const focusId = view === 'forgot' ? 'f-email' : view === 'reset' ? 'rp-password' : view === 'verify' ? 'verify-title' : view === 'pair' ? 'pair-title' : 'l-username';
  el<HTMLInputElement>(focusId)?.focus();
}

export function openForgotPassword(): void {
  switchAuthTab('login');
  setRecoveryView('forgot');
}

/** A session that another device has allowed; from here on it is a sign-in like any other. */
function openPairing(): void {
  setRecoveryView('pair');
  void startPairing(async ({ token, user }) => {
    if (typeof token !== 'string' || !isUser(user)) { showAuthMsg(t('auth_service_unavailable')); return; }
    setRecoveryView('none');
    await startApp(token, user);
  });
}

function leaveRecovery(): void {
  if (resetToken || window.location.pathname === '/reset-password') {
    resetToken = null;
    window.history.replaceState(null, '', '/');
  }
  setRecoveryView('none');
}

export async function sendResetLink(): Promise<void> {
  if (waitOf('forgot-send')) return;
  const email = text('f-email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showAuthMsg(t('auth_forgot_invalid', 'Geçerli bir e-posta adresi gir.'));
    return;
  }
  const button = document.querySelector<HTMLButtonElement>('#forgot-form .btn-primary');
  if (button) button.disabled = true;
  try {
    const { response, payload } = await postAuth('/api/email/forgot', { email });
    // Sunucu yanıtı adres kayıtlı olsa da olmasa da AYNIDIR (hesap var mı sızdırılmaz);
    // kullanıcıya da aynı, dürüst mesaj gösterilir.
    if (!response.ok) { showAuthMsg(authResponseText(response, t('auth_service_unavailable', 'Kimlik doğrulama hizmeti şu anda kullanılamıyor. Birazdan tekrar dene.'), 'recovery', payload)); return; }
    showAuthMsg(t('auth_forgot_sent', 'Bu adres doğrulanmış bir hesaba aitse sıfırlama bağlantısı gönderildi (1 saat geçerli). Kurtarma e-postası eklemediysen bu Bridge sunucusunun yöneticisine başvur.'), 'success');
  } catch (error) {
    showAuthMsg(authExceptionText(error, t('auth_service_unavailable', 'Kimlik doğrulama hizmeti şu anda kullanılamıyor. Birazdan tekrar dene.')));
  } finally {
    if (button) button.disabled = false;
  }
}

export async function saveNewPassword(): Promise<void> {
  if (waitOf('reset-save')) return;
  const password = el<HTMLInputElement>('rp-password')?.value ?? '';
  const problem = passwordProblem(password);
  if (problem) { complain(problemText(problem) ?? '', 'rp-password'); return; }
  if (!resetToken) {
    showAuthMsg(t('auth_reset_invalid', 'Bu bağlantı geçersiz ya da süresi dolmuş. Yeni bir sıfırlama bağlantısı iste.'));
    return;
  }
  const button = document.querySelector<HTMLButtonElement>('#reset-form .btn-primary');
  if (button) button.disabled = true;
  try {
    const { response, payload } = await postAuth('/api/email/reset-password', { token: resetToken, newPassword: password });
    if (!response.ok) {
      if (payload.code === 'PASSWORD_LEAKED') { noteLeaked(password); drawStrength(); }
      showAuthMsg(problemText(payload.code) ?? (response.status === 400
        ? t('auth_reset_invalid', 'Bu bağlantı geçersiz ya da süresi dolmuş. Yeni bir sıfırlama bağlantısı iste.')
        : authResponseText(response, t('auth_service_unavailable', 'Kimlik doğrulama hizmeti şu anda kullanılamıyor. Birazdan tekrar dene.'), 'recovery', payload)));
      return;
    }
    const input = el<HTMLInputElement>('rp-password');
    if (input) input.value = '';
    drawStrength();
    leaveRecovery();
    showAuthMsg(t('auth_reset_done', 'Şifren güncellendi. Yeni şifrenle giriş yap.'), 'success');
  } catch (error) {
    showAuthMsg(authExceptionText(error, t('auth_service_unavailable', 'Kimlik doğrulama hizmeti şu anda kullanılamıyor. Birazdan tekrar dene.')));
  } finally {
    if (button) button.disabled = false;
  }
}

/** E-postadaki sıfırlama bağlantısı: oturum geri yüklenmez, sıfırlama formu açılır. */
function consumeResetLink(): boolean {
  if (window.location.pathname !== '/reset-password') return false;
  const token = new URLSearchParams(window.location.search).get('token');
  // Jeton adres çubuğunda kalmasın (geçmiş, ekran paylaşımı); bellekte tutulur.
  window.history.replaceState(null, '', '/reset-password');
  resetToken = token && token.length <= 256 ? token : null;
  setRecoveryView('reset');
  if (!resetToken) showAuthMsg(t('auth_reset_invalid', 'Bu bağlantı geçersiz ya da süresi dolmuş. Yeni bir sıfırlama bağlantısı iste.'));
  return true;
}

/**
 * What an address can ask for: `?email=verified|expired` comes from the link in a mail, `?auth=register|forgot` from
 * the desktop app, which leaves both to the browser. The form opens only for somebody who is not signed in.
 */
function consumeAddress(): void {
  const params = new URLSearchParams(window.location.search);
  const [email, form] = [params.get('email'), params.get('auth')];
  if (!email && !form) return;
  params.delete('email');
  params.delete('auth');
  const rest = params.toString();
  window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));
  const out = currentAuthority() === 'none';
  if (out && form === 'register') switchAuthTab('register');
  if (out && form === 'forgot') openForgotPassword();
  if (email !== 'verified' && email !== 'expired') return;
  const message = email === 'verified' ? t('email_verified_toast', 'E-posta adresin doğrulandı.') : t('email_link_expired');
  if (!out && BridgeRegistry.has('toast')) BridgeRegistry.call('toast', message, email === 'verified' ? 'success' : 'error');
  else showAuthMsg(message, email === 'verified' ? 'success' : 'error');
}

let authShellEventsBound = false;

function bindAuthShellEvents(): void {
  if (authShellEventsBound) return;
  authShellEventsBound = true;

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-auth-action],[data-auth-tab]') : null;
    if (!target) return;
    const tab = target.dataset.authTab;
    if (tab === 'login' || tab === 'register') { switchAuthTab(tab); return; }
    switch (target.dataset.authAction) {
      case 'login': void login(); break;
      case 'complete-2fa': void completeTwoFactorLogin(); break;
      case 'cancel-2fa': cancelTwoFactorLogin(); break;
      case 'register': void register(); break;
      case 'forgot': openForgotPassword(); break;
      case 'forgot-send': void sendResetLink(); break;
      case 'reset-save': void saveNewPassword(); break;
      case 'recovery-back': leaveRecovery(); break;
      case 'pair': case 'pair-again': openPairing(); break;
      case 'verify-resend': void resendVerification(); break;
      case 'reveal': toggleReveal(target); break;
      case 'retry-connection': void checkConnection(); break;
      case 'passkey-login': {
        const api = (globalThis as typeof globalThis & { BridgeWebAuthn?: { passkeyLogin?: () => unknown } }).BridgeWebAuthn;
        void api?.passkeyLogin?.();
        break;
      }
      case 'passkey-register': {
        const api = (globalThis as typeof globalThis & { BridgeWebAuthn?: { registerPasskey?: () => unknown } }).BridgeWebAuthn;
        void api?.registerPasskey?.();
        break;
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    // Enter works while a button does not: one request at a time.
    if (event.key !== 'Enter' || (atButton() as HTMLButtonElement | null)?.disabled) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    switch (target?.dataset.authEnter) {
      case 'login': void login(); break;
      case 'complete-2fa': void completeTwoFactorLogin(); break;
      case 'register': void register(); break;
      case 'forgot-send': void sendResetLink(); break;
      case 'reset-save': void saveNewPassword(); break;
    }
  });
}

async function bootstrapAuthentication(): Promise<void> {
  if (consumeResetLink()) return;
  if (!await consumeSsoSessionHandoff()) await restoreSession();
  consumeAddress();
  await offerAccounts();
}

window.addEventListener('storage', (event) => { if (event.key === 'token' || event.key === null) followOtherTabs(); });
// A page that was frozen, or comes back from the history, was told nothing.
window.addEventListener('pageshow', (event) => { if (event.persisted) followOtherTabs(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') followOtherTabs(); });

Object.assign(globalThis as Record<string, unknown>, {
  switchAuthTab,
  showAuthMsg,
  login,
  completeTwoFactorLogin,
  cancelTwoFactorLogin,
  register,
  logout,
  startApp,
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { bindAuthShellEvents(); void bootstrapAuthentication(); }, { once: true });
} else {
  bindAuthShellEvents();
  void bootstrapAuthentication();
}
