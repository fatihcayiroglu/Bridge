// COPY of client/staging/bridge-core/activities/games/kart.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Mini Kart Racing — an original looping circuit, arcade kart physics
 * (throttle, steering scaled by speed, grip, off-track drag, barrier rebound),
 * kart-to-kart collisions, ordered checkpoints so shortcuts never count, a
 * start countdown, three laps and a finishing order. Clients send only stick
 * input; position and lap state are computed on the server.
 */
import { at, type Vec2, clamp, collideCircles, dist, len, parseStick, round4, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, box, colorFor, cyl } from './scene';
import { atan2, cos, sin } from './trig';

/** Centre line of the original "Harbour Loop" circuit. */
export const TRACK: readonly Vec2[] = Object.freeze([
  { x: 0, z: 0 }, { x: 30, z: 0 }, { x: 44, z: 8 }, { x: 46, z: 24 }, { x: 34, z: 34 }, { x: 18, z: 28 },
  { x: 8, z: 38 }, { x: -8, z: 36 }, { x: -14, z: 20 }, { x: -12, z: 6 },
]);
export const TRACK_HALF_WIDTH = 4;
const BARRIER = TRACK_HALF_WIDTH + 2.5;
const LAPS = 3;
const KART_R = 0.9;
const MAX_SPEED = 16;
const OFFROAD_SPEED = 6;
const ACCEL = 14;
const BRAKE = 22;
const DRAG = 2.5;
const TURN_RATE = 2.6;
const COUNTDOWN = 3;
const CHECK_RADIUS = TRACK_HALF_WIDTH + 1.5;
const FINISH_GRACE = 30;
const TIME_LIMIT = 300;

interface Kart { id: string; pos: Vec2; vel: Vec2; heading: number; input: StickInput; lap: number; next: number; finished: number | null }
export interface KartState { karts: Kart[]; time: number; finishOrder: string[]; firstFinish: number | null; done: boolean }

