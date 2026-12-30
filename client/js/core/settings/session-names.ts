// client/js/core/settings/session-names.ts — how the security page names an app, a time and what happened.
import { localeTag, t } from '../i18n/reactive.svelte.ts';

const PRODUCTS: Record<string, string> = {
  samsung: 'Samsung Internet', chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', opera: 'Opera', safari: 'Safari',
  android: 'Android', ios: 'iOS', linux: 'Linux', macos: 'macOS', windows: 'Windows',
};

/** The server keeps only fixed words such as `firefox/linux`. */
export function clientName(label: string | null): string {
  const [app = '', system = ''] = (label ?? '').split('/');
  const name = app === 'desktop' ? t('sec_session_desktop', 'Bridge masaüstü')
    : app === 'mobile' ? t('sec_session_mobile')
    : PRODUCTS[app] ?? t('sec_session_unknown', 'Bilinmeyen uygulama');
  return PRODUCTS[system] ? `${name} · ${PRODUCTS[system]}` : name;
}

const BROWSERS = new Set(['samsung', 'chrome', 'edge', 'firefox', 'opera', 'safari']);
const FORMS = {
  tablet: 'M5 3h14v18H5zM11 18h2', phone: 'M7.500 3h9v18h-9zM11 18h2',
  app: 'M4 5h16v11H4zM9 20h6M12 16v4', browser: 'M3.500 5h17v14h-17zM3.500 9h17M6 7h.01M8.500 7h.01', unknown: 'M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.300-1 .8-1 1.700M12 17h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18',
};
/** The drawing beside a session: what it runs on, or the kind of app. A label that says neither gets a question mark. */
export function clientIcon(label: string | null): string {
  const [app = '', system = '', form = ''] = (label ?? '').split('/');
  if (form === 'tablet') return FORMS.tablet;
  if (system === 'android' || system === 'ios') return FORMS.phone;
  if (app === 'desktop') return FORMS.app;
  return BROWSERS.has(app) ? FORMS.browser : FORMS.unknown;
}
/** What it is, in a word; empty where only that is unknown. */
export function clientKind(label: string | null): string {
  const [app = '', , form = ''] = (label ?? '').split('/');
  const kind = BROWSERS.has(app) ? t('sec_client_browser') : app === 'desktop' || app === 'mobile' ? t('sec_client_app') : '';
  return form === 'tablet' ? [kind, t('sec_client_tablet')].filter(Boolean).join(' · ') : kind;
}

/** Events that ask for a look; the mark beside them is not the only sign, the words say it too. */
export const needsALook = (kind: string): boolean => kind === 'sign_in_new' || kind === 'token_reuse' || kind === 'many_failed_sign_ins' || kind === 'password_leaked' || kind === 'device_paired' || kind === 'session_trusted';

export const timeOf = (at: number | null): string =>
  at ? new Date(at).toLocaleString(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }) : '—';

const STEPS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]];
/** "3 hours ago"; older than a week it is only the date. */
export function agoOf(at: number, now = Date.now()): string {
  const past = now - at;
  if (past >= 7 * 86_400_000 || past < -60_000) return timeOf(at);
  const words = new Intl.RelativeTimeFormat(localeTag(), { numeric: 'auto' });
  for (const [unit, size] of STEPS) if (past >= size) return words.format(-Math.floor(past / size), unit);
  return words.format(0, 'minute');
}

/** Empty for what only a newer server knows. */
export function activityName(kind: string): string {
  switch (kind) {
    case 'sign_in': return t('sec_activity_sign_in', 'Giriş yapıldı');
    case 'sign_in_new': return t('sec_activity_sign_in_new');
    case 'token_reuse': return t('sec_activity_token_reuse');
    case 'many_failed_sign_ins': return t('sec_activity_many_failed');
    case 'password_leaked': return t('sec_activity_password_leaked');
    case 'device_paired': return t('sec_activity_device_paired');
    case 'session_ended': return t('sec_activity_session_ended', 'Bir oturum kapatıldı');
    case 'other_sessions_ended': return t('sec_activity_other_sessions_ended', 'Diğer oturumlar kapatıldı');
    case 'signed_out_everywhere': return t('sec_activity_signed_out_everywhere', 'Tüm cihazlardan çıkıldı');
    case 'password_changed': return t('sec_activity_password_changed', 'Parola değiştirildi');
    case 'password_removed': return t('sec_activity_password_removed');
    case 'two_factor_on': return t('sec_activity_two_factor_on', 'İki adımlı doğrulama açıldı');
    case 'two_factor_off': return t('sec_activity_two_factor_off', 'İki adımlı doğrulama kapatıldı');
    case 'backup_codes_new': return t('sec_activity_backup_codes_new', 'Yedek kodlar yenilendi');
    case 'passkey_added': return t('sec_activity_passkey_added', 'Geçiş anahtarı eklendi');
    case 'passkey_removed': return t('sec_activity_passkey_removed', 'Geçiş anahtarı silindi');
    case 'recovery_email_changed': return t('sec_activity_recovery_email');
    case 'session_trusted': return t('sec_activity_session_trusted', 'Bir oturum cihazın olarak işaretlendi');
    case 'session_untrusted': return t('sec_activity_session_untrusted', 'Bir oturumun cihaz işareti kaldırıldı');
    default: return '';
  }
}

const IN = 'M11 4h7v16h-7M4 12h10M10 8l4 4-4 4', OUT = 'M13 4H6v16h7M10 12h10M16 8l4 4-4 4';
const KEY = 'M14.5 9.500a4.5 4.5 0 1 0-4.3 4.500L12 15.8v2.2h2.2v2.2H17v-3.2l-4-4A4.5 4.5 0 0 0 14.5 9.500zM9 8.500h.01';
const SHIELD = 'M12 3.500l7 2.700v5.300c0 4.3-2.900 7.5-7 9-4.100-1.5-7-4.700-7-9V6.2zM9 12l2.2 2.2L15.2 10';
/** The line drawing beside each event; the words say the same. */
export function activityIcon(kind: string): string {
  switch (kind) {
    case 'sign_in': case 'sign_in_new': case 'device_paired': return IN;
    case 'token_reuse': case 'many_failed_sign_ins': case 'password_leaked': return 'M12 4l9 16H3zM12 10v4M12 17h.01';
    case 'session_ended': case 'other_sessions_ended': case 'signed_out_everywhere': return OUT;
    case 'password_changed': case 'password_removed': return 'M6 10.500h12v9H6zM8.5 10.500V8a3.5 3.5 0 0 1 7 0v2.500M12 14v2.5';
    case 'passkey_added': case 'passkey_removed': return KEY;
    case 'backup_codes_new': return 'M5 5h14v14H5zM8 9h3M8 12h3M8 15h3M14 9h2M14 12h2M14 15h2';
    case 'recovery_email_changed': return 'M4 6h16v12H4zM4 7l8 6 8-6';
    default: return SHIELD;
  }
}

/** What an `account:notice` of the server says, or null when only a newer server knows it. */
export function accountNoticeText(event: Event): string | null {
  const { kind, client } = ((event as CustomEvent).detail ?? {}) as { kind?: unknown; client?: unknown };
  const name = typeof kind === 'string' ? activityName(kind) : '';
  if (!name) return null;
  return typeof client === 'string' ? `${name}: ${clientName(client)}` : name;
}
