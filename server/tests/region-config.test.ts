// P9 regional identity and residency policy. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Pure functions; no I/O.
import {
  RegionConfigError,
  decideRoute,
  isRegionId,
  mayReplicateUserData,
  parseRegionConfig,
  regionKey,
  validateRegionClaim,
  type RegionConfig,
} from '../lib/regionConfig';

const ENV = {
  BRIDGE_REGION: 'eu-central-1',
  BRIDGE_REGIONS: 'eu-central-1, eu-west-1,us-east-1,ap-south-1',
  BRIDGE_RESIDENCY_ZONES: 'eu=eu-central-1,eu-west-1; us=us-east-1',
};

function config(): RegionConfig {
  const parsed = parseRegionConfig(ENV);
  if (!parsed) throw new Error('expected a regional configuration');
  return parsed;
}

describe('isRegionId', () => {
  it.each(['eu', 'eu-central-1', 'us2', 'a1-b2-c3'])('accepts %p', (value) => expect(isRegionId(value)).toBe(true));
  it.each(['', 'e', 'EU', '1eu', 'eu_west', 'eu--west', '-eu', 'eu-', 'eu west', 'a'.repeat(33), 42, null, undefined])(
    'rejects %p',
    (value) => expect(isRegionId(value)).toBe(false),
  );
});

describe('parseRegionConfig', () => {
  it('returns null in single-region mode', () => {
    expect(parseRegionConfig({})).toBeNull();
    expect(parseRegionConfig({ BRIDGE_REGION: '  ', BRIDGE_REGIONS: '' })).toBeNull();
  });

  it('parses regions and zones; an undeclared region is its own zone', () => {
    const parsed = config();
    expect(parsed.self).toBe('eu-central-1');
    expect(parsed.regions).toEqual(['ap-south-1', 'eu-central-1', 'eu-west-1', 'us-east-1']);
    expect(parsed.zoneOf).toEqual({
      'eu-central-1': 'eu', 'eu-west-1': 'eu', 'us-east-1': 'us', 'ap-south-1': 'region:ap-south-1',
    });
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it('defaults the region list to this node when only BRIDGE_REGION is set', () => {
    expect(parseRegionConfig({ BRIDGE_REGION: 'eu-central-1' })).toEqual({
      self: 'eu-central-1', regions: ['eu-central-1'], zoneOf: { 'eu-central-1': 'region:eu-central-1' },
    });
  });

  it.each([
    [{ BRIDGE_REGIONS: 'eu-central-1' }, 'BRIDGE_REGION is required'],
    [{ BRIDGE_RESIDENCY_ZONES: 'eu=eu-central-1' }, 'BRIDGE_REGION is required'],
    [{ BRIDGE_REGION: 'EU' }, 'BRIDGE_REGION is not a valid region id'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_REGIONS: 'eu,US' }, 'BRIDGE_REGIONS contains an invalid region id'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_REGIONS: 'eu,eu' }, 'BRIDGE_REGIONS contains a duplicate region id'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_REGIONS: 'us' }, 'BRIDGE_REGIONS must include BRIDGE_REGION'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'eu' }, 'invalid zone'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: '=eu' }, 'invalid zone'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'z1=eu;' }, 'invalid zone'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'z1=us' }, 'names a region missing from BRIDGE_REGIONS'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'z1=eu;z2=eu' }, 'assigns a region to two zones'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'z1=EU' }, 'BRIDGE_RESIDENCY_ZONES contains an invalid region id'],
  ])('rejects %p', (env, message) => {
    expect(() => parseRegionConfig(env)).toThrow(RegionConfigError);
    expect(() => parseRegionConfig(env)).toThrow(message);
  });

  it('rejects more regions than the supported maximum', () => {
    const regions = Array.from({ length: 65 }, (_unused, index) => `r${index}`);
    expect(() => parseRegionConfig({ BRIDGE_REGION: 'r0', BRIDGE_REGIONS: regions.join(',') })).toThrow('too many regions');
  });
});

