// client/js/core/spaces/space-model.ts — Bridge Spaces (D10-16, MR-5C).
//
// A space is one way of using Bridge, saved under a name: for games, for work, for study and so on.
// Each holds its own look (theme, layout, how dense and how large), the parts of the app it shows,
// how it notifies and sounds, the status it sets, how much motion and effect it spends, its own
// keyboard shortcuts, the small widgets and pinned places of its bar, and the workflows it can run.
//
// Kept on this device. A person can choose to keep the list in step across their devices; what one
// device changes only for itself (a device override) never leaves it.
//
// This file decides and normalizes. It touches neither the page nor the network, so it can be tested.

import type { ThemeId } from '../theme-store.ts';
import type { BridgeLayoutMode } from '../layout-prefs.ts';
import type { TextSize, UiDensity } from '../product-preferences.ts';

export const SPACE_KINDS = ['gaming', 'work', 'study', 'social', 'creator', 'streaming', 'focus', 'minimal', 'custom'] as const;
export type SpaceKind = typeof SPACE_KINDS[number];

const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight', 'contrast'] as const;
const LAYOUTS = ['classic', 'focus', 'compact'] as const;
const TEXT_SIZES = ['classic', 'standard', 'large', 'larger'] as const;

export type SpaceTheme = ThemeId | 'system';

/** Parts of the app a space can show or leave out. Each still works from the command palette. */
export const SPACE_MODULES = ['pins', 'pages', 'channelSearch', 'voiceMessages', 'scheduledMessages'] as const;
export type SpaceModule = typeof SPACE_MODULES[number];

/** The small things a space bar can hold, in the order the person puts them. */
export const SPACE_WIDGETS = ['clock', 'timer', 'voice', 'notes', 'inbox'] as const;
export type SpaceWidget = typeof SPACE_WIDGETS[number];

export const PERFORMANCE_PROFILES = ['smooth', 'balanced', 'saver'] as const;
export type PerformanceProfile = typeof PERFORMANCE_PROFILES[number];

export const PRESENCE_CHOICES = ['keep', 'online', 'idle', 'dnd', 'offline'] as const;
export type PresenceChoice = typeof PRESENCE_CHOICES[number];

export const NOTIFY_SOUNDS = ['message', 'mention', 'call', 'connectLost', 'connectBack', 'voiceJoin', 'voiceLeave'] as const;
export type NotifySound = typeof NOTIFY_SOUNDS[number];

/** What a space shortcut can do. Each runs something the app already offers. */
export const SHORTCUT_ACTIONS = [
  'commandPalette', 'globalSearch', 'inbox', 'friends', 'directMessages', 'saved',
  'toggleMute', 'toggleDeafen', 'leaveVoice', 'nextSpace', 'leaveSpace',
] as const;
export type ShortcutAction = typeof SHORTCUT_ACTIONS[number];

export interface PinnedPlace {
  kind: 'channel' | 'server' | 'dm';
  id: string;
  /** For a channel: the community it is in. */
  serverId?: string;
  label: string;
}

export interface SpaceWorkflow {
  serverId: string;
  workflowId: string;
  label: string;
}

export interface Space {
  id: string;
  name: string;
  kind: SpaceKind;
  theme: SpaceTheme;
  layout: { mode: BridgeLayoutMode; density: UiDensity; textSize: TextSize; memberList: boolean };
  widgets: SpaceWidget[];
  pinned: PinnedPlace[];
  modules: Record<SpaceModule, boolean>;
  notifications: {
    /** Nothing sounds or pops up on this device while the space is on. */
    dnd: boolean;
    quiet: { enabled: boolean; start: string; end: string };
    /** Messages in channels sound too, not only direct messages and mentions. */
    channelMessages: boolean;
    /** A short line on the screen for each cue. */
    show: boolean;
  };
  presence: PresenceChoice;
  audio: { volume: number; sounds: Record<NotifySound, boolean>; vibrate: boolean };
  performance: PerformanceProfile;
  /** Action → key combination, as "Alt+1" or "Ctrl+Shift+F". */
  shortcuts: Partial<Record<ShortcutAction, string>>;
  workflows: SpaceWorkflow[];
  updatedAt: number;
}

