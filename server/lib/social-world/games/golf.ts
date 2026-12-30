// COPY of client/staging/bridge-core/activities/games/golf.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Mini Golf 3D — three original holes, rolling-ball physics with friction,
 * wall/obstacle rebounds, a slope zone and cup capture. Turn-based; the server
 * simulates every shot. Clients only send an aim angle and power.
 */
import { at, type Box, type Vec2, clamp, exactKeys, finiteIn, len, dist, reflect, resolveCircleBox, round4, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, ball, box, colorFor, cyl } from './scene';
import { cos, sin } from './trig';

export interface Hole {
  readonly name: string; readonly w: number; readonly d: number; readonly par: number;
  readonly tee: Vec2; readonly cup: Vec2; readonly walls: readonly Box[];
  /** Zones that accelerate the ball (a gentle slope). */
  readonly slopes: readonly (Box & { ax: number; az: number })[];
}
export const HOLES: readonly Hole[] = Object.freeze([
  { name: 'Lantern Lane', w: 24, d: 10, par: 2, tee: { x: 2, z: 5 }, cup: { x: 21.5, z: 5 },
    walls: [{ x: 9, z: 0, w: 1, d: 6 }, { x: 15, z: 4, w: 1, d: 6 }], slopes: [] },
  { name: 'Switchback', w: 20, d: 20, par: 3, tee: { x: 2, z: 2 }, cup: { x: 2.5, z: 17.5 },
    walls: [{ x: 0, z: 9, w: 15, d: 1.2 }, { x: 8, z: 4, w: 1, d: 5 }],
    slopes: [{ x: 15, z: 6, w: 5, d: 8, ax: 0, az: 2.2 }] },
  { name: 'Windmill Ridge', w: 26, d: 12, par: 3, tee: { x: 2, z: 6 }, cup: { x: 24, z: 6 },
    walls: [{ x: 8, z: 0, w: 1, d: 4.5 }, { x: 8, z: 7.5, w: 1, d: 4.5 }, { x: 16, z: 3, w: 2, d: 6 }],
    slopes: [{ x: 18, z: 0, w: 4, d: 12, ax: 1.4, az: 0 }] },
] as Hole[]);

const BALL_R = 0.22;
const CUP_R = 0.42;
const FRICTION = 3.2;          // linear deceleration, units/s²
const MAX_SPEED = 16;
const CAPTURE_SPEED = 5.5;     // faster than this and the ball lips out
const STROKE_LIMIT = 8;
const SUBSTEPS = 6;

interface Ball { id: string; pos: Vec2; vel: Vec2; holed: boolean; strokes: number[] }
export interface GolfState { hole: number; order: string[]; turn: number; balls: Map<string, Ball>; moving: string | null; done: boolean; lastEvent: string }
type GolfInput = { kind: 'shot'; angle: number; power: number };

function current(s: GolfState): string | null { return s.order[s.turn] ?? null; }
function totals(s: GolfState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of s.balls.values()) out[b.id] = b.strokes.reduce((a, n) => a + n, 0);
  return out;
}
function nextTurn(s: GolfState): void {
  const waiting = s.order.filter(id => !s.balls.get(id)!.holed);
  if (waiting.length === 0) {
    if (s.hole + 1 >= HOLES.length) { s.done = true; return; }
    s.hole++;
    const tee = at(HOLES, s.hole).tee;
    for (const b of s.balls.values()) { b.pos = { ...tee }; b.vel = { x: 0, z: 0 }; b.holed = false; b.strokes.push(0); }
    s.turn = 0; s.lastEvent = `hole ${s.hole + 1}: ${at(HOLES, s.hole).name}`;
    return;
  }
  for (let i = 1; i <= s.order.length; i++) {
    const idx = (s.turn + i) % s.order.length;
    if (!s.balls.get(at(s.order, idx))!.holed) { s.turn = idx; return; }
  }
}

