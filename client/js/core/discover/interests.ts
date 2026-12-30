// client/js/core/discover/interests.ts — the interests a person chooses for "For you" in Discover (D10-14-04, -06,
// -07), and why a community is suggested to them (D10-14-05).
//
// The interests are kept on this device only. They go to the server with a "For you" search, are used for that search
// and kept nowhere there (server/routes/discover.ts). Forgetting them is the opt-out: "For you" then orders by size and
// activity alone, as it does for someone who never named any.
import { t } from '../i18n/reactive.svelte.ts';

export const INTERESTS_KEY = 'bridge_discover_interests';
export const INTERESTS_MAX = 8;
export const INTEREST_CHARS = 32;

export interface Relevance {
  score: number;
  signals: Array<{ name: 'queryMatch' | 'sharedInterests' | 'size' | 'activity'; points: number }>;
  interests: string[];
}

const SIGNALS = new Set(['queryMatch', 'sharedInterests', 'size', 'activity']);

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** Interests from what a person typed, by the server's own rules: words or short tags, each once, at most eight. */
export function parseInterests(text: string): string[] {
  const out: string[] = [];
  for (const piece of text.split(',')) {
    const interest = piece.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!interest || interest.length > INTEREST_CHARS || !/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(interest) || out.includes(interest)) continue;
    out.push(interest);
    if (out.length === INTERESTS_MAX) break;
  }
  return out;
}

export function loadInterests(): string[] {
  const raw = storage()?.getItem(INTERESTS_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? parseInterests(list.filter((x): x is string => typeof x === 'string').join(',')) : [];
  } catch { return []; }
}

/** Keeps the interests on this device; an empty list forgets them. */
export function saveInterests(list: readonly string[]): string[] {
  const clean = parseInterests(list.join(','));
  if (clean.length) storage()?.setItem(INTERESTS_KEY, JSON.stringify(clean));
  else storage()?.removeItem(INTERESTS_KEY);
  return clean;
}

/** The reasons in a server's answer, when they are well formed. */
export function relevanceOf(raw: unknown): Relevance | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.score !== 'number' || !Array.isArray(r.signals) || !Array.isArray(r.interests)) return undefined;
  const signals = r.signals.filter((x): x is Relevance['signals'][number] =>
    !!x && typeof x === 'object' && SIGNALS.has(String((x as { name?: unknown }).name)) && typeof (x as { points?: unknown }).points === 'number');
  const interests = r.interests.filter((x): x is string => typeof x === 'string').slice(0, INTERESTS_MAX).map((x) => x.slice(0, INTEREST_CHARS));
  return { score: r.score, signals, interests };
}

/** Why a community is suggested, in the person's words, strongest reason first. */
export function reasonText(why: Relevance): string {
  const parts: string[] = [];
  const signals = [...why.signals].sort((a, b) => b.points - a.points);
  for (const s of signals) {
    if (s.name === 'sharedInterests' && why.interests.length) parts.push(t('dfy_why_interests', undefined, { list: why.interests.join(', ') }));
    else if (s.name === 'queryMatch') parts.push(t('dfy_why_query'));
    else if (s.name === 'size') parts.push(t('dfy_why_size'));
    else if (s.name === 'activity') parts.push(t('dfy_why_activity'));
  }
  return parts.join(' · ');
}
