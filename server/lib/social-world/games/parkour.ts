// COPY of client/staging/bridge-core/activities/games/parkour.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Parkour Party — an original obstacle course with gravity, jumping, moving
 * platforms that carry the runner, checkpoints, fall respawns and a podium.
 * The server integrates every runner; clients send only stick + jump.
 */
import { at, type Vec2, exactKeys, finiteIn, parseStick, round4, steer, type StickInput, collideCircles, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, box, colorFor } from './scene';
import { atan2, sin } from './trig';

export interface Platform { x: number; z: number; w: number; d: number; top: number; move?: { axis: 'x' | 'z'; amp: number; period: number }; checkpoint?: boolean; finish?: boolean }

export const COURSE: readonly Platform[] = Object.freeze([
  { x: -4, z: -4, w: 8, d: 8, top: 0, checkpoint: true },
  { x: 6, z: -2, w: 3, d: 4, top: 0.6 },
  { x: 11, z: -2, w: 3, d: 4, top: 1.4 },
  { x: 16, z: -1.5, w: 3, d: 3, top: 2.2, move: { axis: 'z', amp: 3, period: 4 } },
  { x: 22, z: -3, w: 6, d: 6, top: 2.2, checkpoint: true },
  { x: 30, z: -1, w: 2, d: 2, top: 3.0 },
  { x: 34, z: 1, w: 2, d: 2, top: 3.8 },
  { x: 38, z: -1, w: 2, d: 2, top: 4.6 },
  { x: 42, z: -2, w: 3, d: 4, top: 4.6, move: { axis: 'x', amp: 2.5, period: 3.5 } },
  { x: 50, z: -3, w: 6, d: 6, top: 4.0, checkpoint: true },
  { x: 58, z: -6, w: 10, d: 1.5, top: 4.0 },
  { x: 58, z: 4.5, w: 10, d: 1.5, top: 4.0 },
  { x: 70, z: -2, w: 3, d: 4, top: 5.0, move: { axis: 'z', amp: 4, period: 5 } },
  { x: 76, z: -4, w: 8, d: 8, top: 5.5, finish: true },
] as Platform[]);

/** What a course built by a community may hold. */
export const COURSE_LIMITS = Object.freeze({
  platforms: 40, name: 40, minX: -40, maxX: 240, minZ: -80, maxZ: 80, minSide: 1, maxSide: 24, minTop: -4, maxTop: 24,
  minAmp: 0.5, maxAmp: 6, minPeriod: 2, maxPeriod: 12,
  /** The highest a runner can climb in one jump from standing on a platform, with room to spare. */
  rise: 1.6,
  /** Of the farthest a jump carries at full run, what is counted on. */
  carry: 0.85,
});

/** A course as the rules run it; sent anywhere (to the Rust rules, in a vector) it goes as it was built. */
export interface ParkourCourse { readonly name: string; readonly platforms: readonly Platform[]; toJSON(): unknown }

const named = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);

/**
 * How far apart two platforms are at their nearest, over the floor, wherever a moving one is on its way: squared, so
 * that every engine works it out to the same bit.
 */
function gapSquared(a: Platform, b: Platform): number {
  const span = (p: Platform, axis: 'x' | 'z'): [number, number] => {
    const lo = axis === 'x' ? p.x : p.z, side = axis === 'x' ? p.w : p.d;
    const amp = p.move && p.move.axis === axis ? p.move.amp : 0;
    return [lo - amp, lo + side + amp];
  };
  const [ax0, ax1] = span(a, 'x'), [az0, az1] = span(a, 'z'), [bx0, bx1] = span(b, 'x'), [bz0, bz1] = span(b, 'z');
  const dx = Math.max(0, bx0 - ax1, ax0 - bx1), dz = Math.max(0, bz0 - az1, az0 - bz1);
  return dx * dx + dz * dz;
}

/** Whether a runner standing on `a` can land on `b` with one jump. */
export function jumpable(a: Platform, b: Platform): boolean {
  const dh = b.top - a.top;
  if (dh > COURSE_LIMITS.rise) return false;
  const t = (JUMP_V + Math.sqrt(JUMP_V * JUMP_V - 2 * GRAVITY * dh)) / GRAVITY;
  const carry = RUN_SPEED * t * COURSE_LIMITS.carry;
  return gapSquared(a, b) <= carry * carry;
}

/** Which platforms can be reached from the first one, jump after jump. */
export function reached(platforms: readonly Platform[]): boolean[] {
  const seen = platforms.map((_, i) => i === 0);
  const queue = [0];
  for (let at = 0; at < queue.length; at++) {
    const from = platforms[queue[at]!]!;
    platforms.forEach((to, i) => {
      if (!seen[i] && jumpable(from, to)) { seen[i] = true; queue.push(i); }
    });
  }
  return seen;
}