export function simulateBall(b: Ball, hole: Hole, dt: number): boolean {
  const h = dt / SUBSTEPS;
  for (let i = 0; i < SUBSTEPS; i++) {
    for (const sl of hole.slopes) {
      if (b.pos.x >= sl.x && b.pos.x <= sl.x + sl.w && b.pos.z >= sl.z && b.pos.z <= sl.z + sl.d) { b.vel.x += sl.ax * h; b.vel.z += sl.az * h; }
    }
    const speed = len(b.vel);
    if (speed > 0) {
      const ns = Math.max(0, speed - FRICTION * h);
      b.vel.x *= ns / speed; b.vel.z *= ns / speed;
    }
    b.pos.x += b.vel.x * h; b.pos.z += b.vel.z * h;
    const bounds: Box[] = [{ x: -5, z: -5, w: 5, d: hole.d + 10 }, { x: hole.w, z: -5, w: 5, d: hole.d + 10 },
      { x: 0, z: -5, w: hole.w, d: 5 }, { x: 0, z: hole.d, w: hole.w, d: 5 }];
    for (const w of [...bounds, ...hole.walls]) { const n = resolveCircleBox(b.pos, BALL_R, w); if (n) reflect(b.vel, n, 0.72); }
    if (dist(b.pos, hole.cup) < CUP_R && len(b.vel) < CAPTURE_SPEED) {
      b.pos = { ...hole.cup }; b.vel = { x: 0, z: 0 }; b.holed = true; return false;
    }
  }
  const resting = len(b.vel) < 0.05 && !hole.slopes.some(sl => b.pos.x >= sl.x && b.pos.x <= sl.x + sl.w && b.pos.z >= sl.z && b.pos.z <= sl.z + sl.d);
  if (resting || len(b.vel) < 0.01) { b.vel = { x: 0, z: 0 }; return false; }
  return true;
}

export const golfGame: GameModule<GolfState, GolfInput> = {
  id: 'mini-golf', title: 'Mini Golf 3D', minPlayers: 2, maxPlayers: 8, realtime: true, maxInputsPerSecond: 4,
  create(players: readonly string[], rng: Rng): GolfState {
    const order = rng.shuffle([...players]);
    const balls = new Map(players.map(id => [id, { id, pos: { ...at(HOLES, 0).tee }, vel: { x: 0, z: 0 }, holed: false, strokes: [0] } as Ball]));
    return { hole: 0, order, turn: 0, balls, moving: null, done: false, lastEvent: `hole 1: ${at(HOLES, 0).name}` };
  },
  parseInput(raw: unknown): GolfInput | null {
    if (!exactKeys(raw, ['kind', 'angle', 'power']) || raw.kind !== 'shot'
        || !finiteIn(raw.angle, -Math.PI * 4, Math.PI * 4) || !finiteIn(raw.power, 0.02, 1)) return null;
    return { kind: 'shot', angle: raw.angle, power: raw.power };
  },
  apply(s, player, input): void {
    if (s.done) throw new Error('round_finished');
    if (s.moving) throw new Error('ball_in_motion');
    if (current(s) !== player) throw new Error('wrong_turn');
    const b = s.balls.get(player)!;
    const speed = input.power * MAX_SPEED;
    b.vel = { x: cos(input.angle) * speed, z: sin(input.angle) * speed };
    b.strokes[s.hole] = at(b.strokes, s.hole) + 1;
    s.moving = player; s.lastEvent = `${player} shot`;
  },
  tick(s, dt): void {
    if (!s.moving) return;
    const b = s.balls.get(s.moving);
    if (!b) { s.moving = null; nextTurn(s); return; }
    if (simulateBall(b, at(HOLES, s.hole), dt)) return;
    s.moving = null;
    if (b.holed) s.lastEvent = `${b.id} holed out in ${at(b.strokes, s.hole)}`;
    else if (at(b.strokes, s.hole) >= STROKE_LIMIT) { b.holed = true; b.strokes[s.hole] = STROKE_LIMIT + 1; s.lastEvent = `${b.id} reached the stroke limit`; }
    nextTurn(s);
  },
  remove(s, player): void {
    const wasTurn = current(s) === player;
    s.balls.delete(player);
    const idx = s.order.indexOf(player);
    s.order.splice(idx, 1);
    if (s.moving === player) s.moving = null;
    if (idx < s.turn) s.turn--;
    if (s.turn >= s.order.length) s.turn = 0;
    if (s.order.length === 0) { s.done = true; return; }
    if (wasTurn && s.balls.get(at(s.order, s.turn))?.holed) nextTurn(s);
  },
  result(s): GameResult {
    const scores = totals(s);
    if (!s.done) return { finished: false, winners: [], scores };
    const best = Math.min(...Object.values(scores));
    return { finished: true, winners: Object.keys(scores).filter(id => scores[id] === best), scores, reason: 'lowest_strokes' };
  },
  view(s, viewer) {
    return {
      hole: s.hole, holeName: at(HOLES, s.hole).name, par: at(HOLES, s.hole).par, turn: current(s), moving: s.moving, event: s.lastEvent,
      order: [...s.order], totals: totals(s), viewer,
      balls: s.order.map(id => { const b = s.balls.get(id)!; return { id, x: round4(b.pos.x), z: round4(b.pos.z), holed: b.holed, strokes: at(b.strokes, s.hole) }; }),
    };
  },
};

