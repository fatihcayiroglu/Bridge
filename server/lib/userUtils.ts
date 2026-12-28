// server/lib/userUtils.ts

import { normalizeIntent } from './presenceIntent';
import { ageBand, assuranceOf, type AgeAssurance, type AgeBand } from './ageAssurance';
import { publicOnly } from './profileFacets';
import { storedLinks } from './verifiedLinks';
export interface SafeUser {
  _id: string;
  id: string;
  username: string;
  displayName?: string;
  avatarColor?: string;
  avatarUrl: string | null;
  status?: string;
  statusText?: string;
  statusEmoji?: string;
  /** D10-22-15: what the person is open to now ('' for nothing), hidden with their status. */
  intent?: string;
  createdAt?: number;
  bio: string;
  website: string;
  location: string;
  pronouns: string;
  bannerColor: string;
  bannerUrl: string | null;
  badge?: string;
  isAdmin?: true;
  /** Pages the person showed to be theirs (D10-22-11); shown to everyone, as they are verified in the open. */
  verifiedLinks?: string[];
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function sanitizeUser(u: null | undefined): null;
export function sanitizeUser(u: object): SafeUser;
export function sanitizeUser(u: object | null | undefined): SafeUser | null {
  if (!u) return null;
  const row = u as Record<string, unknown>;
  const hidden = normalizePresenceVisibility(row.presenceVisibility) === 'hidden';
  // D10-22-09: in a list of people only what the person shows to everyone; the profile itself asks who is looking.
  return publicOnly<SafeUser>({
    _id:         asString(row._id),
    id:          asString(row._id),
    username:    asString(row.username),
    displayName: asOptionalString(row.displayName) ?? asString(row.username),
    avatarColor: asOptionalString(row.avatarColor),
    avatarUrl:   asNullableString(row.avatarUrl),
    status:      appearsOffline(row) ? 'offline' : asOptionalString(row.status),
    statusText:   hidden ? '' : asOptionalString(row.statusText),
    statusEmoji:  hidden ? '' : asOptionalString(row.statusEmoji),
    intent:       hidden ? '' : normalizeIntent(row.intent),
    createdAt:    typeof row.createdAt === 'number' ? row.createdAt : undefined,
    bio:         asString(row.bio),
    website:     asString(row.website),
    location:    asString(row.location),
    pronouns:    asString(row.pronouns),
    bannerColor: asString(row.bannerColor),
    bannerUrl:   asNullableString(row.bannerUrl),
    badge:       asOptionalString(row.badge),
    isAdmin:     row.isAdmin ? true : undefined,
    verifiedLinks: storedLinks(row.verifiedLinks).map((l) => l.url),
  }, row.profileAudience);
}

export type DmPrivacy = 'everyone' | 'friends' | 'none';
export type PresenceVisibility = 'visible' | 'hidden';
export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'offline';

export const DM_PRIVACY_VALUES: readonly DmPrivacy[] = ['everyone', 'friends', 'none'];
export const PRESENCE_VISIBILITY_VALUES: readonly PresenceVisibility[] = ['visible', 'hidden'];
export const PRESENCE_STATUS_VALUES: readonly PresenceStatus[] = ['online', 'idle', 'dnd', 'offline'];

// ════════════════════════════════════════════════════════════════════════════
// ALAN DIŞI DEĞERLER İÇİN TEK KANONİK YORUM
// ════════════════════════════════════════════════════════════════════════════
// ÖLÇÜLEN KUSUR: bu iki sütun `TEXT NOT NULL` idi ve CHECK kısıtı YOKTU. Canlı
// bir PostgreSQL'de doğrulandı — hem TAZE KURULUM hem TAM DAĞITIM
// `dmPrivacy='nobody'` ve `presenceVisibility='Hidden'` yazmayı KABUL ediyordu.
// `migrations_pg/017` ve `026` kısıtı tanımlıyordu ama `db/postgres/schema.ts`
// sütunu ÖNCE oluşturduğu için `ADD COLUMN IF NOT EXISTS` hiç çalışmıyordu.
// Kısıt artık eklendi (bkz. `migrations_pg/044`), ama savunma tek katman olamaz.
//
// ASIL TEHLİKE OKUMA TARAFINDAYDI. DM kontrolleri ham dizgeyi kullanıyordu:
//
//     if (p && p !== 'everyone') { if (p === 'none') deny; if (p === 'friends') … }
//
// Alan dışı bir değer (`'None'`, `'nobody'`, `'NONE'`) HİÇBİR dala girmez ve
// sessizce İZİN VERİLİR — kullanıcının koyduğu gizlilik kısıtı fark edilmeden
// ortadan kalkar. Bu FAIL-OPEN bir yoldur.
//
// Çözüm: okuma tarafları ham dizgeyi değil bu normalleştiricileri kullanır;
// bilinmeyen değer TANIMLI bir sonuca eşlenir ve davranış uygulamanın geri
// kalanıyla (`sanitizeOwnUser`) AYNI olur.
//
// Güvenlik kuralı: kalıcı gizlilik/authorization verisi alan dışındaysa
// yorum EN GENİŞ erişime düşmemelidir. DB satırı burada yeniden yazılmaz; yalnız
// runtime kararı fail-closed verilir. Böylece bozuk/legacy bir değer düzeltilene
// kadar yeni DM açılışı reddedilir ve presence görünmez kalır.

/** Ham `dmPrivacy` değerini kanonik alana eşler; bilinmeyen değer fail-closed `none`. */
export function normalizeDmPrivacy(value: unknown): DmPrivacy {
  if (value === 'everyone' || value === 'friends' || value === 'none') return value;
  return 'none';
}

/** Ham `presenceVisibility` değerini kanonik alana eşler; bilinmeyen değer `hidden`. */
export function normalizePresenceVisibility(value: unknown): PresenceVisibility {
  if (value === 'visible' || value === 'hidden') return value;
  return 'hidden';
}

/** Preferred presence is private account state; unknown values fall back to online. */
export function normalizePresenceStatus(value: unknown): PresenceStatus {
  if (value === 'online' || value === 'idle' || value === 'dnd' || value === 'offline') return value;
  return 'online';
}

/** Others see this person as offline, whether they are here or not: they hide, or chose to appear offline. */
export function appearsOffline(user: object): boolean {
  const row = user as Record<string, unknown>;
  return normalizePresenceVisibility(row.presenceVisibility) === 'hidden' || row.presenceStatus === 'offline';
}

/** The status others see while this person is connected. */
export function shownStatus(user: object): PresenceStatus {
  return appearsOffline(user) ? 'offline' : normalizePresenceStatus((user as Record<string, unknown>).presenceStatus);
}

export type OwnUser = SafeUser & {
  /** D10-22-16: when the status words, emoji and intent go; null keeps them. */
  statusExpiresAt: number | null;
  presenceVisibility: PresenceVisibility;
  dmPrivacy: DmPrivacy;
  presenceStatus: PresenceStatus;
  /** The language this person reads (Final21 Phase 16); null until the client reports it. */
  locale: string | null;
  /** Own recovery address (Settings > Security) — returned ONLY on self-auth surfaces. */
  email: string | null;
  emailVerified: boolean;
  /** A new address that waits for its link to be opened; `email` stays in use until then. */
  emailPending: string | null;
  /** P7 B2: the account has a password (SSO-only accounts do not). The hash is never returned. */
  hasPassword: boolean;
  /** Signs in through a company (SSO); such an account is given no password here. */
  companyAccount: boolean;
  /** The age policy (lib/ageAssurance.ts): the band only, never a date. */
  ageBand: AgeBand;
  /** How the age is known; 'self_declared' is not verified age. Null: not declared yet. */
  ageAssurance: AgeAssurance | null;
};

/** Private preferences are returned only on self-auth surfaces. */
export function sanitizeOwnUser(u: object): OwnUser {
  const row = u as Record<string, unknown>;
  return {
    ...sanitizeUser(u),
    status: asOptionalString(row.status),
    statusText: asOptionalString(row.statusText),
    statusEmoji: asOptionalString(row.statusEmoji),
    intent: normalizeIntent(row.intent),
    statusExpiresAt: typeof row.statusExpiresAt === 'number' && row.statusExpiresAt > 0 ? row.statusExpiresAt : null,
    presenceVisibility: normalizePresenceVisibility(row.presenceVisibility),
    dmPrivacy: normalizeDmPrivacy(row.dmPrivacy),
    presenceStatus: normalizePresenceStatus(row.presenceStatus),
    // Returned so the client can tell whether the server already knows the reader's language.
    locale: typeof row.locale === 'string' && row.locale ? row.locale : null,
    // Final21 UX: account recovery needs the owner to see which address resets reach.
    email: typeof row.email === 'string' && row.email ? row.email : null,
    emailVerified: row.emailVerified === true || row.emailVerified === 1 || row.emailVerified === '1' || row.emailVerified === 't',
    emailPending: typeof row.emailPending === 'string' && row.emailPending ? row.emailPending : null,
    // P7 B2: whether the account has a password at all (SSO-only accounts do not), so
    // the owner's settings can offer deletion through a sign-in proof instead. Only the
    // fact is returned — never the hash.
    hasPassword: typeof row.password === 'string' && row.password.length > 0,
    companyAccount: typeof row.ssoProvider === 'string' && row.ssoProvider.length > 0,
    ageBand: ageBand(row),
    ageAssurance: assuranceOf(row),
  };
}
