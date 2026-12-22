// P8 native feature flags. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, type Capability, type CapabilitySnapshot, type CapabilityState } from '../staging/bridge-core/platform/capabilities.ts';
import {
  NATIVE_FEATURE_FLAGS,
  NATIVE_FEATURE_FLAG_NAMES,
  isFlagEnabled,
  resolveFeatureFlags,
} from '../staging/bridge-core/platform/feature-flags.ts';

function snapshot(overrides: Partial<Record<Capability, CapabilityState>> = {}): CapabilitySnapshot {
  const capabilities = Object.fromEntries(CAPABILITIES.map((name) => [name, 'available'])) as Record<Capability, CapabilityState>;
  return { kind: 'mobile-react-native', capabilities: { ...capabilities, ...overrides } };
}

describe('flag definitions', () => {
  it('every flag names a rollback path and only known capabilities', () => {
    expect(NATIVE_FEATURE_FLAG_NAMES.length).toBeGreaterThan(0);
    for (const name of NATIVE_FEATURE_FLAG_NAMES) {
      const definition = NATIVE_FEATURE_FLAGS[name];
      expect(name).toMatch(/^native\.[a-z][a-z0-9-]*$/);
      expect(definition.description.length).toBeGreaterThan(0);
      expect(definition.fallback.length).toBeGreaterThan(0);
      for (const capability of definition.requires) expect(CAPABILITIES).toContain(capability);
    }
  });
});

describe('resolveFeatureFlags', () => {
  it('everything is off by default, on every platform state', () => {
    for (const inputs of [{}, { remote: undefined }, { remote: null }, { remote: [] }, { remote: 'on' }]) {
      const resolved = resolveFeatureFlags(inputs, snapshot());
      for (const name of NATIVE_FEATURE_FLAG_NAMES) expect(resolved[name]).toEqual({ enabled: false, source: 'default' });
    }
  });

  it('a remote boolean turns a flag on or explicitly off; other flags stay default', () => {
    const resolved = resolveFeatureFlags({ remote: { 'native.push': true, 'native.rn-shell': false } }, snapshot());
    expect(resolved['native.push']).toEqual({ enabled: true, source: 'remote' });
    expect(resolved['native.rn-shell']).toEqual({ enabled: false, source: 'remote' });
    expect(resolved['native.sqlite-store']).toEqual({ enabled: false, source: 'default' });
    expect(isFlagEnabled(resolved, 'native.push')).toBe(true);
    expect(isFlagEnabled(resolved, 'native.rn-shell')).toBe(false);
  });

  it('malformed remote values and unknown names can never enable anything', () => {
    const resolved = resolveFeatureFlags({
      remote: { 'native.push': 'true', 'native.rn-shell': 1, 'native.sqlite-store': null, 'native.unknown': true, __proto__: { 'native.hardware-keys': true } },
    }, snapshot());
    for (const name of NATIVE_FEATURE_FLAG_NAMES) expect(resolved[name]).toEqual({ enabled: false, source: 'default' });
    expect(Object.keys(resolved).sort()).toEqual([...NATIVE_FEATURE_FLAG_NAMES].sort());
  });

  it('a missing or unconfirmed capability keeps a requested flag off', () => {
    const remote = { 'native.sqlite-store': true, 'native.call-integration': true, 'native.push': true };
    const resolved = resolveFeatureFlags({ remote }, snapshot({ encryptedLocalDatabase: 'unavailable', backgroundAudio: 'unknown' }));
    expect(resolved['native.sqlite-store']).toEqual({ enabled: false, source: 'missing-capability' });
    expect(resolved['native.call-integration']).toEqual({ enabled: false, source: 'missing-capability' });
    expect(resolved['native.push']).toEqual({ enabled: true, source: 'remote' });
  });

  it('the kill switch wins over a remote "on" and over capabilities', () => {
    const resolved = resolveFeatureFlags({ remote: { 'native.push': true }, killSwitch: ['native.push', 42, 'native.unknown'] }, snapshot());
    expect(resolved['native.push']).toEqual({ enabled: false, source: 'kill-switch' });
    expect(isFlagEnabled(resolved, 'native.push')).toBe(false);
  });

  it('a malformed kill switch is ignored rather than disabling or enabling flags', () => {
    const resolved = resolveFeatureFlags({ remote: { 'native.push': true }, killSwitch: 'native.push' }, snapshot());
    expect(resolved['native.push']).toEqual({ enabled: true, source: 'remote' });
  });
});

