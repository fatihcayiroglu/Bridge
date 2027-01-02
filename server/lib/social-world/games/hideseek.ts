// COPY of client/staging/bridge-core/activities/games/hideseek.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Hide & Seek 3D — an original walled garden maze. One random seeker waits
 * frozen while hiders scatter, then tags hiders by reaching them with line of
 * sight. Tagged hiders join the seekers. Anti-wallhack: the server only sends a
 * viewer the players they can actually see (teammates, or line of sight within
 * view range); hidden positions never leave the server.
 */
import { at, type Box, type Vec2, closestOnBox, dist, exactKeys, finiteIn, lineOfSight, parseStick, resolveCircleBox, round4, steer, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, box } from './scene';
import { atan2, cos, sin } from './trig';

export const ARENA = Object.freeze({ w: 40, d: 40 });
export const WALLS: readonly Box[] = Object.freeze([
  { x: 6, z: 6, w: 10, d: 1 }, { x: 24, z: 6, w: 10, d: 1 }, { x: 6, z: 6, w: 1, d: 10 }, { x: 33, z: 6, w: 1, d: 10 },
  { x: 12, z: 14, w: 1, d: 12 }, { x: 27, z: 14, w: 1, d: 12 }, { x: 16, z: 19, w: 8, d: 1 },
  { x: 6, z: 24, w: 1, d: 10 }, { x: 33, z: 24, w: 1, d: 10 }, { x: 6, z: 33, w: 10, d: 1 }, { x: 24, z: 33, w: 10, d: 1 },
  { x: 18, z: 2, w: 4, d: 3 }, { x: 18, z: 35, w: 4, d: 3 }, { x: 1, z: 18, w: 3, d: 4 }, { x: 36, z: 18, w: 3, d: 4 },
] as Box[]);
const R = 0.45;
const HIDER_SPEED = 6;
const SEEKER_SPEED = 6.6;
const HIDE_SECONDS = 15;
const SEEK_SECONDS = 120;
const TAG_RANGE = 1.6;
const VIEW_RANGE = 14;
/** Where the seeker waits and around which the hiders start, on the maze every server has. */
const SEEKER_START = Object.freeze({ x: 20, z: 10 });
const HIDERS_START = Object.freeze({ x: 20, z: 23 });
/** Hiders start on a circle this wide around their place. */
const HIDERS_RING = 2;

/**
 * What a maze built by a community may hold (D10-20-02): up to twenty-four walls inside the garden, each at least half a
 * unit thick, a place for the seeker clear of every wall, a place for the hiders with no wall on the circle they start on,
 * and the hiders' place reachable from the seeker's by walking. The maze every server has is such a maze.
 */
export const MAZE_LIMITS = Object.freeze({ walls: 24, name: 40, thin: 0.5 });

/** A maze as the rules run it; sent anywhere (to the Rust rules, in a vector) it goes as it was built. */
export interface HideSeekMaze { readonly name: string; readonly walls: readonly Box[]; readonly seeker: Vec2; readonly hiders: Vec2; toJSON(): unknown }

const named = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);

/** Squared distance from p to the nearest point of a box: 0 inside it. */
function boxSquared(p: Vec2, b: Box): number {
  const c = closestOnBox(p, b);
  return (p.x - c.x) * (p.x - c.x) + (p.z - c.z) * (p.z - c.z);
}

/**
 * The first thing that keeps walls and places from being a maze, or null when they are one: `outside` (a wall or a place
 * not inside the garden), `seeker` (the seeker's place too near a wall), `hiders` (a wall on the circle the hiders start
 * on) or `apart` (the hiders' place cannot be walked to from the seeker's). Walking is worked out on cells a unit wide, a
 * cell open where a player can stand on its middle.
 */