/** One platform as a community built it: `kind` plain, checkpoint or finish, `move` null or how it goes to and fro. */
export function parsePlatform(raw: unknown): Platform | null {
  const L = COURSE_LIMITS;
  if (!exactKeys(raw, ['x', 'z', 'w', 'd', 'top', 'move', 'kind'])) return null;
  if (!finiteIn(raw.w, L.minSide, L.maxSide) || !finiteIn(raw.d, L.minSide, L.maxSide)) return null;
  if (!finiteIn(raw.x, L.minX, L.maxX - raw.w) || !finiteIn(raw.z, L.minZ, L.maxZ - raw.d)) return null;
  if (!finiteIn(raw.top, L.minTop, L.maxTop)) return null;
  if (raw.kind !== 'plain' && raw.kind !== 'checkpoint' && raw.kind !== 'finish') return null;
  const p: Platform = { x: raw.x, z: raw.z, w: raw.w, d: raw.d, top: raw.top };
  if (raw.move !== null) {
    const move = raw.move;
    if (!exactKeys(move, ['axis', 'amp', 'period']) || (move.axis !== 'x' && move.axis !== 'z')) return null;
    if (!finiteIn(move.amp, L.minAmp, L.maxAmp) || !finiteIn(move.period, L.minPeriod, L.maxPeriod)) return null;
    p.move = { axis: move.axis, amp: move.amp, period: move.period };
  }
  if (raw.kind === 'checkpoint') p.checkpoint = true;
  if (raw.kind === 'finish') p.finish = true;
  return p;
}

/**
 * A course as a community built it, read strictly: its first platform is where everybody starts (a checkpoint), at
 * least one is a finish, and every checkpoint and finish can be reached from the start; null otherwise.
 */
export function parseParkourCourse(raw: unknown): ParkourCourse | null {
  const L = COURSE_LIMITS;
  if (!exactKeys(raw, ['name', 'platforms']) || !named(raw.name, L.name)) return null;
  if (!Array.isArray(raw.platforms) || raw.platforms.length < 2 || raw.platforms.length > L.platforms) return null;
  const platforms: Platform[] = [];
  for (const one of raw.platforms) {
    const p = parsePlatform(one);
    if (!p) return null;
    platforms.push(p);
  }
  if (!platforms[0]!.checkpoint || platforms[0]!.move) return null;
  if (!platforms.some(p => p.finish)) return null;
  const seen = reached(platforms);
  if (platforms.some((p, i) => (p.checkpoint || p.finish) && !seen[i])) return null;
  const name = raw.name.trim();
  return { name, platforms, toJSON: () => ({ name, platforms: platforms.map(wirePlatform) }) };
}

/** A platform as it is sent: the shape a community builds. */
export function wirePlatform(p: Platform): { x: number; z: number; w: number; d: number; top: number; move: Platform['move'] | null; kind: 'plain' | 'checkpoint' | 'finish' } {
  return { x: p.x, z: p.z, w: p.w, d: p.d, top: p.top, move: p.move ? { ...p.move } : null, kind: p.finish ? 'finish' : p.checkpoint ? 'checkpoint' : 'plain' };
}

const GRAVITY = 26;
const JUMP_V = 10;
const RUN_SPEED = 7.5;
const ACCEL = 40;
const AIR_ACCEL = 18;
const R = 0.4;
const FALL_Y = -10;
const FINISH_GRACE = 25;
const TIME_LIMIT = 240;

export function platformOffset(p: Platform, t: number): Vec2 {
  if (!p.move) return { x: 0, z: 0 };
  const o = sin((t / p.move.period) * Math.PI * 2) * p.move.amp;
  return p.move.axis === 'x' ? { x: o, z: 0 } : { x: 0, z: o };
}

interface Runner { id: string; pos: Vec2; y: number; vy: number; vel: Vec2; ground: number | null; input: StickInput; checkpoint: number; facing: number; finished: number | null; falls: number; jumpHeld: boolean }
export interface ParkourState { runners: Runner[]; time: number; podium: string[]; firstFinish: number | null; done: boolean; platforms: readonly Platform[]; course: string | null }

function onPlatform(pos: Vec2, p: Platform, t: number, pad = 0): boolean {
  const o = platformOffset(p, t);
  return pos.x >= p.x + o.x - pad && pos.x <= p.x + p.w + o.x + pad && pos.z >= p.z + o.z - pad && pos.z <= p.z + p.d + o.z + pad;
}
function spawn(r: Runner, course: readonly Platform[], idx: number, t: number): void {
  const p = at(course, idx);
  const o = platformOffset(p, t);
  r.pos = { x: p.x + o.x + p.w / 2, z: p.z + o.z + p.d / 2 }; r.y = p.top; r.vy = 0; r.vel = { x: 0, z: 0 }; r.ground = idx;
}

