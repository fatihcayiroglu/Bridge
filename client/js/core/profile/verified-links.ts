// client/js/core/profile/verified-links.ts — verified links on a profile (D10-22-11/12): what the person adds, the
// reasons a page was not accepted, and the hosts shown on a profile.
import { t } from '../i18n/reactive.svelte.ts';

export interface VerifiedLink { url: string; verifiedAt: number }
export const LINKS_MAX = 5;

/** Only http(s) addresses are shown; anything else the server would not have kept is dropped. */
export function shownHosts(urls: unknown): Array<{ url: string; host: string }> {
  if (!Array.isArray(urls)) return [];
  const out: Array<{ url: string; host: string }> = [];
  for (const u of urls) {
    if (typeof u !== 'string') continue;
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') out.push({ url: parsed.toString(), host: parsed.host });
    } catch { /* not an address */ }
  }
  return out.slice(0, LINKS_MAX);
}

export function linkRefusal(code: unknown): string {
  switch (code) {
    case 'INVALID_LINK': return t('vl_err_invalid', 'Bu bir web adresi değil. http:// ya da https:// ile başlayan bir adres yazın.');
    case 'LINK_UNREACHABLE': return t('vl_err_unreachable', 'Sayfa açılamadı. Herkese açık olduğundan emin olup yeniden deneyin.');
    case 'LINK_NOT_HTML': return t('vl_err_not_html', 'Bu adres bir web sayfası değil.');
    case 'LINK_NOT_VOUCHED': return t('vl_err_not_vouched', 'Sayfada profilinize rel="me" bağlantısı ya da doğrulama kodunuz bulunamadı.');
    case 'TOO_MANY_LINKS': return t('vl_err_too_many', 'En fazla 5 doğrulanmış bağlantı olabilir. Önce birini kaldırın.');
    default: return t('vl_err_generic', 'Bağlantı doğrulanamadı. Yeniden deneyin.');
  }
}