export type GolfView = {
  hole: number; holeName: string; par: number; turn: string | null; moving: string | null; event: string; order: string[];
  totals: Record<string, number>; viewer: string; balls: { id: string; x: number; z: number; holed: boolean; strokes: number }[];
};

export function golfScene(v: GolfView): Scene {
  const hole = at(HOLES, clamp(v.hole, 0, HOLES.length - 1));
  const prims: Prim[] = [box(hole.w / 2, -0.1, hole.d / 2, hole.w, 0.2, hole.d, [0.22, 0.62, 0.3])];
  for (const sl of hole.slopes) prims.push(box(sl.x + sl.w / 2, 0.01, sl.z + sl.d / 2, sl.w, 0.04, sl.d, [0.3, 0.7, 0.36]));
  const rail: [number, number, number] = [0.55, 0.36, 0.2];
  prims.push(box(hole.w / 2, 0.2, -0.15, hole.w + 0.6, 0.4, 0.3, rail), box(hole.w / 2, 0.2, hole.d + 0.15, hole.w + 0.6, 0.4, 0.3, rail),
    box(-0.15, 0.2, hole.d / 2, 0.3, 0.4, hole.d, rail), box(hole.w + 0.15, 0.2, hole.d / 2, 0.3, 0.4, hole.d, rail));
  for (const w of hole.walls) prims.push(box(w.x + w.w / 2, 0.3, w.z + w.d / 2, w.w, 0.6, w.d, [0.75, 0.72, 0.68]));
  prims.push(cyl(hole.cup.x, 0.0, hole.cup.z, CUP_R * 2, 0.04, [0.05, 0.05, 0.05]), cyl(hole.cup.x, 1.0, hole.cup.z, 0.06, 2, [0.9, 0.9, 0.9]),
    box(hole.cup.x + 0.3, 1.8, hole.cup.z, 0.6, 0.35, 0.04, [0.95, 0.2, 0.2]));
  let focus = { x: hole.w / 2, y: 0, z: hole.d / 2 };
  v.balls.forEach((b, i) => {
    if (b.holed) return;
    prims.push(ball(b.x, BALL_R, b.z, BALL_R * 2, colorFor(v.order.indexOf(b.id) >= 0 ? v.order.indexOf(b.id) : i)));
    if (b.id === (v.moving ?? v.turn)) focus = { x: b.x, y: 0, z: b.z };
  });
  return { prims, focus, zoom: Math.max(hole.w, hole.d) * 0.75,
    hud: [`Hole ${v.hole + 1}/${HOLES.length} — ${v.holeName} (par ${v.par})`, v.turn === v.viewer && !v.moving ? 'Your shot: aim and release' : `Turn: ${v.turn ?? '—'}`, v.event] };
}
