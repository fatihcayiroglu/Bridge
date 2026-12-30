/**
 * P9 regional identity, data-residency boundaries and region-scoped key names.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P9-STATUS.md). `lib/env.ts`
 * checks the variables at startup and prints a WARNING for an invalid set; it
 * never refuses to start because of them. No route, cache or job uses the
 * configuration yet: a deployment without the variables below behaves exactly as
 * today (single region).
 *
 * What this module decides, and what it does not:
 *   - It validates WHO a node says it is and which regions it may exchange user
 *     data with. It fails closed: an unknown or malformed region is rejected,
 *     never mapped to a default.
 *   - It does NOT route traffic, replicate data or detect failures. Which database
 *     server takes the writes across regions is decided in
 *     db/postgres/primaryFinder.ts (docs/MULTI-REGION.md); request routing
 *     between regions is still not built.
 *
 * Configuration (all optional; absent = single-region mode):
 *   BRIDGE_REGION            this node's region id, e.g. "eu-central-1"
 *   BRIDGE_REGIONS           comma-separated list of every region in the deployment
 *   BRIDGE_RESIDENCY_ZONES   "zone=region,region;zone=region" — user data may be
 *                            replicated only between regions of the same zone
 */

/** Lowercase letters, digits and single hyphens; 2–32 characters; starts with a letter. */
const REGION_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_REGION_ID_LENGTH = 32;
const MAX_REGIONS = 64;

export class RegionConfigError extends Error {
  readonly code = 'REGION_CONFIG_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'RegionConfigError';
  }
}

export interface RegionConfig {
  /** This node's region. */
  self: string;
  /** Every region of the deployment, including `self`; sorted. */
  regions: readonly string[];
  /** Region → residency zone. A region without a declared zone is its own zone. */
  zoneOf: Readonly<Record<string, string>>;
}

export function isRegionId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 2 && value.length <= MAX_REGION_ID_LENGTH && REGION_ID.test(value);
}

function parseRegionList(raw: string, label: string): string[] {
  const items = raw.split(',').map((item) => item.trim());
  if (items.some((item) => !isRegionId(item))) throw new RegionConfigError(`${label} contains an invalid region id`);
  if (new Set(items).size !== items.length) throw new RegionConfigError(`${label} contains a duplicate region id`);
  return items;
}

/**
 * Reads the regional configuration. Returns null in single-region mode (no
 * variable set). Throws `RegionConfigError` for a partial or inconsistent
 * configuration: starting with a guessed region could send user data across a
 * residency boundary.
 */
export function parseRegionConfig(env: Readonly<Record<string, string | undefined>>): RegionConfig | null {
  const self = env.BRIDGE_REGION?.trim() ?? '';
  const regionsRaw = env.BRIDGE_REGIONS?.trim() ?? '';
  const zonesRaw = env.BRIDGE_RESIDENCY_ZONES?.trim() ?? '';
  if (!self && !regionsRaw && !zonesRaw) return null;

  if (!self) throw new RegionConfigError('BRIDGE_REGION is required when any regional variable is set');
  if (!isRegionId(self)) throw new RegionConfigError('BRIDGE_REGION is not a valid region id');

  const regions = regionsRaw ? parseRegionList(regionsRaw, 'BRIDGE_REGIONS') : [self];
  if (regions.length > MAX_REGIONS) throw new RegionConfigError('BRIDGE_REGIONS lists too many regions');
  if (!regions.includes(self)) throw new RegionConfigError('BRIDGE_REGIONS must include BRIDGE_REGION');

  const zoneOf: Record<string, string> = {};
  if (zonesRaw) {
    for (const entry of zonesRaw.split(';').map((part) => part.trim())) {
      const separator = entry.indexOf('=');
      const zone = separator > 0 ? entry.slice(0, separator).trim() : '';
      if (!isRegionId(zone)) throw new RegionConfigError('BRIDGE_RESIDENCY_ZONES contains an invalid zone');
      for (const region of parseRegionList(entry.slice(separator + 1), 'BRIDGE_RESIDENCY_ZONES')) {
        if (!regions.includes(region)) throw new RegionConfigError('BRIDGE_RESIDENCY_ZONES names a region missing from BRIDGE_REGIONS');
        if (zoneOf[region] !== undefined) throw new RegionConfigError('BRIDGE_RESIDENCY_ZONES assigns a region to two zones');
        zoneOf[region] = zone;
      }
    }
  }
  // An undeclared region is isolated: its zone is a name no declared zone can equal.
  for (const region of regions) if (zoneOf[region] === undefined) zoneOf[region] = `region:${region}`;

  return Object.freeze({ self, regions: Object.freeze([...regions].sort()), zoneOf: Object.freeze(zoneOf) });
}

