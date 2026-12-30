// client/js/core/spaces/space-store.ts — the person's spaces on this device, which one is on, and
// keeping the list in step with their other devices when they ask for it.
//
// Turning a space on sets the app's own settings (theme, layout, sounds, quiet hours, status and so
// on) through an ApplyTarget. The settings the person had before their first space are kept, so
// that leaving the spaces gives them back exactly.

import type { CuePrefs } from '../cues/cue-policy.ts';
import type { NotificationDevicePolicy } from '../notifications/notification-device-policy.ts';
import {
  LIMITS, SPACE_MODULES, effectiveSpace, normalizeOverride, normalizeSpace,
  type DeviceOverride, type PerformanceProfile, type PresenceChoice, type Space, type SpaceModule, type SpaceTheme,
} from './space-model.ts';
import type { BridgeLayoutMode } from '../layout-prefs.ts';
import type { TextSize, UiDensity } from '../product-preferences.ts';

export const SPACES_KEY = 'bridge_spaces_v1';
export const DEVICE_KEY = 'bridge_spaces_device_v1';

/** The settings the app had before a space was turned on. */
export interface Snapshot {
  theme: SpaceTheme;
  mode: BridgeLayoutMode;
  density: UiDensity;
  textSize: TextSize;
  memberList: boolean;
  cues: CuePrefs;
  device: NotificationDevicePolicy;
}

/** Where a space's values go. The real one is in space-target.ts; tests give their own. */
export interface ApplyTarget {
  read(): Snapshot;
  theme(theme: SpaceTheme): void;
  layout(mode: BridgeLayoutMode, density: UiDensity, textSize: TextSize, memberList: boolean): void;
  cues(prefs: CuePrefs): void;
  device(policy: NotificationDevicePolicy): void;
  presence(choice: Exclude<PresenceChoice, 'keep'>): Promise<boolean>;
  performance(profile: PerformanceProfile | null): void;
  modules(off: SpaceModule[]): void;
}

interface Stored {
  spaces: Space[];
  active: string | null;
  sync: boolean;
  /** The version of the list on the server this device last saw. */
  version: number;
  before: Snapshot | null;
  /** Spaces removed and when, so that another device does not bring them back. */
  removed: Removal[];
}

export interface Removal { id: string; at: number }
const KEEP_REMOVALS = 50;

type Listener = () => void;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function readStored(): Stored {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(storage()?.getItem(SPACES_KEY) ?? 'null') ?? {}; } catch { raw = {}; }
  const spaces = toSpaces(raw.spaces);
  const active = typeof raw.active === 'string' && spaces.some((s) => s.id === raw.active) ? raw.active : null;
  const version = Number(raw.version);
  return {
    spaces,
    active,
    sync: raw.sync === true,
    version: Number.isInteger(version) && version > 0 ? version : 0,
    before: raw.before && typeof raw.before === 'object' ? raw.before as Snapshot : null,
    removed: toRemovals(raw.removed),
  };
}

export function toRemovals(value: unknown): Removal[] {
  const out: Removal[] = [];
  for (const r of Array.isArray(value) ? value : []) {
    const id = typeof r?.id === 'string' ? r.id.slice(0, LIMITS.id) : '';
    const at = Number(r?.at);
    if (id && Number.isFinite(at) && at > 0 && !out.some((o) => o.id === id)) out.push({ id, at: Math.floor(at) });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, KEEP_REMOVALS);
}

function toSpaces(value: unknown): Space[] {
  const out: Space[] = [];
  for (const s of Array.isArray(value) ? value : []) {
    const space = normalizeSpace(s);
    if (space && !out.some((o) => o.id === space.id)) out.push(space);
    if (out.length >= LIMITS.spaces) break;
  }
  return out;
}

function readOverrides(): Record<string, DeviceOverride> {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(storage()?.getItem(DEVICE_KEY) ?? 'null') ?? {}; } catch { raw = {}; }
  const out: Record<string, DeviceOverride> = {};
  for (const [id, value] of Object.entries(raw ?? {})) {
    const o = normalizeOverride(value);
    if (Object.keys(o).length) out[id] = o;
  }
  return out;
}

export interface SyncApi {
  get(): Promise<{ spaces: unknown[]; removed: unknown[]; version: number } | null>;
  /** 'conflict' when the server holds a newer list than `version`; null when it could not be reached. */
  put(spaces: Space[], removed: Removal[], version: number): Promise<{ version: number } | 'conflict' | null>;
}

