/**
 * P10 discovery: explainable, spam-resistant ranking of community candidates.
 *
 * The discovery route (`routes/discover.ts`) calls this module only for `sort=relevance`
 * AND only when `BRIDGE_DISCOVERY_RELEVANCE=1`; off by default. Its other sorts (members,
 * newest, name, online) behave as before. The web client asks for this sort for Discover >
 * For you when GET /discover/options says it is on, with the interests the person keeps on
 * their device, and shows each result's signals as the reason it is suggested.
 *
 * What this is: a deterministic scoring function whose every point is attributed
 * to a named signal, so a result can be explained to the user who sees it and to
 * the community owner who asks why they rank where they do.
 *
 * What this is not: a learned recommender. No ranking-quality metric exists for
 * it; the default weights are a starting point to be measured, not a tuned model.
 *
 * Privacy and safety properties:
 *   - Candidates are communities that opted in to discovery. `listed: false` is
 *     excluded here as well, so a caller cannot rank a private community by mistake.
 *   - The only viewer input is an explicit interest list the viewer controls.
 *     No behavioural history, social graph, location or device data is used.
 *   - A community under a safety hold is excluded, not down-ranked.
 *   - Size counts logarithmically and activity needs a minimum size, so neither
 *     can be bought cheaply with bulk or tiny-server manipulation.
 */

export const DISCOVERY_RANKING_VERSION = 'discovery-ranking-1';

export interface DiscoveryCandidate {
  id: string;
  name: string;
  description: string;
  tags: readonly string[];
  /** The community's own discovery opt-in. */
  listed: boolean;
  /** Set by moderation; excludes the community from discovery while true. */
  safetyHold: boolean;
  memberCount: number;
  onlineCount: number;
}

export interface DiscoveryContext {
  /** The viewer's search text, if any. */
  query?: string;
  /** Interests the viewer chose to share for this search; empty = no personalisation. */
  interests?: readonly string[];
}

export interface DiscoveryWeights {
  queryMatch: number;
  sharedInterests: number;
  size: number;
  activity: number;
}

export const DEFAULT_DISCOVERY_WEIGHTS: Readonly<DiscoveryWeights> = Object.freeze({
  queryMatch: 0.5,
  sharedInterests: 0.2,
  size: 0.15,
  activity: 0.15,
});

export type DiscoverySignalName = keyof DiscoveryWeights;

export interface DiscoverySignal {
  name: DiscoverySignalName;
  /** Normalised signal value in [0, 1]. */
  value: number;
  weight: number;
  /** value × weight: this signal's share of the score. */
  contribution: number;
}

export interface RankedCandidate {
  id: string;
  score: number;
  signals: DiscoverySignal[];
}

export type ExclusionReason = 'not_listed' | 'safety_hold' | 'no_members' | 'no_query_match';

export interface DiscoveryRanking {
  version: typeof DISCOVERY_RANKING_VERSION;
  ranked: RankedCandidate[];
  excluded: Array<{ id: string; reason: ExclusionReason }>;
}

/** Members at which the size signal saturates (log scale). */
const SIZE_SATURATION = 100_000;
/** Below this size the activity ratio is not trusted (1 of 1 online is not "100 % active"). */
const ACTIVITY_MIN_MEMBERS = 20;
/** Online share at which the activity signal saturates. */
const ACTIVITY_SATURATION = 0.5;

const normalise = (value: string): string => value.trim().toLowerCase();

function count(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 1 exact name, 0.8 name prefix, 0.6 name contains, 0.5 exact tag, 0.3 description or partial tag, 0 none. */
function queryMatch(candidate: DiscoveryCandidate, query: string): number {
  const name = normalise(candidate.name);
  if (name === query) return 1;
  if (name.startsWith(query)) return 0.8;
  if (name.includes(query)) return 0.6;
  const tags = candidate.tags.map(normalise);
  if (tags.includes(query)) return 0.5;
  if (normalise(candidate.description).includes(query) || tags.some((tag) => tag.includes(query))) return 0.3;
  return 0;
}

function sharedInterests(candidate: DiscoveryCandidate, interests: readonly string[]): number {
  const wanted = new Set(interests.map(normalise).filter((item) => item.length > 0));
  if (wanted.size === 0) return 0;
  const tags = new Set(candidate.tags.map(normalise));
  let shared = 0;
  for (const interest of wanted) if (tags.has(interest)) shared += 1;
  return shared / wanted.size;
}

function sizeSignal(memberCount: number): number {
  return Math.min(1, Math.log10(1 + memberCount) / Math.log10(1 + SIZE_SATURATION));
}

function activitySignal(memberCount: number, onlineCount: number): number {
  if (memberCount < ACTIVITY_MIN_MEMBERS) return 0;
  // Online can never count for more than the membership itself.
  const share = Math.min(onlineCount, memberCount) / memberCount;
  return Math.min(1, share / ACTIVITY_SATURATION);
}

function validWeights(weights: DiscoveryWeights): void {
  for (const value of Object.values(weights)) {
    if (!Number.isFinite(value) || value < 0) throw new TypeError('Invalid discovery weight');
  }
}

/**
 * Ranks candidates by descending score; ties are broken by id so the order is
 * stable across calls and nodes. With a query, candidates that do not match it
 * are excluded rather than padded into the result.
 */
export function rankDiscoveryCandidates(
  candidates: readonly DiscoveryCandidate[],
  context: DiscoveryContext = {},
  weights: DiscoveryWeights = DEFAULT_DISCOVERY_WEIGHTS,
): DiscoveryRanking {
  validWeights(weights);
  const query = normalise(context.query ?? '');
  const interests = context.interests ?? [];
  const ranked: RankedCandidate[] = [];
  const excluded: DiscoveryRanking['excluded'] = [];

  for (const candidate of candidates) {
    const members = count(candidate.memberCount);
    if (candidate.listed !== true) { excluded.push({ id: candidate.id, reason: 'not_listed' }); continue; }
    if (candidate.safetyHold !== false) { excluded.push({ id: candidate.id, reason: 'safety_hold' }); continue; }
    if (members === 0) { excluded.push({ id: candidate.id, reason: 'no_members' }); continue; }

    const match = query ? queryMatch(candidate, query) : 0;
    if (query && match === 0) { excluded.push({ id: candidate.id, reason: 'no_query_match' }); continue; }

    const values: Record<DiscoverySignalName, number> = {
      queryMatch: match,
      sharedInterests: sharedInterests(candidate, interests),
      size: sizeSignal(members),
      activity: activitySignal(members, count(candidate.onlineCount)),
    };
    const signals = (Object.keys(values) as DiscoverySignalName[]).map((name): DiscoverySignal => ({
      name, value: values[name], weight: weights[name], contribution: values[name] * weights[name],
    }));
    ranked.push({ id: candidate.id, score: signals.reduce((sum, signal) => sum + signal.contribution, 0), signals });
  }

  ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { version: DISCOVERY_RANKING_VERSION, ranked, excluded };
}
