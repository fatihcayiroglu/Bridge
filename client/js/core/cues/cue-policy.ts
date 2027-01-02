// client/js/core/cues/cue-policy.ts
//
// What a cue does: whether it sounds, shows, is said to a screen reader or
// makes a phone vibrate. Kept on this device only, like the device's quiet
// hours (notification-device-policy.ts), and decided here without a browser so
// that it can be tested.
//
// Accessible alternatives (D10-42-15): every cue that sounds can also be shown
// on the screen and said by a screen reader, and each of those can be on while
// the sound is off. Somebody who cannot hear loses nothing that a sound says.

import { CUE_KINDS, type CueKind } from './cue-tones.ts';
import { isQuietHoursActive, type NotificationDevicePolicy } from '../notifications/notification-device-policy.ts';

export interface CuePrefs {
  /** 0..100. */
  volume: number;
  /** Which cues may sound. */
  sound: Record<CueKind, boolean>;
  /** A message in a channel sounds too, not only direct messages and mentions. */
  channelMessages: boolean;
  /** A short line on the screen for each cue. */
  show: boolean;
  /** The same line said by a screen reader. */
  announce: boolean;
  /** Phones vibrate for mentions, direct messages and calls. */
  vibrate: boolean;
}

export const CUE_PREFS_KEY = 'bridge_cues_v1';

export const DEFAULT_CUE_PREFS: CuePrefs = {
  volume: 60,
  sound: {
    message: true, mention: true, call: true,
    connectLost: true, connectBack: true, voiceJoin: true, voiceLeave: true,
  },
  channelMessages: false,
  show: true,
  announce: true,
  vibrate: false,
};

export function normalizeCuePrefs(value: unknown): CuePrefs {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<CuePrefs> & { sound?: Record<string, unknown> };
  const sound = { ...DEFAULT_CUE_PREFS.sound };
  for (const kind of CUE_KINDS) {
    if (typeof raw.sound?.[kind] === 'boolean') sound[kind] = raw.sound[kind] as boolean;
  }
  const volume = Number(raw.volume);
  const flag = (key: 'channelMessages' | 'show' | 'announce' | 'vibrate') =>
    typeof raw[key] === 'boolean' ? raw[key] as boolean : DEFAULT_CUE_PREFS[key];
  return {
    volume: Number.isFinite(volume) ? Math.round(Math.min(100, Math.max(0, volume))) : DEFAULT_CUE_PREFS.volume,
    sound,
    channelMessages: flag('channelMessages'),
    show: flag('show'),
    announce: flag('announce'),
    vibrate: flag('vibrate'),
  };
}

export function loadCuePrefs(storage?: Pick<Storage, 'getItem'>): CuePrefs {
  // Reading localStorage itself can throw SecurityError in privacy-restricted browsers.
  try { return normalizeCuePrefs(JSON.parse((storage ?? globalThis.localStorage)?.getItem(CUE_PREFS_KEY) ?? 'null')); }
  catch { return normalizeCuePrefs(null); }
}

export function saveCuePrefs(prefs: CuePrefs, storage?: Pick<Storage, 'setItem'>): CuePrefs {
  const normalized = normalizeCuePrefs(prefs);
  try { (storage ?? globalThis.localStorage)?.setItem(CUE_PREFS_KEY, JSON.stringify(normalized)); }
  catch { /* storage access can be denied, including the localStorage property getter */ }
  globalThis.dispatchEvent?.(new CustomEvent('bridge:cue-prefs', { detail: normalized }));
  return normalized;
}

// ── Deciding ──────────────────────────────────────────────────────────────

export interface CueSituation {
  kind: CueKind;
  /** A channel message, not a direct one. Only sounds with `channelMessages`. */
  inChannel?: boolean;
  /** The window is in front and the person is looking at the conversation this is about. */
  seen?: boolean;
  /** Who it comes from (an account id): a priority contact gets through do not disturb and quiet hours (D10-23-04). */
  from?: string;
  /** The name the screen shows for them, kept for the summary after a quiet time (D10-23-03). Never message text. */
  who?: string;
}

const NOBODY: ReadonlySet<string> = new Set();

/** Whether this device keeps quiet now for a cue from `from`: do not disturb or quiet hours, unless a priority contact. */
export function silencedFor(
  device: NotificationDevicePolicy,
  from: string | undefined,
  priority: ReadonlySet<string> = NOBODY,
  clock: Date = new Date(),
): boolean {
  if (!(device.dnd || isQuietHoursActive(device, clock))) return false;
  return !(from && priority.has(from));
}

export interface CueOutcome {
  sound: boolean;
  show: boolean;
  announce: boolean;
  vibrate: boolean;
}

const NOTHING: CueOutcome = { sound: false, show: false, announce: false, vibrate: false };

/** The same cue again this soon only shows; it does not sound twice. */
export const SAME_CUE_MS = 1200;
/** No more than this many sounds in `BURST_MS`, whatever they are. */
export const BURST_SOUNDS = 4;
export const BURST_MS = 10_000;

const TOUCHES: ReadonlySet<CueKind> = new Set(['message', 'mention', 'call']);

/**
 * Remembers what sounded lately, so that a flood of messages or a connection
 * that flaps does not become a flood of sounds.
 */
export class CueGate {
  private last = new Map<CueKind, number>();
  private recent: number[] = [];

  decide(
    situation: CueSituation,
    prefs: CuePrefs,
    device: NotificationDevicePolicy,
    now: number,
    clock: Date = new Date(now),
    priority: ReadonlySet<string> = NOBODY,
  ): CueOutcome {
    const { kind } = situation;
    // What the person is looking at needs no cue at all.
    if (situation.seen && (kind === 'message' || kind === 'mention')) return NOTHING;
    if (situation.inChannel && kind === 'message' && !prefs.channelMessages) return NOTHING;

    const silenced = silencedFor(device, situation.from, priority, clock);
    let sound = prefs.sound[kind] && prefs.volume > 0 && !silenced;
    if (sound && kind !== 'call') {
      const before = this.last.get(kind);
      // Wall-clock corrections must not turn a future timestamp into an indefinite mute.
      if (before !== undefined && now >= before && now - before < SAME_CUE_MS) sound = false;
    }
    // Drop entries from the future after a system clock rollback, as well as expired ones.
    this.recent = this.recent.filter(at => now >= at && now - at < BURST_MS);
    if (sound && kind !== 'call' && this.recent.length >= BURST_SOUNDS) sound = false;
    if (sound) {
      this.last.set(kind, now);
      this.recent.push(now);
    }
    return {
      sound,
      show: prefs.show,
      announce: prefs.announce,
      vibrate: prefs.vibrate && !silenced && TOUCHES.has(kind),
    };
  }
}