export function mazeProblem(walls: readonly Box[], seeker: Vec2, hiders: Vec2): 'outside' | 'seeker' | 'hiders' | 'apart' | null {
  const inGarden = (b: Box) => b.w >= MAZE_LIMITS.thin && b.d >= MAZE_LIMITS.thin && b.x >= 0 && b.z >= 0 && b.x + b.w <= ARENA.w && b.z + b.d <= ARENA.d;
  const room = HIDERS_RING + R;
  if (walls.length > MAZE_LIMITS.walls || !walls.every(inGarden)
    || seeker.x < R || seeker.z < R || seeker.x > ARENA.w - R || seeker.z > ARENA.d - R
    || hiders.x < room || hiders.z < room || hiders.x > ARENA.w - room || hiders.z > ARENA.d - room) return 'outside';
  const cellOf = (p: Vec2) => Math.min(ARENA.d - 1, Math.floor(p.z)) * ARENA.w + Math.min(ARENA.w - 1, Math.floor(p.x));
  const open: boolean[] = [];
  for (let j = 0; j < ARENA.d; j++) for (let i = 0; i < ARENA.w; i++) {
    const c = { x: i + 0.5, z: j + 0.5 };
    open.push(walls.every(w => boxSquared(c, w) > R * R));
  }
  const from = cellOf(seeker);
  if (!open[from] || walls.some(w => boxSquared(seeker, w) <= R * R)) return 'seeker';
  if (walls.some(w => boxSquared(hiders, w) <= room * room)) return 'hiders';
  const seen = new Array<boolean>(open.length).fill(false);
  const todo = [from];
  seen[from] = true;
  while (todo.length) {
    const k = todo.pop() as number;
    const i = k % ARENA.w, j = Math.floor(k / ARENA.w);
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= ARENA.w || nj >= ARENA.d) continue;
      const n = nj * ARENA.w + ni;
      if (open[n] && !seen[n]) { seen[n] = true; todo.push(n); }
    }
  }
  return seen[cellOf(hiders)] ? null : 'apart';
}

const placed = (v: Record<string, unknown>): Vec2 | null =>
  finiteIn(v.x, 0, ARENA.w) && finiteIn(v.z, 0, ARENA.d) ? { x: v.x, z: v.z } : null;

/**
 * What a host may choose, `{ name, pieces }`, read strictly: anything else is no maze at all. The pieces are one
 * `{ kind: 'seeker', x, z }`, one `{ kind: 'hiders', x, z }` and up to twenty-four `{ kind: 'wall', x, z, w, d }`, in any
 * order; a maze is sent back with the seeker first, then the hiders, then the walls in their order.
 */
export function parseHideSeekMaze(raw: unknown): HideSeekMaze | null {
  if (!exactKeys(raw, ['name', 'pieces']) || !named(raw.name, MAZE_LIMITS.name)) return null;
  if (!Array.isArray(raw.pieces) || raw.pieces.length > MAZE_LIMITS.walls + 2) return null;
  const walls: Box[] = [];
  let seeker: Vec2 | null = null, hiders: Vec2 | null = null;
  for (const one of raw.pieces) {
    if (exactKeys(one, ['kind', 'x', 'z', 'w', 'd']) && one.kind === 'wall') {
      const at = placed(one);
      if (!at || !finiteIn(one.w, 0, ARENA.w) || !finiteIn(one.d, 0, ARENA.d)) return null;
      walls.push({ x: at.x, z: at.z, w: one.w, d: one.d });
    } else if (exactKeys(one, ['kind', 'x', 'z']) && (one.kind === 'seeker' || one.kind === 'hiders')) {
      const at = placed(one);
      if (!at || (one.kind === 'seeker' ? seeker : hiders)) return null;
      if (one.kind === 'seeker') seeker = at; else hiders = at;
    } else return null;
  }
  if (!seeker || !hiders || mazeProblem(walls, seeker, hiders) !== null) return null;
  const name = raw.name.trim();
  const [s, h] = [seeker, hiders];
  const pieces = () => [{ kind: 'seeker', x: s.x, z: s.z }, { kind: 'hiders', x: h.x, z: h.z },
    ...walls.map(w => ({ kind: 'wall', x: w.x, z: w.z, w: w.w, d: w.d }))];
  return { name, walls, seeker: s, hiders: h, toJSON: () => ({ name, pieces: pieces() }) };
}

