/**
 * P8 native migration feature flags: definitions, resolution order and rollback.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). The flags are
 * DEFINED here; no code path reads them yet, and no remote-configuration source
 * exists. Every flag is off by default, so shipping this file changes nothing.
 *
 * Why flags at all: ADR-0014 keeps the Capacitor clients until the React Native
 * client passes real-device acceptance. Each native replacement therefore needs
 * (a) an off-by-default switch, (b) a way to turn it off again without a release,
 * and (c) a stated fallback that still works when it is off.
 *
 * Resolution order, strongest first:
 *   1. kill switch        → OFF. An operator's emergency stop always wins.
 *   2. missing capability → OFF. A flag cannot enable what the platform lacks or
 *                           could not confirm (`unknown` counts as missing).
 *   3. remote value       → a strict boolean from configuration.
 *   4. default            → OFF for every flag below.
 * Unknown flag names and non-boolean values are ignored: a malformed
 * configuration can only leave a feature off, never turn one on.
 */
import type { Capability, CapabilitySnapshot } from './capabilities.ts';

export interface FeatureFlagDefinition {
  description: string;
  /** Capabilities that must be `available` for the flag to take effect. */
  requires: readonly Capability[];
  /** What serves the user when the flag is off (the rollback path). */
  fallback: string;
}

export const NATIVE_FEATURE_FLAGS = {
  'native.rn-shell': {
    description: 'React Native application shell instead of the Capacitor WebView shell.',
    requires: ['deepLinks'],
    fallback: 'Capacitor shell (current production mobile client).',
  },
  'native.sqlite-store': {
    description: 'Encrypted SQLite record backend for the local-first store.',
    requires: ['secureKeyStorage', 'encryptedLocalDatabase'],
    fallback: 'IndexedDB record backend with the existing key provider.',
  },
  'native.hardware-keys': {
    description: 'Local-first keys wrapped by Keychain / Android Keystore through a native module.',
    requires: ['secureKeyStorage'],
    fallback: 'Existing local-first key provider (Capacitor plugin on iOS, WebCrypto elsewhere).',
  },
  'native.push': {
    description: 'Native push registration and routing (APNs / FCM) from the native shell.',
    requires: ['nativePush'],
    fallback: 'Existing Capacitor push registration, or Web Push where supported.',
  },
  'native.call-integration': {
    description: 'CallKit / Telecom ConnectionService call surface.',
    requires: ['callIntegration', 'backgroundAudio'],
    fallback: 'In-app call UI without OS call integration.',
  },
} as const satisfies Record<string, FeatureFlagDefinition>;

export type NativeFeatureFlag = keyof typeof NATIVE_FEATURE_FLAGS;

export const NATIVE_FEATURE_FLAG_NAMES = Object.keys(NATIVE_FEATURE_FLAGS) as NativeFeatureFlag[];

export type FlagSource = 'kill-switch' | 'missing-capability' | 'remote' | 'default';

export interface ResolvedFlag {
  enabled: boolean;
  source: FlagSource;
}

export interface FlagInputs {
  /** Remote configuration: flag name → value. Untrusted; validated here. */
  remote?: unknown;
  /** Flags forced off by an operator. Untrusted; validated here. */
  killSwitch?: unknown;
}

function booleanEntries(value: unknown): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'boolean') out.set(key, entry);
  }
  return out;
}

function stringList(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
}

export function resolveFeatureFlags(
  inputs: FlagInputs,
  snapshot: CapabilitySnapshot,
): Record<NativeFeatureFlag, ResolvedFlag> {
  const remote = booleanEntries(inputs.remote);
  const killed = stringList(inputs.killSwitch);
  const resolved = {} as Record<NativeFeatureFlag, ResolvedFlag>;

  for (const name of NATIVE_FEATURE_FLAG_NAMES) {
    const definition: FeatureFlagDefinition = NATIVE_FEATURE_FLAGS[name];
    const requested = remote.get(name);
    if (killed.has(name)) {
      resolved[name] = { enabled: false, source: 'kill-switch' };
    } else if (requested === true && definition.requires.some((capability) => snapshot.capabilities[capability] !== 'available')) {
      resolved[name] = { enabled: false, source: 'missing-capability' };
    } else if (requested !== undefined) {
      resolved[name] = { enabled: requested, source: 'remote' };
    } else {
      resolved[name] = { enabled: false, source: 'default' };
    }
  }
  return resolved;
}

export function isFlagEnabled(resolved: Record<NativeFeatureFlag, ResolvedFlag>, name: NativeFeatureFlag): boolean {
  return resolved[name]?.enabled === true;
}

/**
 * Lifecycle rule for a running session: **a flag may turn OFF at any time, but
 * may turn ON only at the next start.**
 *
 * Why: turning a native replacement off mid-session is the rollback path and must
 * be immediate (the fallback is, by definition, still present). Turning one ON
 * mid-session would swap the storage, key or push implementation underneath live
 * state — for example a store that was opened with one backend and is then asked
 * to continue with another. That transition is only defined at start-up.
 *
 * `active` is what the session started with; `next` is a later resolution
 * (new remote configuration, an operator's kill switch, a capability that went
 * away). The result is what the session should use from now on.
 */
export interface FlagReconciliation {
  flags: Record<NativeFeatureFlag, ResolvedFlag>;
  /** Flags switched off now (rollback applied immediately). */
  disabledNow: NativeFeatureFlag[];
  /** Flags that would turn on; they stay off until the next start. */
  pendingRestart: NativeFeatureFlag[];
}

export function reconcileFlagUpdate(
  active: Record<NativeFeatureFlag, ResolvedFlag>,
  next: Record<NativeFeatureFlag, ResolvedFlag>,
): FlagReconciliation {
  const flags = {} as Record<NativeFeatureFlag, ResolvedFlag>;
  const disabledNow: NativeFeatureFlag[] = [];
  const pendingRestart: NativeFeatureFlag[] = [];

  for (const name of NATIVE_FEATURE_FLAG_NAMES) {
    const wasOn = active[name]?.enabled === true;
    const wantsOn = next[name]?.enabled === true;
    if (wasOn && !wantsOn) {
      // A missing or malformed entry in `next` also lands here: unknown means off.
      flags[name] = { enabled: false, source: next[name]?.source ?? 'default' };
      disabledNow.push(name);
    } else if (!wasOn && wantsOn) {
      flags[name] = active[name] ?? { enabled: false, source: 'default' };
      pendingRestart.push(name);
    } else {
      flags[name] = active[name] ?? { enabled: false, source: 'default' };
    }
  }
  return { flags, disabledNow, pendingRestart };
}