describe('validateRegionClaim', () => {
  it('distinguishes local, remote, unknown and malformed claims', () => {
    expect(validateRegionClaim(config(), 'eu-central-1')).toEqual({ ok: true, region: 'eu-central-1', local: true });
    expect(validateRegionClaim(config(), 'us-east-1')).toEqual({ ok: true, region: 'us-east-1', local: false });
    expect(validateRegionClaim(config(), 'sa-east-1')).toEqual({ ok: false, reason: 'unknown_region' });
    expect(validateRegionClaim(config(), 'EU')).toEqual({ ok: false, reason: 'malformed' });
    expect(validateRegionClaim(config(), undefined)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('mayReplicateUserData', () => {
  it('allows only regions of one residency zone', () => {
    expect(mayReplicateUserData(config(), 'eu-central-1', 'eu-west-1')).toBe(true);
    expect(mayReplicateUserData(config(), 'eu-central-1', 'eu-central-1')).toBe(true);
    expect(mayReplicateUserData(config(), 'eu-central-1', 'us-east-1')).toBe(false);
    expect(mayReplicateUserData(config(), 'ap-south-1', 'eu-central-1')).toBe(false);
    expect(mayReplicateUserData(config(), 'ap-south-1', 'ap-south-1')).toBe(true);
  });

  it('never allows an unknown region, on either side', () => {
    expect(mayReplicateUserData(config(), 'eu-central-1', 'sa-east-1')).toBe(false);
    expect(mayReplicateUserData(config(), 'sa-east-1', 'sa-east-1')).toBe(false);
  });
});

describe('regionKey', () => {
  it('leaves keys unchanged in single-region mode', () => {
    expect(regionKey(null, 'presence:u1')).toBe('presence:u1');
    expect(() => regionKey(null, 'presence:u1', 'eu')).toThrow('single-region mode');
  });

  it('prefixes keys with this node\'s region, or a named known region', () => {
    expect(regionKey(config(), 'presence:u1')).toBe('r:eu-central-1:presence:u1');
    expect(regionKey(config(), 'presence:u1', 'us-east-1')).toBe('r:us-east-1:presence:u1');
    expect(() => regionKey(config(), 'presence:u1', 'sa-east-1')).toThrow('Unknown region');
  });

  it('rejects an empty key', () => {
    expect(() => regionKey(config(), '')).toThrow('Invalid region key');
    expect(() => regionKey(null, '')).toThrow('Invalid region key');
  });
});

describe('decideRoute', () => {
  const healthy = () => 'healthy' as const;

  it('serves data homed in this region locally', () => {
    expect(decideRoute(config(), 'eu-central-1', healthy)).toEqual({ action: 'serve-local' });
  });

  it('forwards to a healthy or degraded home region of the same zone', () => {
    expect(decideRoute(config(), 'eu-west-1', healthy)).toEqual({ action: 'forward', region: 'eu-west-1' });
    expect(decideRoute(config(), 'eu-west-1', () => 'degraded')).toEqual({ action: 'forward', region: 'eu-west-1' });
  });

  it('refuses instead of guessing: unknown region, another zone, unavailable home', () => {
    expect(decideRoute(config(), 'sa-east-1', healthy)).toEqual({ action: 'refuse', reason: 'unknown_region' });
    expect(decideRoute(config(), null, healthy)).toEqual({ action: 'refuse', reason: 'unknown_region' });
    expect(decideRoute(config(), 'us-east-1', healthy)).toEqual({ action: 'refuse', reason: 'residency' });
    expect(decideRoute(config(), 'eu-west-1', () => 'unavailable')).toEqual({ action: 'refuse', reason: 'region_unavailable' });
  });

  it('does not consult health for a local or refused route', () => {
    const health = jest.fn(healthy);
    decideRoute(config(), 'eu-central-1', health);
    decideRoute(config(), 'us-east-1', health);
    expect(health).not.toHaveBeenCalled();
  });
});
