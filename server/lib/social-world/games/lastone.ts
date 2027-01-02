// COPY of client/staging/bridge-core/activities/games/lastone.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Last One Standing — a floating grid of tiles that crack and drop shortly
 * after anyone steps on them. Players run, jump short gaps and shove rivals.
 * Anyone standing on a missing tile falls and is eliminated; the last player
 * on the board wins, or the last ones if they fall together. All tile and fall state is computed on the server.
 */
import { at, type Vec2, collideCircles, dist, exactKeys, norm, parseStick, round4, steer, sub, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, box, colorFor } from './scene';
import { atan2, cos, sin } from './trig';

/** Tiles along one side: at least `min`, and room for `each` tiles per player up to `max`. */
export const GRID = Object.freeze({ min: 10, max: 20, each: 25, size: 2 });
const R = 0.45;
const RUN = 6;
const CRACK_DELAY = 0.25;
const FALL_DELAY = 0.8;
const JUMP_TIME = 0.55;
const JUMP_COOLDOWN = 1.2;
const SHOVE_RANGE = 1.5;
const SHOVE_SPEED = 9;
const SHOVE_COOLDOWN = 1;
const TIME_LIMIT = 180;
/** Out of sight below the board. Falling on for a whole round led to heights no client draws. */
const GONE_BELOW = -40;

/**
 * A floor a community built (D10-20-02): a square of ten to twenty rows, `#` a tile and `.` a gap from the start, with at
 * least fifty tiles, every one reachable from every other by running (no gap to jump at the start), so that sixteen
 * runners each find a tile of their own and nobody begins cut off.
 */
export const FLOOR_LIMITS = Object.freeze({ min: GRID.min, max: GRID.max, tiles: 50, name: 40 });

/** A floor as the rules run it; sent anywhere (to the Rust rules, in a vector) it goes as it was built. */
export interface LastOneFloor { readonly name: string; readonly rows: readonly string[]; toJSON(): unknown }

const named = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);

/**
 * The first thing that keeps rows from being a floor, or null when they are one: `size` (not a square of ten to twenty
 * rows of `#` and `.`), `few` (under fifty tiles) or `apart` (a tile that cannot be reached by running from the others).
 */
