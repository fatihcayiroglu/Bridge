// server/lib/social-world/room-decor.ts — the room of a voice channel's world (D10-09-03, D10-09-09, D10-20-04): a look
// for the central square and things put in it, chosen by whoever may manage the channel.
//
//   · only the central square changes; the other districts, the portals and the paths stay as they are for everyone;
//   · things stand on a half-metre grid at least two metres inside the square's edges, never on a place where
//     people appear, never on a fixed prop or on one another;
//   · whatever is put there, every free place of the square can still be walked to (checked on a quarter-metre grid
//     with the avatar's size), so nobody is shut in or shut out;
//   · the same catalogue, sizes and look are in rust/bridge-game-core/src/room.rs, which draws them; the server alone
//     decides where one may walk.
import { WORLD_OBSTACLES, type WorldBounds, type WorldPoint } from './world-map';

export const ROOM_THEMES = ['classic', 'night', 'garden', 'festival', 'winter'] as const;
export type RoomTheme = typeof ROOM_THEMES[number];

/** Width and depth in metres, and whether one bumps into it. */
export const DECOR = {
  bench: { w: 2.4, d: 0.7, solid: true },
  table: { w: 1.6, d: 1.6, solid: true },
  plant: { w: 0.8, d: 0.8, solid: true },
  lamp: { w: 0.6, d: 0.6, solid: true },
  crate: { w: 1.0, d: 1.0, solid: true },
  tree: { w: 1.2, d: 1.2, solid: true },
  rug: { w: 3.0, d: 2.0, solid: false },
  flowers: { w: 1.2, d: 1.2, solid: false },
} as const;
export type DecorKind = keyof typeof DECOR;
export const DECOR_KINDS = Object.keys(DECOR) as DecorKind[];

export interface DecorItem { kind: DecorKind; x: number; z: number; turned: boolean }
export interface Room { theme: RoomTheme; items: DecorItem[] }
export const PLAIN_ROOM: Readonly<Room> = Object.freeze({ theme: 'classic', items: [] });

export const MAX_ITEMS = 24;
/** The square, and where things may stand in it. */
const SQUARE: WorldBounds = { minX: -16, maxX: 16, minZ: -16, maxZ: 16 };
const INSIDE = 14;
const GRID = 0.5;
/** Same as the world's own collision radius (world-map.ts, rust/bridge-game-core/src/world.rs). */
const RADIUS = 0.45;
/** Where people appear when they come in: the handler's spawn places. */
export const ROOM_SPAWNS: readonly WorldPoint[] = [-8, -4, 0, 4].flatMap(z => [-8, -4, 0, 4, 8].map(x => ({ x, z })));
const SPAWN_CLEAR = 1.2;

export type RoomRefusal = 'INVALID' | 'TOO_MANY' | 'OUTSIDE' | 'ON_SPAWN' | 'OVERLAP' | 'SHUTS_IN';

export function footprint(item: DecorItem): WorldBounds {
  const { w, d } = DECOR[item.kind];
  const [hw, hd] = item.turned ? [d / 2, w / 2] : [w / 2, d / 2];
  return { minX: item.x - hw, maxX: item.x + hw, minZ: item.z - hd, maxZ: item.z + hd };
}

const overlaps = (a: WorldBounds, b: WorldBounds, gap = 0): boolean =>
  a.minX < b.maxX + gap && b.minX < a.maxX + gap && a.minZ < b.maxZ + gap && b.minZ < a.maxZ + gap;
const onGrid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v / GRID - Math.round(v / GRID)) < 1e-9;

/** The room a client sent, or why it cannot be one. Each thing is checked; then the square as a whole. */
export function parseRoom(value: unknown): Room | RoomRefusal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'INVALID';
  const { theme, items } = value as Record<string, unknown>;
  if (!ROOM_THEMES.includes(theme as RoomTheme) || !Array.isArray(items)) return 'INVALID';
  if (items.length > MAX_ITEMS) return 'TOO_MANY';
  const parsed: DecorItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'INVALID';
    const { kind, x, z, turned = false } = raw as Record<string, unknown>;
    if (!DECOR_KINDS.includes(kind as DecorKind) || !onGrid(x) || !onGrid(z) || typeof turned !== 'boolean') return 'INVALID';
    parsed.push({ kind: kind as DecorKind, x: Object.is(x, -0) ? 0 : x, z: Object.is(z, -0) ? 0 : z, turned });
  }
  const room = { theme: theme as RoomTheme, items: parsed };
  return roomRefusal(room) ?? room;
}

