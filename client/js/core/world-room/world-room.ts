// client/js/core/world-room/world-room.ts — the room of a voice channel's world, as the editor needs it (D10-09-03).
// The catalogue and the square are those of server/lib/social-world/room-decor.ts, which decides; the editor only
// checks what it can see at once (inside the square, on a fixed prop, on another thing) so that a mistake is shown
// where it is made. Whether a room shuts a place in is the server's answer.
import { t } from '../i18n/reactive.svelte.ts';

export const THEMES = ['classic', 'night', 'garden', 'festival', 'winter'] as const;
export type Theme = typeof THEMES[number];
export const KINDS = {
  bench: { w: 2.4, d: 0.7, solid: true },
  table: { w: 1.6, d: 1.6, solid: true },
  plant: { w: 0.8, d: 0.8, solid: true },
  lamp: { w: 0.6, d: 0.6, solid: true },
  crate: { w: 1.0, d: 1.0, solid: true },
  tree: { w: 1.2, d: 1.2, solid: true },
  rug: { w: 3.0, d: 2.0, solid: false },
  flowers: { w: 1.2, d: 1.2, solid: false },
} as const;
export type Kind = keyof typeof KINDS;
export const KIND_NAMES = Object.keys(KINDS) as Kind[];
export const MAX_ITEMS = 24;
export const INSIDE = 14;
export const SQUARE = 16;

export interface Item { kind: Kind; x: number; z: number; turned: boolean }
export interface Room { theme: Theme; items: Item[]; version: number }
export interface Box { minX: number; maxX: number; minZ: number; maxZ: number }

const rect = (x: number, z: number, w: number, d: number): Box => ({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });
/** The square's own props (world-map.ts): the stage, the fountain and the four lamps. */
export const FIXED: readonly Box[] = [rect(0, -11, 8, 3), rect(0, 8, 6, 6), ...[-12, 12].flatMap((x) => [-12, 12].map((z) => rect(x, z, 0.85, 0.85)))];
export const SPAWNS: readonly { x: number; z: number }[] = [-8, -4, 0, 4].flatMap((z) => [-8, -4, 0, 4, 8].map((x) => ({ x, z })));

export function footprint(item: Item): Box {
  const { w, d } = KINDS[item.kind];
  return item.turned ? rect(item.x, item.z, d, w) : rect(item.x, item.z, w, d);
}
const overlaps = (a: Box, b: Box, gap = 0): boolean => a.minX < b.maxX + gap && b.minX < a.maxX + gap && a.minZ < b.maxZ + gap && b.minZ < a.maxZ + gap;

/** Half a metre, as the server wants it. */
export const snap = (v: number): number => Math.round(v * 2) / 2;

/** What is wrong with the thing at `index` that can be seen at once, as a refusal code of the server, or null. */
export function problemOf(items: readonly Item[], index: number): 'OUTSIDE' | 'ON_SPAWN' | 'OVERLAP' | null {
  const item = items[index];
  if (!item) return null;
  const at = footprint(item);
  if (at.minX < -INSIDE || at.maxX > INSIDE || at.minZ < -INSIDE || at.maxZ > INSIDE) return 'OUTSIDE';
  if (!KINDS[item.kind].solid) return null;
  if (SPAWNS.some((p) => overlaps(at, rect(p.x, p.z, 0, 0), 1.2))) return 'ON_SPAWN';
  if (FIXED.some((b) => overlaps(at, b))) return 'OVERLAP';
  if (items.some((other, i) => i !== index && KINDS[other.kind].solid && overlaps(at, footprint(other)))) return 'OVERLAP';
  return null;
}

/** A room as the server sent it; the plain square for anything that is not one. */
export function roomOf(body: Record<string, unknown>): Room {
  const theme = THEMES.includes(body.theme as Theme) ? body.theme as Theme : 'classic';
  const items = (Array.isArray(body.items) ? body.items : []).flatMap((raw): Item[] => {
    const i = (raw ?? {}) as Record<string, unknown>;
    return i.kind as string in KINDS && typeof i.x === 'number' && typeof i.z === 'number'
      ? [{ kind: i.kind as Kind, x: i.x, z: i.z, turned: i.turned === true }] : [];
  });
  return { theme, items, version: typeof body.version === 'number' ? body.version : 0 };
}

export function themeName(theme: Theme): string {
  switch (theme) {
    case 'night': return t('wr_theme_night');
    case 'garden': return t('wr_theme_garden');
    case 'festival': return t('wr_theme_festival');
    case 'winter': return t('wr_theme_winter');
    default: return t('wr_theme_classic');
  }
}
export function kindName(kind: Kind): string {
  switch (kind) {
    case 'bench': return t('wr_kind_bench');
    case 'table': return t('wr_kind_table');
    case 'plant': return t('wr_kind_plant');
    case 'lamp': return t('wr_kind_lamp');
    case 'crate': return t('wr_kind_crate');
    case 'tree': return t('wr_kind_tree');
    case 'rug': return t('wr_kind_rug');
    default: return t('wr_kind_flowers');
  }
}

/** The words for a refusal of the server, or of the editor's own look. */
export function refusalText(code: unknown): string {
  switch (code) {
    case 'OUTSIDE': return t('wr_err_outside');
    case 'ON_SPAWN': return t('wr_err_on_spawn');
    case 'OVERLAP': return t('wr_err_overlap');
    case 'SHUTS_IN': return t('wr_err_shuts_in');
    case 'TOO_MANY': return t('wr_err_too_many');
    case 'CHANGED': return t('wr_err_changed');
    case 'WORLD_OFF': return t('wr_err_off');
    case 'FORBIDDEN': return t('wr_err_forbidden');
    default: return t('wr_err_failed');
  }
}

/** How many steps back the editor keeps (D10-20-09). */
export const STEPS_KEPT = 50;
/** What can be gone back to, and gone forward to again after that. */
export interface Steps { back: Look[]; ahead: Look[] }
/** What a step changes: the version is the server's, never undone. */
export type Look = Pick<Room, 'theme' | 'items'>;
export const NO_STEPS: Steps = { back: [], ahead: [] };
const lookOf = (room: Look): Look => ({ theme: room.theme, items: room.items.map((item) => ({ ...item })) });
const same = (a: Look, b: Look): boolean => a.theme === b.theme && JSON.stringify(a.items) === JSON.stringify(b.items);

/** Before a change: the room as it was can be gone back to, and what was undone before cannot be redone any more. */
export function remember(steps: Steps, before: Room): Steps {
  const look = lookOf(before);
  const last = steps.back[steps.back.length - 1];
  if (last && same(last, look)) return { back: steps.back, ahead: [] };
  return { back: [...steps.back, look].slice(-STEPS_KEPT), ahead: [] };
}

/** The room one step back, keeping its version; null where there is nothing to go back to. */
export function undo(steps: Steps, now: Room): { steps: Steps; room: Room } | null {
  const look = steps.back[steps.back.length - 1];
  if (!look) return null;
  return {
    steps: { back: steps.back.slice(0, -1), ahead: [...steps.ahead, lookOf(now)] },
    room: { ...lookOf(look), version: now.version },
  };
}

/** What was undone, again. */
export function redo(steps: Steps, now: Room): { steps: Steps; room: Room } | null {
  const look = steps.ahead[steps.ahead.length - 1];
  if (!look) return null;
  return {
    steps: { back: [...steps.back, lookOf(now)].slice(-STEPS_KEPT), ahead: steps.ahead.slice(0, -1) },
    room: { ...lookOf(look), version: now.version },
  };
}
