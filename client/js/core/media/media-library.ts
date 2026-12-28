// client/js/core/media/media-library.ts — a person's own playlists, albums and play history (D10-21-04/05/06/08):
// the requests, and the server's reasons in words. Bridge keeps links only; they open with their own provider.
import { BridgeRegistry } from '../bridge-registry.ts';
import { t } from '../i18n/reactive.svelte.ts';

export type Kind = 'playlist' | 'album';
export interface Item { url: string; title: string | null; addedAt?: number }
export interface Collection { id: string; kind: Kind; name: string; items: Item[]; channelId: string | null; revision: number; createdAt: number; updatedAt: number }
export interface Shared extends Collection { ownerId: string; ownerName: string; mine: boolean }
export interface HistoryLine { source: string; ref: string; title: string | null; at: number }
export interface Reply { status: number; body: Record<string, unknown> }

export async function ask(method: string, path: string, body?: object): Promise<Reply> {
  const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
  if (!fetcher) return { status: 0, body: {} };
  try {
    const r = await fetcher(`/api${path}`, body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
    return { status: [502, 503, 504].includes(r.status) ? 0 : r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  } catch { return { status: 0, body: {} }; }
}
export const ok = (r: Reply): boolean => r.status >= 200 && r.status < 300;

/** Where a link opens: a file of Bridge stays here; anything else is the provider's own page. */
export function openable(url: string): string | null {
  if (url.startsWith('/uploads/')) return url;
  try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null; } catch { return null; }
}
/** Only a file of Bridge is shown as a picture, so that no other site learns who looks at an album. */
export const isPicture = (url: string): boolean => url.startsWith('/uploads/') && /\.(png|jpe?g|gif|webp|avif)$/i.test(url);
export const hostOf = (url: string): string => { if (url.startsWith('/uploads/')) return 'Bridge'; try { return new URL(url).host; } catch { return url; } };

/** The page a history line came from. A Watch Together video is a YouTube video. */
export function historyLink(line: HistoryLine): string | null {
  if (line.source === 'watch') return /^[A-Za-z0-9_-]{11}$/.test(line.ref) ? `https://www.youtube.com/watch?v=${line.ref}` : null;
  return openable(line.ref);
}

export function refusalOf(r: Reply): string {
  if (r.status === 0) return t('ml_offline');
  switch (r.body.code) {
    case 'FULL': return t('ml_full');
    case 'CHANGED': return t('ml_changed');
    case 'ITEM_INVALID': return typeof r.body.at === 'number' && r.body.at >= 0 ? t('ml_item_invalid_at', undefined, { n: r.body.at + 1 }) : t('ml_item_invalid');
    case 'INVALID': return t('ml_invalid');
    default: break;
  }
  if (r.status === 422) return t('ml_rules');
  if (r.status === 403) return t('ml_not_allowed');
  if (r.status === 404) return t('ml_missing');
  return t('ml_failed');
}
