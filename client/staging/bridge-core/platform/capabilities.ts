/**
 * P8 platform capability contract (web, Electron desktop, Capacitor, React Native).
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). No shell, store
 * or component reads this module yet. Probes for today's clients are in
 * `browser-adapter.ts`; there is none for React Native.
 *
 * Why it exists: ADR-0014 keeps one TypeScript core across platforms and injects
 * platform services. Shared code must ask "can this platform do X?" through one
 * contract instead of testing `window.Capacitor` or the user agent in many places
 * (the coupling measured in docs/P8_CLIENT_READINESS_PLAN.md § 1).
 *
 * Rules:
 *   - This module touches no global: no `window`, `document` or `navigator`. A
 *     platform adapter supplies probes; the module runs unchanged in Node and in a
 *     React Native runtime.
 *   - Three states, not two. A probe that throws or does not answer in time is
 *     `unknown`, and `unknown` is NOT `available`: a security-relevant capability
 *     (hardware key storage, an encrypted database) must never be assumed.
 *   - A capability without a probe is `unavailable` on that platform.
 */

export type PlatformKind = 'web' | 'desktop-electron' | 'mobile-capacitor' | 'mobile-react-native';

export const CAPABILITIES = [
  /** Keys held by the OS (Keychain, Android Keystore, DPAPI/libsecret), not readable by page script. */
  'secureKeyStorage',
  /** A local database whose content is encrypted at rest with a key from secure storage. */
  'encryptedLocalDatabase',
  'webPush',
  'nativePush',
  /** Audio continues when the app is in the background. */
  'backgroundAudio',
  /** OS call UI (CallKit, Telecom ConnectionService). */
  'callIntegration',
  'deepLinks',
  'screenShare',
  'appUpdate',
  'biometricUnlock',
] as const;

export type Capability = typeof CAPABILITIES[number];
export type CapabilityState = 'available' | 'unavailable' | 'unknown';

export type CapabilityProbe = () => boolean | Promise<boolean>;

export interface PlatformAdapter {
  kind: PlatformKind;
  probes: Partial<Record<Capability, CapabilityProbe>>;
}

export interface CapabilitySnapshot {
  kind: PlatformKind;
  capabilities: Readonly<Record<Capability, CapabilityState>>;
}

export class CapabilityUnavailableError extends Error {
  readonly code = 'CAPABILITY_UNAVAILABLE';
  constructor(readonly capability: Capability, readonly state: Exclude<CapabilityState, 'available'>) {
    super(`Capability "${capability}" is ${state}`);
    this.name = 'CapabilityUnavailableError';
  }
}

const PLATFORM_KINDS: readonly PlatformKind[] = ['web', 'desktop-electron', 'mobile-capacitor', 'mobile-react-native'];

async function runProbe(probe: CapabilityProbe, timeoutMs: number): Promise<CapabilityState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CapabilityState>((resolve) => { timer = setTimeout(() => resolve('unknown'), timeoutMs); });
  try {
    const answer = Promise.resolve()
      .then(probe)
      // Only a strict boolean is an answer; anything else is a broken probe.
      .then((value): CapabilityState => (value === true ? 'available' : value === false ? 'unavailable' : 'unknown'))
      .catch((): CapabilityState => 'unknown');
    return await Promise.race([answer, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Runs every probe once, in parallel, each bounded by `timeoutMs`. */
export async function detectCapabilities(adapter: PlatformAdapter, timeoutMs = 2_000): Promise<CapabilitySnapshot> {
  if (!PLATFORM_KINDS.includes(adapter.kind)) throw new TypeError('Invalid platform kind');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid capability probe timeout');
  const states = await Promise.all(CAPABILITIES.map((capability) => {
    const probe = adapter.probes[capability];
    return typeof probe === 'function' ? runProbe(probe, timeoutMs) : Promise.resolve<CapabilityState>('unavailable');
  }));
  const capabilities = {} as Record<Capability, CapabilityState>;
  CAPABILITIES.forEach((capability, index) => { capabilities[capability] = states[index] ?? 'unknown'; });
  return Object.freeze({ kind: adapter.kind, capabilities: Object.freeze(capabilities) });
}

export function hasCapability(snapshot: CapabilitySnapshot, capability: Capability): boolean {
  return snapshot.capabilities[capability] === 'available';
}

/** Throws unless the capability is positively available; `unknown` fails closed. */
export function requireCapability(snapshot: CapabilitySnapshot, capability: Capability): void {
  const state = snapshot.capabilities[capability] ?? 'unknown';
  if (state !== 'available') throw new CapabilityUnavailableError(capability, state);
}