/** What one device changes for itself. Never kept in step with other devices. */
export interface DeviceOverride {
  layout?: Partial<Space['layout']>;
  performance?: PerformanceProfile;
  audio?: { volume?: number; vibrate?: boolean };
  widgets?: SpaceWidget[];
}

export const LIMITS = {
  spaces: 12,
  name: 40,
  widgets: SPACE_WIDGETS.length,
  pinned: 12,
  label: 60,
  workflows: 6,
  id: 64,
} as const;

const ALL_SOUNDS = (on: boolean): Record<NotifySound, boolean> =>
  Object.fromEntries(NOTIFY_SOUNDS.map((k) => [k, on])) as Record<NotifySound, boolean>;
const ALL_MODULES = (on: boolean): Record<SpaceModule, boolean> =>
  Object.fromEntries(SPACE_MODULES.map((k) => [k, on])) as Record<SpaceModule, boolean>;

type Preset = Omit<Space, 'id' | 'name' | 'updatedAt' | 'pinned' | 'workflows'>;

const BASE: Preset = {
  kind: 'custom',
  theme: 'system',
  layout: { mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true },
  widgets: ['clock'],
  modules: ALL_MODULES(true),
  notifications: { dnd: false, quiet: { enabled: false, start: '22:00', end: '08:00' }, channelMessages: false, show: true },
  presence: 'keep',
  audio: { volume: 60, sounds: ALL_SOUNDS(true), vibrate: false },
  performance: 'balanced',
  shortcuts: {},
};

function preset(kind: SpaceKind, over: Partial<Preset>): Preset {
  return {
    ...BASE, ...over, kind,
    layout: { ...BASE.layout, ...over.layout },
    notifications: { ...BASE.notifications, ...over.notifications, quiet: { ...BASE.notifications.quiet, ...over.notifications?.quiet } },
    audio: { ...BASE.audio, ...over.audio, sounds: { ...BASE.audio.sounds, ...over.audio?.sounds } },
    modules: { ...BASE.modules, ...over.modules },
  };
}

/** What each kind of space starts with. Every value can be changed afterwards. */
export const PRESETS: Record<SpaceKind, Preset> = {
  gaming: preset('gaming', {
    theme: 'amoled', layout: { mode: 'classic', density: 'compact', textSize: 'standard', memberList: true },
    widgets: ['voice', 'clock'], performance: 'smooth',
    modules: { ...ALL_MODULES(true), pages: false, scheduledMessages: false },
    audio: { volume: 70, sounds: { ...ALL_SOUNDS(true), message: false }, vibrate: false },
    shortcuts: { toggleMute: 'Alt+M', toggleDeafen: 'Alt+D' },
  }),
  work: preset('work', {
    theme: 'light', layout: { mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true },
    widgets: ['clock', 'inbox', 'notes'], notifications: { ...BASE.notifications, channelMessages: false },
    shortcuts: { inbox: 'Alt+I', globalSearch: 'Alt+F' },
  }),
  study: preset('study', {
    theme: 'midnight', layout: { mode: 'focus', density: 'comfortable', textSize: 'large', memberList: false },
    widgets: ['timer', 'notes'], presence: 'dnd',
    notifications: { ...BASE.notifications, quiet: { enabled: true, start: '22:00', end: '08:00' } },
    audio: { volume: 40, sounds: { ...ALL_SOUNDS(false), mention: true, call: true }, vibrate: false },
    modules: { ...ALL_MODULES(true), voiceMessages: false },
  }),
  social: preset('social', {
    theme: 'aurora', widgets: ['inbox', 'voice'],
    notifications: { ...BASE.notifications, channelMessages: true },
  }),
  creator: preset('creator', {
    theme: 'dark', widgets: ['notes', 'clock'],
    modules: ALL_MODULES(true),
    shortcuts: { commandPalette: 'Alt+K' },
  }),
  streaming: preset('streaming', {
    theme: 'dark', layout: { mode: 'compact', density: 'compact', textSize: 'standard', memberList: false },
    widgets: ['voice', 'clock'], performance: 'smooth',
    // A stream shows the screen: what pops up would show to everybody watching.
    notifications: { ...BASE.notifications, show: false },
    audio: { volume: 50, sounds: { ...ALL_SOUNDS(false), call: true, connectLost: true, connectBack: true }, vibrate: false },
    shortcuts: { toggleMute: 'Alt+M' },
  }),
  focus: preset('focus', {
    theme: 'system', layout: { mode: 'focus', density: 'comfortable', textSize: 'standard', memberList: false },
    widgets: ['timer'], presence: 'dnd',
    notifications: { ...BASE.notifications, dnd: true },
    modules: { ...ALL_MODULES(false), pins: true },
    performance: 'saver',
  }),
  minimal: preset('minimal', {
    layout: { mode: 'compact', density: 'compact', textSize: 'standard', memberList: false },
    widgets: [], modules: ALL_MODULES(false), performance: 'saver',
  }),
  custom: preset('custom', {}),
};

