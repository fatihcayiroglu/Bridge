/**
 * P10-04 / X-P10-G — music presence providers: INTERFACE ONLY.
 *
 * Bridge streams no copyrighted media and contacts no music service. The only source of "listening" presence today
 * is MANUAL: the user types what they are listening to (validated like game activity: bounded text, no links, no
 * control characters). A future provider (e.g. a service the user links with OAuth) must implement this interface,
 * declare that it is licensed for this use, and be registered explicitly; nothing is registered by default, and an
 * unlicensed or unknown provider is refused. Shared listening / social playback stays out of scope until rights
 * exist (owner decision, docs/p7-p10-offline/P8-P10-DECISION-OPTIONS.md).
 */

export interface NowPlaying { track: string; artist: string }

export interface ListeningProvider {
  /** Stable id, 3..64 of [a-z0-9-] (the same rule as a game id). */
  readonly id: string;
  /** Must be true: the operator has the rights to show this provider's metadata. */
  readonly licensed: boolean;
  /** Metadata only (never audio). */
  nowPlaying(userId: string): Promise<NowPlaying | null>;
}

export const MANUAL_SOURCE = 'manual';
const PROVIDER_ID = /^[a-z0-9-]{3,64}$/;
const registry = new Map<string, ListeningProvider>();

export function registerListeningProvider(provider: ListeningProvider): void {
  if (!PROVIDER_ID.test(provider.id) || provider.id === MANUAL_SOURCE) throw new RangeError('invalid listening provider id');
  if (provider.licensed !== true) throw new Error(`listening provider ${provider.id} is not licensed for this use`);
  if (registry.has(provider.id)) throw new Error(`listening provider ${provider.id} already registered`);
  registry.set(provider.id, provider);
}

/** The listening sources a user may name: always 'manual', plus registered licensed providers (none by default). */
export function listeningSources(): string[] {
  return [MANUAL_SOURCE, ...registry.keys()];
}

export function isListeningSource(id: unknown): id is string {
  return typeof id === 'string' && (id === MANUAL_SOURCE || registry.has(id));
}

/** Test seam. */
export function _resetListeningProviders_TEST_ONLY(): void { registry.clear(); }