export type RegionClaimResult =
  | { ok: true; region: string; local: boolean }
  | { ok: false; reason: 'malformed' | 'unknown_region' };

/**
 * Validates a region named by another party (a peer node, a routing header, a
 * stored row). An unknown region is refused; it is never treated as local.
 */
export function validateRegionClaim(config: RegionConfig, claimed: unknown): RegionClaimResult {
  if (!isRegionId(claimed)) return { ok: false, reason: 'malformed' };
  if (!config.regions.includes(claimed)) return { ok: false, reason: 'unknown_region' };
  return { ok: true, region: claimed, local: claimed === config.self };
}

/**
 * True only when user data may move between the two regions: both are known and
 * share a residency zone. Unknown regions are never eligible.
 */
export function mayReplicateUserData(config: RegionConfig, fromRegion: string, toRegion: string): boolean {
  const from = config.zoneOf[fromRegion];
  const to = config.zoneOf[toRegion];
  return from !== undefined && to !== undefined && from === to;
}

/**
 * Region-scoped cache/queue key: `r:{region}:{key}`. Two regions sharing a Redis
 * (or a replicated keyspace) cannot then collide or read each other's entries.
 * Single-region mode (null config) returns the key unchanged, so existing key
 * names stay valid.
 */
export function regionKey(config: RegionConfig | null, key: string, region?: string): string {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('Invalid region key');
  if (config === null) {
    if (region !== undefined) throw new RegionConfigError('A region was named in single-region mode');
    return key;
  }
  const target = region ?? config.self;
  if (!config.regions.includes(target)) throw new RegionConfigError('Unknown region for a region-scoped key');
  return `r:${target}:${key}`;
}

export type RegionHealth = 'healthy' | 'degraded' | 'unavailable';

export type RouteDecision =
  | { action: 'serve-local' }
  | { action: 'forward'; region: string }
  | { action: 'refuse'; reason: 'unknown_region' | 'residency' | 'region_unavailable' };

/**
 * Where a request for data homed in `homeRegion` may be served. This is a pure
 * policy function; it performs no I/O and assumes nothing about failover.
 *
 *   - home is this node → serve locally;
 *   - home is healthy or degraded → forward to it (a degraded region still owns its data);
 *   - home is in another residency zone → refuse ('residency'): this node does not
 *     proxy user data across a zone boundary; the caller must be sent to the home
 *     region directly;
 *   - home is unavailable → refuse. Serving another region's data from a replica
 *     is a consistency and residency decision that is NOT made here.
 */
export function decideRoute(
  config: RegionConfig,
  homeRegion: unknown,
  healthOf: (region: string) => RegionHealth,
): RouteDecision {
  const claim = validateRegionClaim(config, homeRegion);
  if (!claim.ok) return { action: 'refuse', reason: 'unknown_region' };
  if (claim.local) return { action: 'serve-local' };
  if (!mayReplicateUserData(config, config.self, claim.region)) return { action: 'refuse', reason: 'residency' };
  if (healthOf(claim.region) === 'unavailable') return { action: 'refuse', reason: 'region_unavailable' };
  return { action: 'forward', region: claim.region };
}
