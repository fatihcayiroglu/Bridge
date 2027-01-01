// COPY of client/staging/bridge-core/activities/games/kart.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Mini Kart Racing — an original looping circuit, arcade kart physics
 * (throttle, steering scaled by speed, grip, off-track drag, barrier rebound),
 * kart-to-kart collisions, ordered checkpoints so shortcuts never count, a
 * start countdown, three laps and a finishing order. Clients send only stick
 * input; position and lap state are computed on the server.
 */
import { at, type Vec2, clamp, collideCircles, dist, exactKeys, finiteIn, len, parseStick, round4, type StickInput, Rng } from './kit';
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

/**
 * What a track built by a community may hold: four to twenty-four corners of a closed centre line, each stretch at least
 * twice as long as the road is wide, the last one (where the grid stands) long enough for eight karts, no turn sharper than
 * two thirds of a U-turn, and stretches that are not neighbours kept apart by their barriers. The circuit every server
 * has is such a track.
 */
export const TRACK_LIMITS = Object.freeze({
  minPoints: 4, points: 24, name: 40, min: -120, max: 120, minSegment: TRACK_HALF_WIDTH * 2, maxSegment: 80,
  startStraight: 13, gap: BARRIER * 2,
});

/** A track as the rules run it; sent anywhere (to the Rust rules, in a vector) it goes as it was built. */
export interface KartTrack { readonly name: string; readonly points: readonly Vec2[]; toJSON(): unknown }

const named = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);

/** Squared distance from p to the segment a–b: squared, so that every engine works it out to the same bit. */
function pointSegmentSquared(p: Vec2, a: Vec2, b: Vec2): number {
  const abx = b.x - a.x, abz = b.z - a.z;
  const t = clamp(((p.x - a.x) * abx + (p.z - a.z) * abz) / (abx * abx + abz * abz), 0, 1);
  const dx = p.x - (a.x + abx * t), dz = p.z - (a.z + abz * t);
  return dx * dx + dz * dz;
}
const cross = (a: Vec2, b: Vec2, c: Vec2): number => (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);

/** How near two stretches come, squared; 0 where they cross. */
export function segmentsSquared(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  const o1 = cross(a, b, c), o2 = cross(a, b, d), o3 = cross(c, d, a), o4 = cross(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return 0;
  return Math.min(pointSegmentSquared(c, a, b), pointSegmentSquared(d, a, b), pointSegmentSquared(a, c, d), pointSegmentSquared(b, c, d));
}

/** The first thing that keeps corners from being a track, or null when they are one. */
export function trackProblem(points: readonly Vec2[]): 'points' | 'short' | 'long' | 'start' | 'sharp' | 'close' | null {
  const L = TRACK_LIMITS;
  const n = points.length;
  if (n < L.minPoints || n > L.points) return 'points';
  const sq = (i: number): number => {
    const a = at(points, i), b = at(points, (i + 1) % n);
    return (b.x - a.x) * (b.x - a.x) + (b.z - a.z) * (b.z - a.z);
  };
  for (let i = 0; i < n; i++) {
    if (sq(i) < L.minSegment * L.minSegment) return 'short';
    if (sq(i) > L.maxSegment * L.maxSegment) return 'long';
  }
  if (sq(n - 1) < L.startStraight * L.startStraight) return 'start';
  for (let i = 0; i < n; i++) {
    const a = at(points, (i + n - 1) % n), b = at(points, i), c = at(points, (i + 1) % n);
    const dot = (b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z);
    // The cosine of the turn below -1/2: sharper than 120 degrees.
    if (dot < 0 && dot * dot * 4 > sq((i + n - 1) % n) * sq(i)) return 'sharp';
  }
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
    if (i === 0 && j === n - 1) continue;
    const d = segmentsSquared(at(points, i), at(points, (i + 1) % n), at(points, j), at(points, (j + 1) % n));
    if (d < L.gap * L.gap) return 'close';
  }
  return null;
}

/** A track as a community built it, read strictly; null otherwise. */
export function parseKartTrack(raw: unknown): KartTrack | null {
  const L = TRACK_LIMITS;
  if (!exactKeys(raw, ['name', 'points']) || !named(raw.name, L.name)) return null;
  if (!Array.isArray(raw.points) || raw.points.length > L.points) return null;
  const points: Vec2[] = [];
  for (const one of raw.points) {
    if (!exactKeys(one, ['x', 'z']) || !finiteIn(one.x, L.min, L.max) || !finiteIn(one.z, L.min, L.max)) return null;
    points.push({ x: one.x, z: one.z });
  }
  if (trackProblem(points) !== null) return null;
  const name = raw.name.trim();
  return { name, points, toJSON: () => ({ name, points: points.map(p => ({ x: p.x, z: p.z })) }) };
}