interface HPlayer { id: string; seeker: boolean; pos: Vec2; vel: Vec2; input: StickInput; facing: number; taggedAt: number | null; tags: number }
export interface HideSeekState { players: HPlayer[]; time: number; firstSeeker: string; done: boolean; event: string; walls: readonly Box[]; mazeName: string | null }

export function visibleTo(s: HideSeekState, viewer: HPlayer, other: HPlayer): boolean {
  if (viewer.id === other.id || viewer.seeker === other.seeker) return true;
  return dist(viewer.pos, other.pos) <= VIEW_RANGE && lineOfSight(viewer.pos, other.pos, s.walls);
}

function move(p: HPlayer, walls: readonly Box[], speed: number, dt: number): void {
  steer(p.vel, { x: p.input.x, z: p.input.z }, speed, 40, dt);
  if (Math.hypot(p.input.x, p.input.z) > 0.1) p.facing = atan2(p.input.z, p.input.x);
  p.pos.x += p.vel.x * dt; p.pos.z += p.vel.z * dt;
  for (const w of walls) resolveCircleBox(p.pos, R, w);
  p.pos.x = Math.min(ARENA.w - R, Math.max(R, p.pos.x));
  p.pos.z = Math.min(ARENA.d - R, Math.max(R, p.pos.z));
}

export const hideSeekGame: GameModule<HideSeekState, StickInput> = {
  id: 'hide-and-seek', title: 'Hide & Seek 3D', minPlayers: 3, maxPlayers: 12, realtime: true, maxInputsPerSecond: 30,
  secret: true,
  create(players, rng: Rng, setup?: unknown) {
    const maze = (setup as { course?: HideSeekMaze } | undefined)?.course ?? null;
    const seeker = maze ? maze.seeker : SEEKER_START, hiders = maze ? maze.hiders : HIDERS_START;
    const order = rng.shuffle([...players]);
    const ps: HPlayer[] = order.map((id, i) => ({ id, seeker: i === 0, pos: { x: hiders.x + cos(i) * HIDERS_RING, z: hiders.z + sin(i) * HIDERS_RING },
      vel: { x: 0, z: 0 }, input: { kind: 'stick', x: 0, z: 0, jump: false, action: false }, facing: 0, taggedAt: null, tags: 0 }));
    at(ps, 0).pos = { x: seeker.x, z: seeker.z };
    return { players: ps, time: 0, firstSeeker: at(order, 0), done: false, event: `${at(order, 0)} is seeking — hide!`,
      walls: maze ? maze.walls : WALLS, mazeName: maze ? maze.name : null };
  },
  /** `{ course }`, a maze already read by `parseHideSeekMaze`, or nothing for the garden every server has. */
  parseSetup(raw: unknown): { course: HideSeekMaze } | null {
    if (!exactKeys(raw, ['course'])) return null;
    const course = parseHideSeekMaze(raw.course);
    return course ? { course } : null;
  },
  parseInput: parseStick,
  apply(s, player, input) { const p = s.players.find(x => x.id === player); if (!p) throw new Error('not_in_round'); p.input = input; },
  tick(s, dt) {
    if (s.done) return;
    s.time += dt;
    const seeking = s.time >= HIDE_SECONDS;
    for (const p of s.players) {
      if (p.seeker && !seeking) { p.vel = { x: 0, z: 0 }; continue; }
      move(p, s.walls, p.seeker ? SEEKER_SPEED : HIDER_SPEED, dt);
    }
    if (!seeking) return;
    for (const seeker of s.players.filter(p => p.seeker)) {
      if (!seeker.input.action) continue;
      for (const h of s.players) {
        if (h.seeker || dist(seeker.pos, h.pos) > TAG_RANGE || !lineOfSight(seeker.pos, h.pos, s.walls)) continue;
        h.seeker = true; h.taggedAt = round4(s.time - HIDE_SECONDS); seeker.tags++;
        s.event = `${seeker.id} found ${h.id}`;
      }
    }
    if (s.players.every(p => p.seeker) || s.time >= HIDE_SECONDS + SEEK_SECONDS) s.done = true;
  },
  remove(s, player) {
    s.players = s.players.filter(p => p.id !== player);
    if (!s.players.some(p => p.seeker) || s.players.every(p => p.seeker)) s.done = true;
  },
  result(s): GameResult {
    const hiders = s.players.filter(p => !p.seeker);
    const scores = Object.fromEntries(s.players.map(p => [p.id, p.tags * 10 + Math.round(p.taggedAt ?? (p.seeker && p.id === s.firstSeeker ? 0 : Math.max(0, s.time - HIDE_SECONDS)))]));
    if (!s.done) return { finished: false, winners: [], scores };
    return hiders.length > 0
      ? { finished: true, winners: hiders.map(h => h.id), scores, reason: 'hiders_survived' }
      : { finished: true, winners: s.players.filter(p => p.id === s.firstSeeker || p.tags > 0).map(p => p.id), scores, reason: 'all_found' };
  },
  view(s, viewer) {
    const me = s.players.find(p => p.id === viewer);
    const visible = me ? s.players.filter(o => visibleTo(s, me, o)) : [];
    const view: HideSeekView = { viewer, time: round4(s.time), hideSeconds: HIDE_SECONDS, seekSeconds: SEEK_SECONDS, event: s.event,
      hidersLeft: s.players.filter(p => !p.seeker).length,
      players: visible.map(p => ({ id: p.id, seeker: p.seeker, x: round4(p.pos.x), z: round4(p.pos.z), f: round4(p.facing) })) };
    // The walls are no secret: everybody in the garden sees them.
    if (s.mazeName !== null) view.course = { name: s.mazeName, walls: s.walls.map(w => ({ x: w.x, z: w.z, w: w.w, d: w.d })) };
    return view;
  },
};