describe('reconcileFlagUpdate: off immediately, on only at the next start', () => {
  const resolve = (remote: Record<string, boolean>, killSwitch: string[] = [], caps: Parameters<typeof snapshot>[0] = {}) =>
    resolveFeatureFlags({ remote, killSwitch }, snapshot(caps));

  it('an unchanged resolution changes nothing', async () => {
    const { reconcileFlagUpdate } = await import('../staging/bridge-core/platform/feature-flags.ts');
    const active = resolve({ 'native.push': true });
    expect(reconcileFlagUpdate(active, resolve({ 'native.push': true }))).toEqual({ flags: active, disabledNow: [], pendingRestart: [] });
  });

  it('a kill switch, a remote "off" or a lost capability disables the flag at once', async () => {
    const { reconcileFlagUpdate } = await import('../staging/bridge-core/platform/feature-flags.ts');
    const active = resolve({ 'native.push': true, 'native.sqlite-store': true, 'native.hardware-keys': true });

    const next = resolve(
      { 'native.push': true, 'native.sqlite-store': false, 'native.hardware-keys': true },
      ['native.push'],
      { secureKeyStorage: 'unknown' },
    );
    const result = reconcileFlagUpdate(active, next);
    expect(result.disabledNow.sort()).toEqual(['native.hardware-keys', 'native.push', 'native.sqlite-store']);
    expect(result.pendingRestart).toEqual([]);
    expect(result.flags['native.push']).toEqual({ enabled: false, source: 'kill-switch' });
    expect(result.flags['native.sqlite-store']).toEqual({ enabled: false, source: 'remote' });
    expect(result.flags['native.hardware-keys']).toEqual({ enabled: false, source: 'missing-capability' });
  });

  it('a flag that would turn on stays off until the next start', async () => {
    const { reconcileFlagUpdate } = await import('../staging/bridge-core/platform/feature-flags.ts');
    const active = resolve({});
    const result = reconcileFlagUpdate(active, resolve({ 'native.push': true }));
    expect(result.pendingRestart).toEqual(['native.push']);
    expect(result.disabledNow).toEqual([]);
    expect(result.flags['native.push']).toEqual({ enabled: false, source: 'default' });
  });

  it('off-then-on within one session does not re-enable: rollback is sticky until restart', async () => {
    const { reconcileFlagUpdate } = await import('../staging/bridge-core/platform/feature-flags.ts');
    const started = resolve({ 'native.push': true });
    const rolledBack = reconcileFlagUpdate(started, resolve({ 'native.push': true }, ['native.push'])).flags;
    const again = reconcileFlagUpdate(rolledBack, resolve({ 'native.push': true }));
    expect(again.flags['native.push'].enabled).toBe(false);
    expect(again.pendingRestart).toEqual(['native.push']);
  });

  it('a missing entry in the new resolution is treated as off', async () => {
    const { reconcileFlagUpdate } = await import('../staging/bridge-core/platform/feature-flags.ts');
    const active = resolve({ 'native.push': true });
    const partial = { ...resolve({ 'native.push': true }) } as Record<string, unknown>;
    delete partial['native.push'];
    const result = reconcileFlagUpdate(active, partial as never);
    expect(result.disabledNow).toEqual(['native.push']);
    expect(result.flags['native.push']).toEqual({ enabled: false, source: 'default' });
  });
});