export function floorProblem(rows: readonly string[]): 'size' | 'few' | 'apart' | null {
  const side = rows.length;
  if (side < FLOOR_LIMITS.min || side > FLOOR_LIMITS.max || !rows.every(r => r.length === side && /^[#.]+$/.test(r))) return 'size';
  const solid: boolean[] = [];
  for (const r of rows) for (const c of r) solid.push(c === '#');
  const count = solid.filter(Boolean).length;
  if (count < FLOOR_LIMITS.tiles) return 'few';
  const seen = new Array<boolean>(solid.length).fill(false);
  const first = solid.indexOf(true);
  const todo = [first];
  seen[first] = true;
  let reached = 0;
  while (todo.length) {
    const k = todo.pop() as number;
    reached++;
    const i = k % side, j = Math.floor(k / side);
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= side || nj >= side) continue;
      const n = nj * side + ni;
      if (solid[n] && !seen[n]) { seen[n] = true; todo.push(n); }
    }
  }
  return reached === count ? null : 'apart';
}

/** What a host may choose, `{ name, rows }`, read strictly: anything else is no floor at all. */
export function parseLastOneFloor(raw: unknown): LastOneFloor | null {
  if (!exactKeys(raw, ['name', 'rows']) || !named(raw.name, FLOOR_LIMITS.name)) return null;
  if (!Array.isArray(raw.rows) || raw.rows.length > FLOOR_LIMITS.max || !raw.rows.every(r => typeof r === 'string')) return null;
  const rows = [...raw.rows] as string[];
  if (floorProblem(rows) !== null) return null;
  const name = raw.name.trim();
  return { name, rows, toJSON: () => ({ name, rows: [...rows] }) };
}

/** 0 = solid, >0 = seconds since stepped on (cracking), -1 = gone. */
type Tile = number;
interface LPlayer { id: string; pos: Vec2; vel: Vec2; input: StickInput; facing: number; air: number; jumpCd: number; shoveCd: number; y: number; vy: number; outAt: number | null; jumpHeld: boolean; actionHeld: boolean }
export interface LastOneState { tiles: Tile[]; players: LPlayer[]; time: number; done: boolean; event: string; floorName: string | null }

/** Sixteen runners used up the hundred tiles of a small match in under three seconds. */
export function sideFor(players: number): number {
  return Math.min(GRID.max, Math.max(GRID.min, Math.ceil(Math.sqrt(players * GRID.each))));
}

/** The floor is square, so its tiles say how long a side is. */
function sideOf(tiles: readonly Tile[]): number { return Math.round(Math.sqrt(tiles.length)); }

export function tileAt(p: Vec2, side: number): number {
  const half = (side * GRID.size) / 2;
  const i = Math.floor((p.x + half) / GRID.size), j = Math.floor((p.z + half) / GRID.size);
  return i < 0 || j < 0 || i >= side || j >= side ? -1 : j * side + i;
}

export function stepLastOne(s: LastOneState, dt: number): void {
  s.time += dt;
  const side = sideOf(s.tiles);
  for (let i = 0; i < s.tiles.length; i++) {
    if (at(s.tiles, i) > 0) { s.tiles[i] = at(s.tiles, i) + dt; if (at(s.tiles, i) >= CRACK_DELAY + FALL_DELAY) s.tiles[i] = -1; }
  }
  for (const p of s.players) {
    if (p.outAt !== null) { p.vy -= 20 * dt; p.y = Math.max(GONE_BELOW, p.y + p.vy * dt); continue; }
    p.jumpCd = Math.max(0, p.jumpCd - dt); p.shoveCd = Math.max(0, p.shoveCd - dt);
    steer(p.vel, { x: p.input.x, z: p.input.z }, RUN, p.air > 0 ? 10 : 35, dt);
    if (Math.hypot(p.input.x, p.input.z) > 0.1) p.facing = atan2(p.input.z, p.input.x);
    if (p.input.jump && !p.jumpHeld && p.air <= 0 && p.jumpCd === 0) { p.air = JUMP_TIME; p.jumpCd = JUMP_COOLDOWN; }
    p.jumpHeld = p.input.jump;
    const shove = p.input.action && !p.actionHeld && p.shoveCd === 0;
    p.actionHeld = p.input.action;
    if (shove) {
      p.shoveCd = SHOVE_COOLDOWN;
      for (const o of s.players) {
        if (o === p || o.outAt !== null || dist(o.pos, p.pos) > SHOVE_RANGE) continue;
        const n = norm(sub(o.pos, p.pos));
        o.vel.x += n.x * SHOVE_SPEED; o.vel.z += n.z * SHOVE_SPEED;
        s.event = `${p.id} shoved ${o.id}`;
      }
    }
    p.pos.x += p.vel.x * dt; p.pos.z += p.vel.z * dt;
    if (p.air > 0) { p.air -= dt; p.y = sin(Math.max(0, p.air) / JUMP_TIME * Math.PI) * 1.2; continue; }
    p.y = 0;
    const t = tileAt(p.pos, side);
    if (t < 0 || at(s.tiles, t) < 0) { p.outAt = round4(s.time); p.vy = 0; s.event = `${p.id} fell!`; continue; }
    if (s.tiles[t] === 0) s.tiles[t] = 1e-6;
  }
  const alive = s.players.filter(p => p.outAt === null);
  for (let i = 0; i < alive.length; i++) for (let j = i + 1; j < alive.length; j++) {
    collideCircles(at(alive, i).pos, at(alive, i).vel, at(alive, j).pos, at(alive, j).vel, R, R, 0.6);
  }
}

function aliveCount(s: LastOneState): number { return s.players.filter(p => p.outAt === null).length; }

export const lastOneGame: GameModule<LastOneState, StickInput> = {
  id: 'last-one-standing', title: 'Last One Standing', minPlayers: 2, maxPlayers: 16, realtime: true, maxInputsPerSecond: 30,
  create(players, rng: Rng, setup?: unknown) {
    const floor = (setup as { course?: LastOneFloor } | undefined)?.course ?? null;
    const ring = rng.shuffle([...players]);
    const side = floor ? floor.rows.length : sideFor(ring.length);
    const tiles: Tile[] = floor ? floor.rows.flatMap(r => [...r].map(c => (c === '#' ? 0 : -1))) : new Array(side * side).fill(0);
    const radius = side * GRID.size * 0.32;
    const half = (side * GRID.size) / 2;
    const taken = new Set<number>();
    const ps: LPlayer[] = ring.map((id, i) => {
      const a = (i / ring.length) * Math.PI * 2;
      let pos = { x: cos(a) * radius, z: sin(a) * radius };
      if (floor) {
        // On a built floor each runner starts on the middle of the free tile nearest their place on the ring.
        let best = -1, bestD = Infinity;
        for (let k = 0; k < tiles.length; k++) {
          if (at(tiles, k) < 0 || taken.has(k)) continue;
          const cx = -half + ((k % side) + 0.5) * GRID.size, cz = -half + (Math.floor(k / side) + 0.5) * GRID.size;
          const d = (cx - pos.x) * (cx - pos.x) + (cz - pos.z) * (cz - pos.z);
          if (d < bestD) { best = k; bestD = d; }
        }
        taken.add(best);
        pos = { x: -half + ((best % side) + 0.5) * GRID.size, z: -half + (Math.floor(best / side) + 0.5) * GRID.size };
      }
      return { id, pos, vel: { x: 0, z: 0 }, input: { kind: 'stick', x: 0, z: 0, jump: false, action: false },
        facing: a + Math.PI, air: 0, jumpCd: 0, shoveCd: 0, y: 0, vy: 0, outAt: null, jumpHeld: false, actionHeld: false };
    });
    return { tiles, players: ps, time: 0, done: false, event: 'keep moving!', floorName: floor ? floor.name : null };
  },
  /** `{ course }`, a floor already read by `parseLastOneFloor`, or nothing for the square floor every server has. */
  parseSetup(raw: unknown): { course: LastOneFloor } | null {
    if (!exactKeys(raw, ['course'])) return null;
    const course = parseLastOneFloor(raw.course);
    return course ? { course } : null;
  },
  parseInput: parseStick,
  apply(s, player, input) { const p = s.players.find(x => x.id === player); if (!p) throw new Error('not_in_round'); p.input = input; },
  tick(s, dt) {
    if (s.done) return;
    stepLastOne(s, dt);
    if (aliveCount(s) <= 1 || s.time >= TIME_LIMIT) s.done = true;
  },
  remove(s, player) { s.players = s.players.filter(p => p.id !== player); if (aliveCount(s) <= 1) s.done = true; },
  result(s): GameResult {
    const scores = Object.fromEntries(s.players.map(p => [p.id, Math.round(p.outAt ?? s.time)]));
    if (!s.done) return { finished: false, winners: [], scores };
    // Whoever stands has not fallen at all. If the last ones went down in the same step, they share it.
    const fell = (p: LPlayer) => p.outAt ?? Infinity;
    const last = Math.max(...s.players.map(fell));
    return { finished: true, winners: s.players.filter(p => fell(p) === last).map(p => p.id), scores, reason: 'survival' };
  },
  view(s, viewer) {
    const view: LastOneView = { viewer, time: round4(s.time), limit: TIME_LIMIT, event: s.event, tiles: s.tiles.map(t => (t < 0 ? -1 : t > 0 ? 1 : 0)),
      players: s.players.map(p => ({ id: p.id, x: round4(p.pos.x), y: round4(p.y), z: round4(p.pos.z), f: round4(p.facing), out: p.outAt !== null })) };
    if (s.floorName !== null) view.course = { name: s.floorName };
    return view;
  },
};

export interface LastOneView { viewer: string; time: number; limit: number; event: string; tiles: number[]; players: { id: string; x: number; y: number; z: number; f: number; out: boolean }[]; course?: { name: string } }

export function lastOneScene(v: LastOneView): Scene {
  const prims: Prim[] = [box(0, -14, 0, 80, 0.5, 80, [0.15, 0.2, 0.4])];
  const side = sideOf(v.tiles);
  const half = (side * GRID.size) / 2;
  v.tiles.forEach((t, k) => {
    if (t < 0) return;
    const i = k % side, j = Math.floor(k / side);
    prims.push(box(-half + (i + 0.5) * GRID.size, -0.25, -half + (j + 0.5) * GRID.size, GRID.size - 0.08, 0.5, GRID.size - 0.08, t > 0 ? [0.85, 0.45, 0.2] : [0.85, 0.85, 0.9]));
  });
  const ids = v.players.map(p => p.id).sort();
  let focus = { x: 0, y: 0, z: 0 };
  for (const p of v.players) {
    prims.push(...avatar(p.x, p.y, p.z, p.f, colorFor(ids.indexOf(p.id)), p.out));
    if (p.id === v.viewer && !p.out) focus = { x: p.x * 0.5, y: 0, z: p.z * 0.5 };
  }
  const me = v.players.find(p => p.id === v.viewer);
  return { prims, focus, zoom: 20,
    hud: [`${v.players.filter(p => !p.out).length} standing · ${Math.max(0, v.limit - v.time).toFixed(0)} s`, me ? (me.out ? 'You fell — spectating' : 'Space: jump · action: shove') : 'Spectating', v.event] };
}