export interface HideSeekView { viewer: string; time: number; hideSeconds: number; seekSeconds: number; event: string; hidersLeft: number; players: { id: string; seeker: boolean; x: number; z: number; f: number }[]; course?: { name: string; walls: Box[] } }

export function hideSeekScene(v: HideSeekView): Scene {
  const prims: Prim[] = [box(ARENA.w / 2, -0.1, ARENA.d / 2, ARENA.w, 0.2, ARENA.d, [0.42, 0.62, 0.35])];
  for (const w of v.course?.walls ?? WALLS) prims.push(box(w.x + w.w / 2, 1.25, w.z + w.d / 2, w.w, 2.5, w.d, [0.25, 0.45, 0.25]));
  prims.push(box(ARENA.w / 2, 0.75, -0.25, ARENA.w, 1.5, 0.5, [0.5, 0.4, 0.3]), box(ARENA.w / 2, 0.75, ARENA.d + 0.25, ARENA.w, 1.5, 0.5, [0.5, 0.4, 0.3]),
    box(-0.25, 0.75, ARENA.d / 2, 0.5, 1.5, ARENA.d, [0.5, 0.4, 0.3]), box(ARENA.w + 0.25, 0.75, ARENA.d / 2, 0.5, 1.5, ARENA.d, [0.5, 0.4, 0.3]));
  let focus = { x: ARENA.w / 2, y: 0, z: ARENA.d / 2 };
  const me = v.players.find(p => p.id === v.viewer);
  for (const p of v.players) {
    prims.push(...avatar(p.x, 0, p.z, p.f, p.seeker ? [0.9, 0.25, 0.25] : [0.3, 0.6, 0.95]));
    if (p.id === v.viewer) focus = { x: p.x, y: 0, z: p.z };
  }
  const hiding = v.time < v.hideSeconds;
  const left = hiding ? v.hideSeconds - v.time : v.hideSeconds + v.seekSeconds - v.time;
  return { prims, focus, zoom: 13,
    hud: [`${hiding ? 'Hide' : 'Seek'} phase · ${Math.max(0, left).toFixed(0)} s`, me ? (me.seeker ? 'You are SEEKING: press action next to a hider you can see' : 'You are HIDING: stay out of sight') : 'Spectating', `${v.hidersLeft} hiders left · ${v.event}`] };
}