interface Kart { id: string; pos: Vec2; vel: Vec2; heading: number; input: StickInput; lap: number; next: number; finished: number | null }
export interface KartState { karts: Kart[]; time: number; finishOrder: string[]; firstFinish: number | null; done: boolean; track: readonly Vec2[]; trackName: string | null }

/** Distance from p to the closed polyline, plus index of the nearest segment. */
export function trackDistance(p: Vec2, track: readonly Vec2[] = TRACK): { d: number; seg: number } {
  let best = Infinity, seg = 0;
  for (let i = 0; i < track.length; i++) {
    const a = at(track, i), b = at(track, (i + 1) % track.length);
    const ab = { x: b.x - a.x, z: b.z - a.z };
    const t = clamp(((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z), 0, 1);
    const d = Math.hypot(p.x - (a.x + ab.x * t), p.z - (a.z + ab.z * t));
    if (d < best) { best = d; seg = i; }
  }
  return { d: best, seg };
}

function progress(k: Kart, track: readonly Vec2[]): number {
  const target = at(track, k.next);
  return k.lap * track.length + k.next - dist(k.pos, target) / 1000;
}

export function stepKart(k: Kart, dt: number, track: readonly Vec2[] = TRACK): void {
  const forward = { x: cos(k.heading), z: sin(k.heading) };
  let speed = k.vel.x * forward.x + k.vel.z * forward.z;
  const throttle = -k.input.z; // stick up (negative z) drives forward
  if (throttle > 0) speed += throttle * ACCEL * dt;
  else if (throttle < 0) speed += throttle * (speed > 0 ? BRAKE : ACCEL * 0.5) * dt;
  speed -= Math.sign(speed) * Math.min(Math.abs(speed), DRAG * dt);
  const offroad = trackDistance(k.pos, track).d > TRACK_HALF_WIDTH;
  const cap = offroad ? OFFROAD_SPEED : MAX_SPEED;
  speed = clamp(speed, -cap * 0.4, cap);
  k.heading += k.input.x * TURN_RATE * dt * clamp(speed / 6, -1, 1);
  const f2 = { x: cos(k.heading), z: sin(k.heading) };
  // Grip: blend lateral velocity away so karts slide slightly in corners.
  const grip = k.input.action ? 0.6 : 0.85;
  k.vel.x = k.vel.x * (1 - grip) + f2.x * speed * grip;
  k.vel.z = k.vel.z * (1 - grip) + f2.z * speed * grip;
  k.pos.x += k.vel.x * dt; k.pos.z += k.vel.z * dt;
  const td = trackDistance(k.pos, track);
  if (td.d > BARRIER) {
    // Push back toward the centre line and lose speed.
    const a = at(track, td.seg), b = at(track, (td.seg + 1) % track.length);
    const ab = { x: b.x - a.x, z: b.z - a.z };
    const t = clamp(((k.pos.x - a.x) * ab.x + (k.pos.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z), 0, 1);
    const c = { x: a.x + ab.x * t, z: a.z + ab.z * t };
    const n = { x: (k.pos.x - c.x) / td.d, z: (k.pos.z - c.z) / td.d };
    k.pos.x = c.x + n.x * BARRIER; k.pos.z = c.z + n.z * BARRIER;
    const vn = k.vel.x * n.x + k.vel.z * n.z;
    if (vn > 0) { k.vel.x -= 1.5 * vn * n.x; k.vel.z -= 1.5 * vn * n.z; }
    k.vel.x *= 0.6; k.vel.z *= 0.6;
  }
  if (k.finished === null && dist(k.pos, at(track, k.next)) < CHECK_RADIUS) {
    k.next = (k.next + 1) % track.length;
    if (k.next === 1) k.lap++;
  }
}

export const kartGame: GameModule<KartState, StickInput> = {
  id: 'mini-kart-racing', title: 'Mini Kart Racing', minPlayers: 2, maxPlayers: 8, realtime: true, maxInputsPerSecond: 30,
  create(players: readonly string[], rng: Rng, setup?: unknown) {
    const built = (setup as { course?: KartTrack } | undefined)?.course ?? null;
    const grid = rng.shuffle([...players]);
    const karts = grid.map((id, i): Kart => {
      const input = { kind: 'stick', x: 0, z: 0, jump: false, action: false } as StickInput;
      if (!built) {
        return { id, pos: { x: -3 - Math.floor(i / 2) * 3, z: (i % 2 === 0 ? -1.6 : 1.6) }, vel: { x: 0, z: 0 }, heading: 0, input, lap: 0, next: 1, finished: null };
      }
      // On a community's track the grid stands on its last stretch, two abreast, facing the first corner.
      const back = 3 + Math.floor(i / 2) * 3, side = i % 2 === 0 ? -1.6 : 1.6;
      const p0 = at(built.points, 0), last = at(built.points, built.points.length - 1);
      const heading = atan2(p0.z - last.z, p0.x - last.x), c = cos(heading), sn = sin(heading);
      return { id, pos: { x: p0.x - back * c - side * sn, z: p0.z - back * sn + side * c }, vel: { x: 0, z: 0 }, heading, input, lap: 0, next: 1, finished: null };
    });
    // Karts start behind checkpoint 0 and must reach checkpoint 1 to begin lap 1.
    return { karts, time: -COUNTDOWN, finishOrder: [], firstFinish: null, done: false, track: built?.points ?? TRACK, trackName: built?.name ?? null };
  },
  /** `{ course }`, a track already read by `parseKartTrack`, or nothing for the circuit every server has. */
  parseSetup(raw: unknown): { course: KartTrack } | null {
    if (!exactKeys(raw, ['course'])) return null;
    const course = parseKartTrack(raw.course);
    return course ? { course } : null;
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
    for (const k of s.karts) if (k.finished === null) stepKart(k, dt, s.track);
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
    const ranking = [...s.finishOrder, ...s.karts.filter(k => k.finished === null).sort((a, b) => progress(b, s.track) - progress(a, s.track)).map(k => k.id)];
    const scores = Object.fromEntries(ranking.map((id, i) => [id, ranking.length - i]));
    return s.done ? { finished: true, winners: ranking.slice(0, 1), scores, reason: 'race' } : { finished: false, winners: [], scores };
  },
  view(s, viewer) {
    const ranking = [...s.karts].sort((a, b) => (a.finished ?? 1e9) - (b.finished ?? 1e9) || progress(b, s.track) - progress(a, s.track)).map(k => k.id);
    const view: KartView = { viewer, time: round4(s.time), laps: LAPS, ranking,
      karts: s.karts.map(k => ({ id: k.id, x: round4(k.pos.x), z: round4(k.pos.z), h: round4(k.heading), lap: Math.min(k.lap, LAPS), finished: k.finished, speed: round4(len(k.vel)) })) };
    // Only a track of a community's own goes with each view; the circuit every server has is known to every client.
    if (s.trackName !== null) view.course = { name: s.trackName, points: s.track.map(p => ({ x: p.x, z: p.z })) };
    return view;
  },
};

export interface KartView { viewer: string; time: number; laps: number; ranking: string[]; karts: { id: string; x: number; z: number; h: number; lap: number; finished: number | null; speed: number }[]; course?: { name: string; points: Vec2[] } }

export function kartScene(v: KartView): Scene {
  const built = v.course ? parseKartTrack(v.course) : null;
  const track: readonly Vec2[] = built?.points ?? TRACK;
  let ground = box(16, -0.2, 18, 90, 0.2, 70, [0.35, 0.6, 0.3]);
  if (built) {
    let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const p of track) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    ground = box((minX + maxX) / 2, -0.2, (minZ + maxZ) / 2, maxX - minX + 24, 0.2, maxZ - minZ + 24, [0.35, 0.6, 0.3]);
  }
  const prims: Prim[] = [ground];
  for (let i = 0; i < track.length; i++) {
    const a = at(track, i), b = at(track, (i + 1) % track.length);
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    const ang = atan2(b.z - a.z, b.x - a.x);
    prims.push(box((a.x + b.x) / 2, -0.05, (a.z + b.z) / 2, l + TRACK_HALF_WIDTH * 2, 0.1, TRACK_HALF_WIDTH * 2, [0.28, 0.28, 0.3], -ang));
    prims.push(cyl(a.x, 0.02, a.z, TRACK_HALF_WIDTH * 2, 0.1, [0.28, 0.28, 0.3]));
  }
  if (built) {
    // The start line across the last stretch, where it meets the first corner.
    const p0 = at(track, 0), last = at(track, track.length - 1);
    prims.push(box(p0.x, 0.02, p0.z, 1, 0.06, TRACK_HALF_WIDTH * 2, [0.95, 0.95, 0.95], -atan2(p0.z - last.z, p0.x - last.x)));
  } else prims.push(box(0, 0.02, 0, 1, 0.06, TRACK_HALF_WIDTH * 2, [0.95, 0.95, 0.95]));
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