/** Why a room cannot be, or null. */
export function roomRefusal(room: Room): RoomRefusal | null {
  const solids: WorldBounds[] = [];
  for (const item of room.items) {
    const at = footprint(item);
    if (at.minX < -INSIDE || at.maxX > INSIDE || at.minZ < -INSIDE || at.maxZ > INSIDE) return 'OUTSIDE';
    if (!DECOR[item.kind].solid) continue;
    if (ROOM_SPAWNS.some(p => overlaps(at, { minX: p.x, maxX: p.x, minZ: p.z, maxZ: p.z }, SPAWN_CLEAR))) return 'ON_SPAWN';
    if (WORLD_OBSTACLES.some(o => overlaps(at, o.bounds)) || solids.some(s => overlaps(at, s))) return 'OVERLAP';
    solids.push(at);
  }
  return everyPlaceReached(solids) ? null : 'SHUTS_IN';
}

/** Whether a circle of the avatar's size at `p` touches nothing solid of the square. */
function free(p: WorldPoint, solids: readonly WorldBounds[]): boolean {
  const all = [...WORLD_OBSTACLES.map(o => o.bounds), ...solids];
  return all.every(b => p.x < b.minX - RADIUS || p.x > b.maxX + RADIUS || p.z < b.minZ - RADIUS || p.z > b.maxZ + RADIUS);
}

const STEP = 0.25;
const CELLS = Math.round((SQUARE.maxX - SQUARE.minX - RADIUS) / STEP) + 1;
const cellAt = (i: number): number => SQUARE.minX + RADIUS + i * STEP;

/** Whether every free place of the square is reached from every other: things may narrow the way, never close it. */
export function everyPlaceReached(solids: readonly WorldBounds[]): boolean {
  const open = new Uint8Array(CELLS * CELLS);
  let total = 0;
  for (let i = 0; i < CELLS; i++) {
    for (let j = 0; j < CELLS; j++) {
      if (free({ x: cellAt(i), z: cellAt(j) }, solids)) { open[i * CELLS + j] = 1; total++; }
    }
  }
  const start = open.indexOf(1);
  if (start < 0) return false;
  const queue = [start];
  open[start] = 2;
  let reached = 1;
  while (queue.length) {
    const at = queue.pop()!;
    const i = Math.floor(at / CELLS), j = at % CELLS;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const [ni, nj] = [i + di, j + dj];
      if (ni < 0 || nj < 0 || ni >= CELLS || nj >= CELLS) continue;
      const next = ni * CELLS + nj;
      if (open[next] === 1) { open[next] = 2; reached++; queue.push(next); }
    }
  }
  return reached === total;
}

/** The solid things of a room, for walking. */
export function roomSolids(room: Room | null | undefined): WorldBounds[] {
  return (room?.items ?? []).filter(i => DECOR[i.kind].solid).map(footprint);
}

/** Whether the avatar's circle, swept from `from` to `to`, misses every solid thing of the room. */
export function roomAllows(solids: readonly WorldBounds[], from: WorldPoint, to: WorldPoint): boolean {
  const dx = to.x - from.x, dz = to.z - from.z;
  return solids.every((b) => {
    let enter = 0, leave = 1;
    for (const [p, d, low, high] of [[from.x, dx, b.minX - RADIUS, b.maxX + RADIUS], [from.z, dz, b.minZ - RADIUS, b.maxZ + RADIUS]] as const) {
      if (Math.abs(d) < 1e-12) { if (p < low || p > high) return true; continue; }
      const [a, c] = [(low - p) / d, (high - p) / d];
      enter = Math.max(enter, Math.min(a, c));
      leave = Math.min(leave, Math.max(a, c));
      if (enter > leave) return true;
    }
    return false;
  });
}

/** Whether someone standing at `p` is inside something solid that was put there since. */
export function standsInside(solids: readonly WorldBounds[], p: WorldPoint): boolean {
  return !roomAllows(solids, p, p);
}

/** The nearest place to `p` that is clear of the room's things and the fixed props: where someone is moved when a thing is put on them. */
export function nearestClear(solids: readonly WorldBounds[], p: WorldPoint): WorldPoint {
  for (let ring = 1; ring <= 64; ring++) {
    for (let k = 0; k < ring * 8; k++) {
      const a = (k / (ring * 8)) * Math.PI * 2;
      const at = { x: Math.round((p.x + Math.cos(a) * ring * STEP) * 4) / 4, z: Math.round((p.z + Math.sin(a) * ring * STEP) * 4) / 4 };
      if (at.x < SQUARE.minX + RADIUS || at.x > SQUARE.maxX || at.z < SQUARE.minZ + RADIUS || at.z > SQUARE.maxZ) continue;
      if (free(at, solids)) return at;
    }
  }
  return ROOM_SPAWNS[0]!;
}