function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function oneOf<T extends string>(value: unknown, list: readonly T[], fallback: T): T {
  return typeof value === 'string' && (list as readonly string[]).includes(value) ? value as T : fallback;
}
function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}
function time(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function volume(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && value !== null && value !== '' ? Math.round(Math.min(100, Math.max(0, n))) : fallback;
}
function widgets(value: unknown, fallback: SpaceWidget[]): SpaceWidget[] {
  if (!Array.isArray(value)) return [...fallback];
  const out: SpaceWidget[] = [];
  for (const w of value) if ((SPACE_WIDGETS as readonly unknown[]).includes(w) && !out.includes(w as SpaceWidget)) out.push(w as SpaceWidget);
  return out.slice(0, LIMITS.widgets);
}

export function newSpaceId(): string {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return `sp_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** A space of a kind, with its preset values. */
export function makeSpace(kind: SpaceKind, name: string, now = Date.now()): Space {
  const p = PRESETS[kind];
  const made = normalizeSpace({ ...(JSON.parse(JSON.stringify(p)) as Preset), id: newSpaceId(), name: name.trim().slice(0, LIMITS.name) || kind, pinned: [], workflows: [], updatedAt: now });
  // A preset with a name is always valid.
  return made as Space;
}

/** Reads a space from anywhere (this device, another device, a file) and keeps only what is valid. */
export function normalizeSpace(value: unknown): Space | null {
  const raw = record(value);
  const id = str(raw.id, LIMITS.id);
  const name = str(raw.name, LIMITS.name);
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(id) || !name) return null;
  const kind = oneOf(raw.kind, SPACE_KINDS, 'custom');
  const base = PRESETS[kind];
  const layout = record(raw.layout);
  const notifications = record(raw.notifications);
  const quiet = record(notifications.quiet);
  const audio = record(raw.audio);
  const sounds = record(audio.sounds);
  const modules = record(raw.modules);
  const shortcuts = record(raw.shortcuts);
  const takenCombos = new Set<string>();
  const keptShortcuts: Partial<Record<ShortcutAction, string>> = {};
  for (const action of SHORTCUT_ACTIONS) {
    const combo = normalizeCombo(shortcuts[action]);
    if (combo && !refusedCombo(combo) && !takenCombos.has(combo)) { keptShortcuts[action] = combo; takenCombos.add(combo); }
  }
  const pinned: PinnedPlace[] = [];
  for (const p of Array.isArray(raw.pinned) ? raw.pinned : []) {
    const r = record(p);
    const pk = oneOf(r.kind, ['channel', 'server', 'dm'] as const, 'channel');
    const pid = str(r.id, LIMITS.id);
    const label = str(r.label, LIMITS.label);
    const serverId = str(r.serverId, LIMITS.id);
    if (!pid || !label || (pk === 'channel' && !serverId)) continue;
    if (pinned.some((q) => q.kind === pk && q.id === pid)) continue;
    pinned.push(pk === 'channel' ? { kind: pk, id: pid, serverId, label } : { kind: pk, id: pid, label });
    if (pinned.length >= LIMITS.pinned) break;
  }
  const workflows: SpaceWorkflow[] = [];
  for (const w of Array.isArray(raw.workflows) ? raw.workflows : []) {
    const r = record(w);
    const serverId = str(r.serverId, LIMITS.id);
    const workflowId = str(r.workflowId, LIMITS.id);
    const label = str(r.label, LIMITS.label);
    if (!serverId || !workflowId || !label || workflows.some((q) => q.workflowId === workflowId)) continue;
    workflows.push({ serverId, workflowId, label });
    if (workflows.length >= LIMITS.workflows) break;
  }
  const updatedAt = Number(raw.updatedAt);
  return {
    id, name, kind,
    theme: oneOf(raw.theme, ['system', ...THEMES] as const, base.theme),
    layout: {
      mode: oneOf(layout.mode, LAYOUTS, base.layout.mode),
      density: oneOf(layout.density, ['comfortable', 'compact'] as const, base.layout.density),
      textSize: oneOf(layout.textSize, TEXT_SIZES, base.layout.textSize),
      memberList: bool(layout.memberList, base.layout.memberList),
    },
    widgets: widgets(raw.widgets, base.widgets),
    pinned,
    modules: Object.fromEntries(SPACE_MODULES.map((m) => [m, bool(modules[m], base.modules[m])])) as Record<SpaceModule, boolean>,
    notifications: {
      dnd: bool(notifications.dnd, base.notifications.dnd),
      quiet: {
        enabled: bool(quiet.enabled, base.notifications.quiet.enabled),
        start: time(quiet.start, base.notifications.quiet.start),
        end: time(quiet.end, base.notifications.quiet.end),
      },
      channelMessages: bool(notifications.channelMessages, base.notifications.channelMessages),
      show: bool(notifications.show, base.notifications.show),
    },
    presence: oneOf(raw.presence, PRESENCE_CHOICES, base.presence),
    audio: {
      volume: volume(audio.volume, base.audio.volume),
      sounds: Object.fromEntries(NOTIFY_SOUNDS.map((k) => [k, bool(sounds[k], base.audio.sounds[k])])) as Record<NotifySound, boolean>,
      vibrate: bool(audio.vibrate, base.audio.vibrate),
    },
    performance: oneOf(raw.performance, PERFORMANCE_PROFILES, base.performance),
    shortcuts: keptShortcuts,
    workflows,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0,
  };
}

export function normalizeOverride(value: unknown): DeviceOverride {
  const raw = record(value);
  const out: DeviceOverride = {};
  const layout = record(raw.layout);
  const kept: Partial<Space['layout']> = {};
  if ((LAYOUTS as readonly unknown[]).includes(layout.mode)) kept.mode = layout.mode as BridgeLayoutMode;
  if (layout.density === 'compact' || layout.density === 'comfortable') kept.density = layout.density;
  if ((TEXT_SIZES as readonly unknown[]).includes(layout.textSize)) kept.textSize = layout.textSize as TextSize;
  if (typeof layout.memberList === 'boolean') kept.memberList = layout.memberList;
  if (Object.keys(kept).length) out.layout = kept;
  if ((PERFORMANCE_PROFILES as readonly unknown[]).includes(raw.performance)) out.performance = raw.performance as PerformanceProfile;
  const audio = record(raw.audio);
  const a: { volume?: number; vibrate?: boolean } = {};
  if (audio.volume !== undefined && audio.volume !== null && Number.isFinite(Number(audio.volume))) a.volume = volume(audio.volume, 0);
  if (typeof audio.vibrate === 'boolean') a.vibrate = audio.vibrate;
  if (Object.keys(a).length) out.audio = a;
  if (Array.isArray(raw.widgets)) out.widgets = widgets(raw.widgets, []);
  return out;
}

/** The space as this device uses it: the shared values with what this device changed for itself. */
export function effectiveSpace(space: Space, override: DeviceOverride | undefined): Space {
  if (!override) return space;
  return {
    ...space,
    layout: { ...space.layout, ...override.layout },
    performance: override.performance ?? space.performance,
    audio: { ...space.audio, ...override.audio, sounds: space.audio.sounds },
    widgets: override.widgets ?? space.widgets,
  };
}

// ── Keyboard combinations ────────────────────────────────────────────────

const MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;
const KEY_NAMES: Record<string, string> = { ' ': 'Space', Esc: 'Escape', Del: 'Delete' };
const NAMED_KEYS = ['Space', 'Escape', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

/** "alt + shift + f" → "Alt+Shift+F". Null when it is not one key with its modifiers. */
export function normalizeCombo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parts = value.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const mods = new Set<string>();
  let key = '';
  for (const part of parts) {
    const mod = MODIFIERS.find((m) => m.toLowerCase() === part.toLowerCase() || (m === 'Ctrl' && part.toLowerCase() === 'control') || (m === 'Meta' && /^(cmd|command|win)$/i.test(part)));
    if (mod) { mods.add(mod); continue; }
    if (key) return null;
    const named = KEY_NAMES[part] ?? part;
    if (/^[a-z0-9]$/i.test(named)) key = named.toUpperCase();
    else if (/^F(?:[1-9]|1[0-2])$/i.test(named)) key = named.toUpperCase();
    else if (/^[[\]\\;',./`=-]$/.test(named)) key = named;
    else {
      const name = NAMED_KEYS.find((n) => n.toLowerCase() === named.toLowerCase());
      if (!name) return null;
      key = name;
    }
  }
  if (!key) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join('+');
}