/** Distance from p to the closed polyline, plus index of the nearest segment. */
export function trackDistance(p: Vec2): { d: number; seg: number } {
  let best = Infinity, seg = 0;
  for (let i = 0; i < TRACK.length; i++) {
    const a = at(TRACK, i), b = at(TRACK, (i + 1) % TRACK.length);
    const ab = { x: b.x - a.x, z: b.z - a.z };
    const t = clamp(((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z), 0, 1);
    const d = Math.hypot(p.x - (a.x + ab.x * t), p.z - (a.z + ab.z * t));
    if (d < best) { best = d; seg = i; }
  }
  return { d: best, seg };
}

function progress(k: Kart): number {
  const target = at(TRACK, k.next);
  return k.lap * TRACK.length + k.next - dist(k.pos, target) / 1000;
}

export function stepKart(k: Kart, dt: number): void {
  const forward = { x: cos(k.heading), z: sin(k.heading) };
  let speed = k.vel.x * forward.x + k.vel.z * forward.z;
  const throttle = -k.input.z; // stick up (negative z) drives forward
  if (throttle > 0) speed += throttle * ACCEL * dt;
  else if (throttle < 0) speed += throttle * (speed > 0 ? BRAKE : ACCEL * 0.5) * dt;
  speed -= Math.sign(speed) * Math.min(Math.abs(speed), DRAG * dt);
  const offroad = trackDistance(k.pos).d > TRACK_HALF_WIDTH;
  const cap = offroad ? OFFROAD_SPEED : MAX_SPEED;
  speed = clamp(speed, -cap * 0.4, cap);
  k.heading += k.input.x * TURN_RATE * dt * clamp(speed / 6, -1, 1);
  const f2 = { x: cos(k.heading), z: sin(k.heading) };
  // Grip: blend lateral velocity away so karts slide slightly in corners.
  const grip = k.input.action ? 0.6 : 0.85;
  k.vel.x = k.vel.x * (1 - grip) + f2.x * speed * grip;
  k.vel.z = k.vel.z * (1 - grip) + f2.z * speed * grip;
  k.pos.x += k.vel.x * dt; k.pos.z += k.vel.z * dt;
  const td = trackDistance(k.pos);
  if (td.d > BARRIER) {
    // Push back toward the centre line and lose speed.
    const a = at(TRACK, td.seg), b = at(TRACK, (td.seg + 1) % TRACK.length);
    const ab = { x: b.x - a.x, z: b.z - a.z };
    const t = clamp(((k.pos.x - a.x) * ab.x + (k.pos.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z), 0, 1);
    const c = { x: a.x + ab.x * t, z: a.z + ab.z * t };
    const n = { x: (k.pos.x - c.x) / td.d, z: (k.pos.z - c.z) / td.d };
    k.pos.x = c.x + n.x * BARRIER; k.pos.z = c.z + n.z * BARRIER;
    const vn = k.vel.x * n.x + k.vel.z * n.z;
    if (vn > 0) { k.vel.x -= 1.5 * vn * n.x; k.vel.z -= 1.5 * vn * n.z; }
    k.vel.x *= 0.6; k.vel.z *= 0.6;
  }
  if (k.finished === null && dist(k.pos, at(TRACK, k.next)) < CHECK_RADIUS) {
    k.next = (k.next + 1) % TRACK.length;
    if (k.next === 1) k.lap++;
  }
}

export const kartGame: GameModule<KartState, StickInput> = {
  id: 'mini-kart-racing', title: 'Mini Kart Racing', minPlayers: 2, maxPlayers: 8, realtime: true, maxInputsPerSecond: 30,
  create(players, rng: Rng) {
    const grid = rng.shuffle([...players]);
    const karts = grid.map((id, i) => ({ id, pos: { x: -3 - Math.floor(i / 2) * 3, z: (i % 2 === 0 ? -1.6 : 1.6) }, vel: { x: 0, z: 0 },
      heading: 0, input: { kind: 'stick', x: 0, z: 0, jump: false, action: false } as StickInput, lap: 0, next: 1, finished: null }));
    // Karts start behind checkpoint 0 and must reach checkpoint 1 to begin lap 1.
    return { karts, time: -COUNTDOWN, finishOrder: [], firstFinish: null, done: false };
  },
  parseInput: parseStick,
  apply(s, player, input) {
    const k = s.karts.find(x => x.id === player);
    if (!k) throw new Error('not_in_round');
    k.input = input;
  },
  tick(s, dt) {
    s.time += dt;
    if (s.time < 0 || s.done) return;
    for (const k of s.karts) if (k.finished === null) stepKart(k, dt);
    for (let i = 0; i < s.karts.length; i++) for (let j = i + 1; j < s.karts.length; j++) {
      const a = at(s.karts, i), b = at(s.karts, j);
      collideCircles(a.pos, a.vel, b.pos, b.vel, KART_R, KART_R, 0.4);
    }
    for (const k of s.karts) {
      if (k.finished === null && k.lap >= LAPS) { k.finished = round4(s.time); s.finishOrder.push(k.id); s.firstFinish ??= s.time; }
    }
    const allIn = s.karts.every(k => k.finished !== null);
    if (allIn || (s.firstFinish !== null && s.time - s.firstFinish > FINISH_GRACE) || s.time > TIME_LIMIT) s.done = true;
  },
  remove(s, player) { s.karts = s.karts.filter(k => k.id !== player); s.finishOrder = s.finishOrder.filter(p => p !== player); },
  result(s): GameResult {
    const ranking = [...s.finishOrder, ...s.karts.filter(k => k.finished === null).sort((a, b) => progress(b) - progress(a)).map(k => k.id)];
    const scores = Object.fromEntries(ranking.map((id, i) => [id, ranking.length - i]));
    return s.done ? { finished: true, winners: ranking.slice(0, 1), scores, reason: 'race' } : { finished: false, winners: [], scores };
  },
  view(s, viewer) {
    const ranking = [...s.karts].sort((a, b) => (a.finished ?? 1e9) - (b.finished ?? 1e9) || progress(b) - progress(a)).map(k => k.id);
    return { viewer, time: round4(s.time), laps: LAPS, ranking,
      karts: s.karts.map(k => ({ id: k.id, x: round4(k.pos.x), z: round4(k.pos.z), h: round4(k.heading), lap: Math.min(k.lap, LAPS), finished: k.finished, speed: round4(len(k.vel)) })) };
  },
};

export interface KartView { viewer: string; time: number; laps: number; ranking: string[]; karts: { id: string; x: number; z: number; h: number; lap: number; finished: number | null; speed: number }[] }

export function kartScene(v: KartView): Scene {
  const prims: Prim[] = [box(16, -0.2, 18, 90, 0.2, 70, [0.35, 0.6, 0.3])];
  for (let i = 0; i < TRACK.length; i++) {
    const a = at(TRACK, i), b = at(TRACK, (i + 1) % TRACK.length);
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    const ang = atan2(b.z - a.z, b.x - a.x);
    prims.push(box((a.x + b.x) / 2, -0.05, (a.z + b.z) / 2, l + TRACK_HALF_WIDTH * 2, 0.1, TRACK_HALF_WIDTH * 2, [0.28, 0.28, 0.3], -ang));
    prims.push(cyl(a.x, 0.02, a.z, TRACK_HALF_WIDTH * 2, 0.1, [0.28, 0.28, 0.3]));
  }
  prims.push(box(0, 0.02, 0, 1, 0.06, TRACK_HALF_WIDTH * 2, [0.95, 0.95, 0.95]));
  const order = [...v.karts].sort((a, b) => a.id.localeCompare(b.id));
  let focus = { x: 0, y: 0, z: 0 };
  for (const k of v.karts) {
    const c = colorFor(order.findIndex(o => o.id === k.id));
    prims.push(box(k.x, 0.45, k.z, 1.8, 0.5, 1.1, c, -k.h), box(k.x - cos(k.h) * 0.2, 0.9, k.z - sin(k.h) * 0.2, 0.6, 0.5, 0.6, [0.95, 0.86, 0.74], -k.h));
    if (k.id === v.viewer) focus = { x: k.x, y: 0, z: k.z };
  }
  const me = v.karts.find(k => k.id === v.viewer);
  const pos = v.ranking.indexOf(v.viewer) + 1;
  return { prims, focus, zoom: 18,
    hud: [v.time < 0 ? `Starting in ${Math.ceil(-v.time)}…` : `Time ${v.time.toFixed(1)} s`, me ? `Lap ${Math.min(me.lap + 1, v.laps)}/${v.laps} · Position ${pos}/${v.karts.length} · ${me.speed.toFixed(1)} u/s` : 'Spectating', `Leader: ${v.ranking[0] ?? '—'}`] };
}