export function stepRunner(r: Runner, course: readonly Platform[], t: number, dt: number): void {
  if (r.finished !== null) return;
  // Moving platforms carry a grounded runner.
  if (r.ground !== null) {
    const p = at(course, r.ground);
    const before = platformOffset(p, t - dt), after = platformOffset(p, t);
    r.pos.x += after.x - before.x; r.pos.z += after.z - before.z;
  }
  steer(r.vel, { x: r.input.x, z: r.input.z }, RUN_SPEED, r.ground !== null ? ACCEL : AIR_ACCEL, dt);
  if (Math.hypot(r.input.x, r.input.z) > 0.1) r.facing = atan2(r.input.z, r.input.x);
  if (r.input.jump && !r.jumpHeld && r.ground !== null) { r.vy = JUMP_V; r.ground = null; }
  r.jumpHeld = r.input.jump;
  r.pos.x += r.vel.x * dt; r.pos.z += r.vel.z * dt;
  const prevY = r.y;
  r.vy -= GRAVITY * dt; r.y += r.vy * dt;
  if (r.ground !== null && !onPlatform(r.pos, at(course, r.ground), t, R * 0.5)) r.ground = null;
  if (r.ground !== null) { r.y = at(course, r.ground).top; r.vy = 0; }
  else if (r.vy <= 0) {
    // Land on the highest platform whose top was crossed this step.
    let best: number | null = null;
    course.forEach((p, i) => {
      if (onPlatform(r.pos, p, t, R * 0.5) && prevY >= p.top - 0.05 && r.y <= p.top && (best === null || p.top > at(course, best).top)) best = i;
    });
    if (best !== null) {
      const p = at(course, best);
      r.y = p.top; r.vy = 0; r.ground = best;
      if (p.checkpoint && best > r.checkpoint) r.checkpoint = best;
    }
  }
  // Platform side walls: running into a higher platform's side stops you.
  for (const p of course) {
    if (p.top > r.y + 0.3 && onPlatform(r.pos, p, t) && r.y > p.top - 3) {
      const o = platformOffset(p, t);
      const cx = p.x + o.x + p.w / 2, cz = p.z + o.z + p.d / 2;
      const dx = r.pos.x - cx, dz = r.pos.z - cz;
      if (Math.abs(dx) / p.w > Math.abs(dz) / p.d) { r.pos.x = cx + Math.sign(dx) * (p.w / 2 + 0.01); r.vel.x = 0; }
      else { r.pos.z = cz + Math.sign(dz) * (p.d / 2 + 0.01); r.vel.z = 0; }
    }
  }
  if (r.y < FALL_Y) { r.falls++; spawn(r, course, r.checkpoint, t); }
}