export class SpaceStore {
  private state: Stored;
  private overrides: Record<string, DeviceOverride>;
  private listeners = new Set<Listener>();

  constructor(private target: ApplyTarget, private api: SyncApi | null = null, private now: () => number = Date.now) {
    this.state = readStored();
    this.overrides = readOverrides();
  }

  get spaces(): readonly Space[] { return this.state.spaces; }
  get activeId(): string | null { return this.state.active; }
  get active(): Space | null { return this.state.spaces.find((s) => s.id === this.state.active) ?? null; }
  get syncing(): boolean { return this.state.sync; }
  /** The version of the list in the account that this device last saw. */
  get version(): number { return this.state.version; }

  override(id: string): DeviceOverride { return this.overrides[id] ?? {}; }

  /** The active space as this device uses it. */
  effective(): Space | null {
    const a = this.active;
    return a ? effectiveSpace(a, this.overrides[a.id]) : null;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private changed(): void {
    try { storage()?.setItem(SPACES_KEY, JSON.stringify(this.state)); } catch { /* storage off: holds until the page closes */ }
    for (const fn of [...this.listeners]) { try { fn(); } catch { /* one listener cannot stop the others */ } }
  }

  private savedOverrides(): void {
    try { storage()?.setItem(DEVICE_KEY, JSON.stringify(this.overrides)); } catch { /* as above */ }
  }

  /** Adds a space or changes one. Refuses a thirteenth. */
  save(input: Space): Space | null {
    const space = normalizeSpace({ ...input, updatedAt: this.now() });
    if (!space) return null;
    const at = this.state.spaces.findIndex((s) => s.id === space.id);
    if (at < 0 && this.state.spaces.length >= LIMITS.spaces) return null;
    const spaces = [...this.state.spaces];
    if (at < 0) spaces.push(space); else spaces[at] = space;
    this.state = { ...this.state, spaces };
    this.changed();
    if (space.id === this.state.active) void this.apply(space.id);
    void this.push();
    return space;
  }

  remove(id: string): void {
    if (!this.state.spaces.some((s) => s.id === id)) return;
    if (this.state.active === id) this.leave();
    this.state = {
      ...this.state,
      spaces: this.state.spaces.filter((s) => s.id !== id),
      removed: toRemovals([{ id, at: this.now() }, ...this.state.removed]),
    };
    delete this.overrides[id];
    this.savedOverrides();
    this.changed();
    void this.push();
  }

  move(id: string, by: -1 | 1): void {
    const spaces = [...this.state.spaces];
    const at = spaces.findIndex((s) => s.id === id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= spaces.length) return;
    [spaces[at], spaces[to]] = [spaces[to], spaces[at]];
    this.state = { ...this.state, spaces };
    this.changed();
    void this.push();
  }

  /** What this device changes for itself in a space. An empty override removes it. */
  setOverride(id: string, value: DeviceOverride): void {
    const o = normalizeOverride(value);
    if (Object.keys(o).length) this.overrides[id] = o; else delete this.overrides[id];
    this.savedOverrides();
    if (id === this.state.active) void this.apply(id);
    this.changed();
  }

  /** Turns a space on. The first time, what the app had before is kept to give back later. */
  async activate(id: string): Promise<boolean> {
    if (!this.state.spaces.some((s) => s.id === id)) return false;
    const before = this.state.before ?? this.target.read();
    this.state = { ...this.state, active: id, before };
    this.changed();
    await this.apply(id);
    return true;
  }

  /** Turns the next space on, in the order of the list; after the last, the spaces are left. */
  async next(): Promise<void> {
    const list = this.state.spaces;
    if (!list.length) return;
    const at = list.findIndex((s) => s.id === this.state.active);
    if (at === list.length - 1) { this.leave(); return; }
    await this.activate(list[at + 1].id);
  }

  /** Leaves the spaces and gives back the settings the app had before. */
  leave(): void {
    const before = this.state.before;
    this.state = { ...this.state, active: null, before: null };
    this.changed();
    if (!before) return;
    this.target.theme(before.theme);
    this.target.layout(before.mode, before.density, before.textSize, before.memberList);
    this.target.cues(before.cues);
    this.target.device(before.device);
    this.target.performance(null);
    this.target.modules([]);
  }

  /** Sets the app as the space says. Called on start too, for the space left on. */
  async apply(id = this.state.active): Promise<void> {
    const space = this.state.spaces.find((s) => s.id === id);
    if (!space) return;
    const s = effectiveSpace(space, this.overrides[space.id]);
    const before = this.state.before ?? this.target.read();
    this.target.theme(s.theme);
    this.target.layout(s.layout.mode, s.layout.density, s.layout.textSize, s.layout.memberList);
    this.target.cues({
      ...before.cues,
      volume: s.audio.volume,
      sound: { ...before.cues.sound, ...s.audio.sounds },
      channelMessages: s.notifications.channelMessages,
      show: s.notifications.show,
      vibrate: s.audio.vibrate,
    });
    this.target.device({
      dnd: s.notifications.dnd,
      quietEnabled: s.notifications.quiet.enabled,
      quietStart: s.notifications.quiet.start,
      quietEnd: s.notifications.quiet.end,
    });
    this.target.performance(s.performance);
    this.target.modules(SPACE_MODULES.filter((m) => !s.modules[m]));
    if (s.presence !== 'keep') await this.target.presence(s.presence);
  }

  /** The app's settings now, as values for a space. */
  current(): Pick<Space, 'theme' | 'layout' | 'audio' | 'notifications'> {
    const now = this.target.read();
    return {
      theme: now.theme,
      layout: { mode: now.mode, density: now.density, textSize: now.textSize, memberList: now.memberList },
      audio: { volume: now.cues.volume, sounds: { ...now.cues.sound }, vibrate: now.cues.vibrate },
      notifications: {
        dnd: now.device.dnd,
        quiet: { enabled: now.device.quietEnabled, start: now.device.quietStart, end: now.device.quietEnd },
        channelMessages: now.cues.channelMessages,
        show: now.cues.show,
      },
    };
  }

  // ── Keeping the list in step (optional) ───────────────────────────────

  /** Turns keeping in step on or off. On: the server's list and this one are merged, newest of each wins. */
  async setSync(on: boolean): Promise<'ok' | 'failed'> {
    this.state = { ...this.state, sync: on };
    this.changed();
    if (!on) return 'ok';
    return await this.pull() ? 'ok' : 'failed';
  }

  /** Reads the server's list and merges it in. A space changed on both keeps the newer. */
  async pull(): Promise<boolean> {
    if (!this.state.sync || !this.api) return false;
    const got = await this.api.get().catch(() => null);
    if (!got) return false;
    const theirs = toSpaces(got.spaces);
    const removed = toRemovals([...toRemovals(got.removed), ...this.state.removed]);
    const gone = (sp: Space) => removed.some((r) => r.id === sp.id && r.at >= sp.updatedAt);
    const merged: Space[] = [];
    const ids = new Set<string>();
    for (const sp of [...theirs, ...this.state.spaces]) ids.add(sp.id);
    for (const id of ids) {
      const mine = this.state.spaces.find((sp) => sp.id === id);
      const there = theirs.find((sp) => sp.id === id);
      const newer = mine && there ? (there.updatedAt > mine.updatedAt ? there : mine) : (mine ?? there)!;
      if (!gone(newer)) merged.push(newer);
    }
    const order = [...theirs.map((s) => s.id), ...this.state.spaces.map((s) => s.id)];
    merged.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const kept = merged.slice(0, LIMITS.spaces);
    const active = kept.some((s) => s.id === this.state.active) ? this.state.active : null;
    const wasActive = this.state.active;
    this.state = { ...this.state, spaces: kept, removed, version: got.version };
    this.changed();
    if (wasActive && !active) this.leave();
    else if (active) await this.apply(active);
    const differs = JSON.stringify(kept) !== JSON.stringify(theirs) || removed.length !== toRemovals(got.removed).length;
    if (differs) await this.push();
    return true;
  }

  private pushing: Promise<void> | null = null;

  /** Sends this list to the server. When another device was faster, reads and merges first. */
  async push(): Promise<void> {
    if (!this.state.sync || !this.api) return;
    if (this.pushing) { await this.pushing; }
    this.pushing = (async () => {
      const result = await this.api!.put(this.state.spaces, this.state.removed, this.state.version).catch(() => null);
      if (result === 'conflict') { this.pushing = null; await this.pull(); return; }
      if (result) { this.state = { ...this.state, version: result.version }; this.changed(); }
    })();
    try { await this.pushing; } finally { this.pushing = null; }
  }
}
