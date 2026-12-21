// P8 platform capability contract. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Probes are test doubles; nothing here
// is evidence about a real platform.
import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITIES,
  CapabilityUnavailableError,
  detectCapabilities,
  hasCapability,
  requireCapability,
  type PlatformAdapter,
} from '../staging/bridge-core/platform/capabilities.ts';

describe('detectCapabilities', () => {
  it('reports every capability; one without a probe is unavailable', async () => {
    const snapshot = await detectCapabilities({ kind: 'web', probes: { webPush: () => true } });
    expect(Object.keys(snapshot.capabilities).sort()).toEqual([...CAPABILITIES].sort());
    expect(snapshot.kind).toBe('web');
    expect(snapshot.capabilities.webPush).toBe('available');
    expect(snapshot.capabilities.secureKeyStorage).toBe('unavailable');
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.capabilities)).toBe(true);
  });

  it('maps sync and async booleans, and treats every other outcome as unknown', async () => {
    const adapter: PlatformAdapter = {
      kind: 'mobile-react-native',
      probes: {
        secureKeyStorage: async () => true,
        encryptedLocalDatabase: () => false,
        nativePush: () => { throw new Error('bridge missing'); },
        backgroundAudio: async () => { throw new Error('rejected'); },
        callIntegration: (() => 'yes') as unknown as () => boolean,
        deepLinks: (() => undefined) as unknown as () => boolean,
        biometricUnlock: () => new Promise<boolean>(() => undefined),
      },
    };
    const { capabilities } = await detectCapabilities(adapter, 10);
    expect(capabilities).toMatchObject({
      secureKeyStorage: 'available',
      encryptedLocalDatabase: 'unavailable',
      nativePush: 'unknown',
      backgroundAudio: 'unknown',
      callIntegration: 'unknown',
      deepLinks: 'unknown',
      biometricUnlock: 'unknown',
      webPush: 'unavailable',
    });
  });

  it('runs each probe exactly once', async () => {
    const probe = vi.fn(() => true);
    await detectCapabilities({ kind: 'desktop-electron', probes: { appUpdate: probe } });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown platform kind and an invalid timeout', async () => {
    await expect(detectCapabilities({ kind: 'tv' as never, probes: {} })).rejects.toThrow('Invalid platform kind');
    await expect(detectCapabilities({ kind: 'web', probes: {} }, 0)).rejects.toThrow('Invalid capability probe timeout');
  });
});

describe('hasCapability / requireCapability', () => {
  it('only a positively available capability passes; unknown fails closed', async () => {
    const snapshot = await detectCapabilities({
      kind: 'mobile-capacitor',
      probes: { nativePush: () => true, secureKeyStorage: () => { throw new Error('x'); } },
    });
    expect(hasCapability(snapshot, 'nativePush')).toBe(true);
    expect(hasCapability(snapshot, 'secureKeyStorage')).toBe(false);
    expect(hasCapability(snapshot, 'screenShare')).toBe(false);

    expect(() => requireCapability(snapshot, 'nativePush')).not.toThrow();
    const unknown = (() => { try { requireCapability(snapshot, 'secureKeyStorage'); } catch (error) { return error; } return null; })();
    expect(unknown).toBeInstanceOf(CapabilityUnavailableError);
    expect(unknown).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE', capability: 'secureKeyStorage', state: 'unknown' });
    expect(() => requireCapability(snapshot, 'screenShare')).toThrow('Capability "screenShare" is unavailable');
  });

  it('a snapshot missing a capability entry fails closed', () => {
    const partial = { kind: 'web', capabilities: {} } as unknown as Parameters<typeof requireCapability>[0];
    expect(() => requireCapability(partial, 'deepLinks')).toThrow('Capability "deepLinks" is unknown');
    expect(hasCapability(partial, 'deepLinks')).toBe(false);
  });
});