export const parkourGame: GameModule<ParkourState, StickInput> = {
  id: 'parkour-party', title: 'Parkour Party', minPlayers: 2, maxPlayers: 12, realtime: true, maxInputsPerSecond: 30,
  create(players: readonly string[], rng: Rng, setup?: unknown) {
    const course = (setup as { course?: ParkourCourse } | undefined)?.course ?? null;
    const platforms = course?.platforms ?? COURSE;
    const runners = rng.shuffle([...players]).map((id, i) => {
      const r: Runner = { id, pos: { x: 0, z: 0 }, y: 0, vy: 0, vel: { x: 0, z: 0 }, ground: 0, input: { kind: 'stick', x: 0, z: 0, jump: false, action: false },
        checkpoint: 0, facing: 0, finished: null, falls: 0, jumpHeld: false };
      spawn(r, platforms, 0, 0);
      r.pos.x += (i % 4) * 1.2 - 1.8; r.pos.z += Math.floor(i / 4) * 1.2 - 1.2;
      return r;
    });
    return { runners, time: 0, podium: [], firstFinish: null, done: false, platforms, course: course?.name ?? null };
  },
  /** `{ course }`, a course already read by `parseParkourCourse`, or nothing for the course every server has. */
  parseSetup(raw: unknown): { course: ParkourCourse } | null {
    if (!exactKeys(raw, ['course'])) return null;
    const course = parseParkourCourse(raw.course);
    return course ? { course } : null;
  },
  parseInput: parseStick,
  apply(s, player, input) { const r = s.runners.find(x => x.id === player); if (!r) throw new Error('not_in_round'); r.input = input; },
  tick(s, dt) {
    if (s.done) return;
    s.time += dt;
    for (const r of s.runners) stepRunner(r, s.platforms, s.time, dt);
    for (let i = 0; i < s.runners.length; i++) for (let j = i + 1; j < s.runners.length; j++) {
      const a = at(s.runners, i), b = at(s.runners, j);
      if (Math.abs(a.y - b.y) < 1 && a.finished === null && b.finished === null) collideCircles(a.pos, a.vel, b.pos, b.vel, R, R, 0.2);
    }
    for (const r of s.runners) {
      if (r.finished === null && r.ground !== null && at(s.platforms, r.ground).finish) { r.finished = round4(s.time); s.podium.push(r.id); s.firstFinish ??= s.time; }
    }
    if (s.runners.every(r => r.finished !== null) || (s.firstFinish !== null && s.time - s.firstFinish > FINISH_GRACE) || s.time > TIME_LIMIT) s.done = true;
  },
  remove(s, player) { s.runners = s.runners.filter(r => r.id !== player); s.podium = s.podium.filter(p => p !== player); },
  result(s): GameResult {
    const rest = s.runners.filter(r => r.finished === null).sort((a, b) => b.checkpoint - a.checkpoint || b.pos.x - a.pos.x).map(r => r.id);
    const ranking = [...s.podium, ...rest];
    const scores = Object.fromEntries(ranking.map((id, i) => [id, ranking.length - i]));
    return s.done ? { finished: true, winners: s.podium.slice(0, 1).length ? s.podium.slice(0, 1) : ranking.slice(0, 1), scores, reason: 'course' } : { finished: false, winners: [], scores };
  },
  view(s, viewer) {
    const view: ParkourView = { viewer, time: round4(s.time), podium: [...s.podium],
      runners: s.runners.map(r => ({ id: r.id, x: round4(r.pos.x), y: round4(r.y), z: round4(r.pos.z), f: round4(r.facing), cp: r.checkpoint, falls: r.falls, finished: r.finished })) };
    // Only a course of a community's own goes with each view; the one every server has is known to every client.
    if (s.course !== null) view.course = { name: s.course, platforms: s.platforms.map(wirePlatform) };
    return view;
  },
};

export interface ParkourView { viewer: string; time: number; podium: string[]; runners: { id: string; x: number; y: number; z: number; f: number; cp: number; falls: number; finished: number | null }[]; course?: { name: string; platforms: ReturnType<typeof wirePlatform>[] } }

export function parkourScene(v: ParkourView): Scene {
  const course: readonly Platform[] = v.course ? v.course.platforms.map(p => parsePlatform(p)).filter((p): p is Platform => p !== null) : COURSE;
  const prims: Prim[] = [box(40, -10.5, 0, 140, 0.4, 60, [0.25, 0.45, 0.75])];
  if (v.course) {
    // The water under a course of its own, as wide as the course.
    const x0 = Math.min(...course.map(p => p.x - (p.move?.axis === 'x' ? p.move.amp : 0))) - 10;
    const x1 = Math.max(...course.map(p => p.x + p.w + (p.move?.axis === 'x' ? p.move.amp : 0))) + 10;
    const z0 = Math.min(...course.map(p => p.z - (p.move?.axis === 'z' ? p.move.amp : 0))) - 10;
    const z1 = Math.max(...course.map(p => p.z + p.d + (p.move?.axis === 'z' ? p.move.amp : 0))) + 10;
    prims[0] = box((x0 + x1) / 2, -10.5, (z0 + z1) / 2, x1 - x0, 0.4, z1 - z0, [0.25, 0.45, 0.75]);
  }
  course.forEach(p => {
    const o = platformOffset(p, v.time);
    const c: [number, number, number] = p.finish ? [0.95, 0.8, 0.2] : p.checkpoint ? [0.3, 0.8, 0.5] : p.move ? [0.9, 0.5, 0.3] : [0.75, 0.75, 0.8];
    const h = p.top + 1.5;
    prims.push(box(p.x + o.x + p.w / 2, p.top - h / 2, p.z + o.z + p.d / 2, p.w, h, p.d, c));
  });
  const ids = v.runners.map(r => r.id).sort();
  let focus = { x: 0, y: 0, z: 0 };
  for (const r of v.runners) {
    prims.push(...avatar(r.x, r.y, r.z, r.f, colorFor(ids.indexOf(r.id)), r.finished !== null));
    if (r.id === v.viewer) focus = { x: r.x, y: r.y, z: r.z };
  }
  const me = v.runners.find(r => r.id === v.viewer);
  return { prims, focus, zoom: 14,
    hud: [`Time ${v.time.toFixed(1)} s`, me ? (me.finished !== null ? `Finished in ${me.finished.toFixed(1)} s` : `Checkpoint ${course.slice(0, me.cp + 1).filter(p => p.checkpoint).length} · falls ${me.falls}`) : 'Spectating', `Podium: ${v.podium.join(', ') || '—'}`] };
}