/** The combination a key press makes, in the same form. */
export function comboOfEvent(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'code'>): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
  // With Alt (and on a Mac with Option) the key is often another letter; the code is the key itself.
  const fromCode = /^Key([A-Z])$/.exec(e.code ?? '')?.[1] ?? /^Digit(\d)$/.exec(e.code ?? '')?.[1];
  const key = (e.altKey && fromCode) ? fromCode : e.key;
  const parts = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', key].filter(Boolean).join('+');
  return normalizeCombo(parts);
}

/** What the browser, the system or Bridge itself already does with these, so a space cannot take them. */
const RESERVED = new Set([
  'Ctrl+K', 'Meta+K', 'Ctrl+Shift+M', 'Ctrl+Shift+D',
  'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+R', 'Ctrl+L', 'Ctrl+Q', 'Ctrl+P', 'Ctrl+S', 'Ctrl+F',
  'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+A', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z', 'Ctrl+Shift+T', 'Ctrl+Shift+N', 'Ctrl+Shift+I',
  'Meta+W', 'Meta+T', 'Meta+N', 'Meta+R', 'Meta+L', 'Meta+Q', 'Meta+P', 'Meta+S', 'Meta+F', 'Meta+H', 'Meta+M',
  'Meta+C', 'Meta+V', 'Meta+X', 'Meta+A', 'Meta+Z', 'Meta+Shift+Z',
  'Alt+F4', 'Alt+Tab', 'F5', 'F11', 'F12', 'Escape',
]);

/** Why a combination cannot be a space shortcut, or null when it can. */
export function refusedCombo(combo: string): 'reserved' | 'needs_modifier' | null {
  if (RESERVED.has(combo)) return 'reserved';
  const key = combo.split('+').pop() ?? '';
  const hasModifier = /^(Ctrl|Alt|Meta)\+/.test(combo);
  if (!hasModifier && !/^F(?:[1-9]|1[0-2])$/.test(key)) return 'needs_modifier';
  return null;
}

/** The action a key combination starts in this space, if any. */
export function actionOfCombo(space: Pick<Space, 'shortcuts'>, combo: string): ShortcutAction | null {
  for (const action of SHORTCUT_ACTIONS) if (space.shortcuts[action] === combo) return action;
  return null;
}
