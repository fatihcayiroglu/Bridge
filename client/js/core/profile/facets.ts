// client/js/core/profile/facets.ts — one account, several faces (D10-22-05…10). The server checks everything again
// (server/lib/profileFacets.ts); this is what the screens need to offer it and to say it in words.
import { t } from '../i18n/reactive.svelte.ts';

export const FACET_KINDS = ['professional', 'gaming', 'creator', 'pseudonym'] as const;
export type FacetKind = (typeof FACET_KINDS)[number];
export const AUDIENCES = ['everyone', 'communities', 'friends', 'nobody'] as const;
export type Audience = (typeof AUDIENCES)[number];
export const AUDIENCE_FIELDS = ['bio', 'website', 'location', 'pronouns'] as const;
export type AudienceField = (typeof AUDIENCE_FIELDS)[number];
export const LIMITS = { name: 32, headline: 80, bio: 190, links: 3, label: 24, url: 200, fields: 4, value: 60 } as const;

export interface Facet {
  name: string; headline: string; bio: string;
  links: Array<{ label: string; url: string }>;
  fields: Array<{ label: string; value: string }>;
  audience: Audience;
}
export interface ShownFacet extends Facet { kind: FacetKind }

export const isKind = (v: unknown): v is FacetKind => typeof v === 'string' && (FACET_KINDS as readonly string[]).includes(v);

export function kindName(kind: FacetKind): string {
  switch (kind) {
    case 'professional': return t('pf_professional', 'İş profili');
    case 'gaming': return t('pf_gaming', 'Oyun profili');
    case 'creator': return t('pf_creator', 'Üretici profili');
    default: return t('pf_pseudonym', 'Takma ad');
  }
}

export function audienceName(a: Audience): string {
  switch (a) {
    case 'everyone': return t('pf_aud_everyone', 'Herkes');
    case 'communities': return t('pf_aud_communities', 'Ortak topluluklarım ve arkadaşlarım');
    case 'friends': return t('pf_aud_friends', 'Yalnız arkadaşlarım');
    default: return t('pf_aud_nobody', 'Yalnız ben');
  }
}

export function fieldName(f: AudienceField): string {
  switch (f) {
    case 'bio': return t('pf_field_bio', 'Hakkımda');
    case 'website': return t('pf_field_website', 'Web sitesi');
    case 'location': return t('pf_field_location', 'Konum');
    default: return t('pf_field_pronouns', 'Zamirler');
  }
}

export const blankFacet = (kind: FacetKind): Facet => ({ name: '', headline: '', bio: '', links: [], fields: [], audience: kind === 'pseudonym' ? 'nobody' : 'everyone' });

/** What is sent: empty links and fields left out, so that a half-typed row is not refused. */
export function toSend(f: Facet): Facet {
  return {
    ...f,
    name: f.name.trim(), headline: f.headline.trim(), bio: f.bio.trim(),
    links: f.links.filter((l) => l.url.trim()).map((l) => ({ label: l.label.trim(), url: l.url.trim() })),
    fields: f.fields.filter((x) => x.label.trim() && x.value.trim()).map((x) => ({ label: x.label.trim(), value: x.value.trim() })),
  };
}

/** The server's refusal in words. */
export function refusalOf(code: unknown): string {
  switch (code) {
    case 'PSEUDONYM_NEEDS_NAME': return t('pf_err_pseudonym', 'Takma adın bir adı olmalı.');
    case 'FACET_EMPTY': return t('pf_err_empty', 'Boş bir profil kaydedilemez; doldur ya da kaldır.');
    case 'FACET_TOO_LONG': return t('pf_err_long', 'Alanlardan biri çok uzun.');
    case 'FACET_TOO_MANY': return t('pf_err_many', 'En fazla 3 bağlantı ve 4 alan olabilir.');
    case 'INVALID_LINK': return t('pf_err_link', 'Bağlantılar http:// ya da https:// ile başlamalı.');
    case 'NO_SUCH_FACET': return t('pf_err_gone', 'Bu profil artık yok.');
    default: return t('pf_err_failed', 'Kaydedilemedi. Yeniden dene.');
  }
}
