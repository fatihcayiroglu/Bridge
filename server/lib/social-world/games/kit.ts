// COPY of client/staging/bridge-core/activities/games/kit.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities V2 — shared, dependency-free game kit.
 * Deterministic math, seeded randomness and collision helpers used by every
 * server-authoritative mini-game. Nothing here trusts client input.
 */
import { cos, sin } from './trig';

export interface Vec2 { x: number; z: number }

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function vec(x = 0, z = 0): Vec2 { return { x, z }; }
export function add(a: Vec2, b: Vec2): Vec2 { return { x: a.x + b.x, z: a.z + b.z }; }
export function sub(a: Vec2, b: Vec2): Vec2 { return { x: a.x - b.x, z: a.z - b.z }; }
export function scale(a: Vec2, s: number): Vec2 { return { x: a.x * s, z: a.z * s }; }
export function dot(a: Vec2, b: Vec2): number { return a.x * b.x + a.z * b.z; }
export function len(a: Vec2): number { return Math.hypot(a.x, a.z); }
export function dist(a: Vec2, b: Vec2): number { return Math.hypot(a.x - b.x, a.z - b.z); }
export function norm(a: Vec2): Vec2 { const l = len(a); return l > 1e-9 ? { x: a.x / l, z: a.z / l } : { x: 0, z: 0 }; }
export function clamp(v: number, lo: number, hi: number): number { return v < lo ? lo : v > hi ? hi : v; }
export function clampLen(a: Vec2, max: number): Vec2 { const l = len(a); return l > max ? scale(a, max / l) : a; }
export function fromAngle(angle: number): Vec2 { return { x: cos(angle), z: sin(angle) }; }
export function round4(v: number): number { return Math.round(v * 10_000) / 10_000; }
export function r2(a: Vec2): Vec2 { return { x: round4(a.x), z: round4(a.z) }; }

/** An element that has to be there. A missing one is a bug in the game, and stops here instead of spreading as NaN. */
export function at<T>(list: readonly T[], index: number): T;
export function at<T>(list: Readonly<Record<string, T>>, key: string): T;
export function at<T>(list: Readonly<Record<string | number, T>>, key: string | number): T {
  const value = list[key];
  if (value === undefined) throw new RangeError(`missing_element:${key}`);
  return value;
}

/** Mulberry32: tiny deterministic PRNG so tests and replays are reproducible. */
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = (seed >>> 0) || 0x9e3779b9; }
  /** Where the sequence stands: a second engine started from it draws the same numbers (ADR-0019). */
  state(): number { return this.s; }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(maxExclusive: number): number { return Math.floor(this.next() * maxExclusive); }
  range(lo: number, hi: number): number { return lo + (hi - lo) * this.next(); }
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) { const j = this.int(i + 1); [items[i], items[j]] = [at(items, j), at(items, i)]; }
    return items;
  }
}

/** Axis-aligned box on the floor plane, optionally with a vertical extent. */
export interface Box { x: number; z: number; w: number; d: number; y?: number; h?: number }

export function pointInBox(p: Vec2, b: Box, pad = 0): boolean {
  return p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.z >= b.z - pad && p.z <= b.z + b.d + pad;
}

/** Closest point of a box to p (used for circle-vs-box contact). */
export function closestOnBox(p: Vec2, b: Box): Vec2 {
  return { x: clamp(p.x, b.x, b.x + b.w), z: clamp(p.z, b.z, b.z + b.d) };
}

/**
 * Pushes a circle out of a box. Returns the contact normal (pointing out of the
 * box) or null when not touching. Handles the centre-inside case explicitly so a
 * fast body can never end up stuck inside geometry.
 */
export function resolveCircleBox(pos: Vec2, radius: number, b: Box): Vec2 | null {
  const c = closestOnBox(pos, b);
  const d = sub(pos, c);
  const l = len(d);
  if (l > 1e-9) {
    if (l >= radius) return null;
    const n = scale(d, 1 / l);
    pos.x = c.x + n.x * radius; pos.z = c.z + n.z * radius;
    return n;
  }
  // Centre inside the box: exit through the nearest face.
  const left = pos.x - b.x, right = b.x + b.w - pos.x, top = pos.z - b.z, bottom = b.z + b.d - pos.z;
  const m = Math.min(left, right, top, bottom);
  if (m === left) { pos.x = b.x - radius; return { x: -1, z: 0 }; }
  if (m === right) { pos.x = b.x + b.w + radius; return { x: 1, z: 0 }; }
  if (m === top) { pos.z = b.z - radius; return { x: 0, z: -1 }; }
  pos.z = b.z + b.d + radius; return { x: 0, z: 1 };
}

/** Reflect velocity about a normal with restitution, only if moving into it. */
export function reflect(vel: Vec2, n: Vec2, restitution: number): void {
  const vn = dot(vel, n);
  if (vn >= 0) return;
  vel.x -= (1 + restitution) * vn * n.x;
  vel.z -= (1 + restitution) * vn * n.z;
}

/** Elastic circle collision with masses; returns true when bodies touched. */
export function collideCircles(pa: Vec2, va: Vec2, pb: Vec2, vb: Vec2, ra: number, rb: number, restitution = 0.95, massA = 1, massB = 1): boolean {
  const d = sub(pb, pa);
  const l = len(d);
  const min = ra + rb;
  if (l >= min || l < 1e-9) return false;
  const n = scale(d, 1 / l);
  const overlap = min - l;
  const total = massA + massB;
  pa.x -= n.x * overlap * (massB / total); pa.z -= n.z * overlap * (massB / total);
  pb.x += n.x * overlap * (massA / total); pb.z += n.z * overlap * (massA / total);
  const rel = (vb.x - va.x) * n.x + (vb.z - va.z) * n.z;
  if (rel < 0) {
    const j = -(1 + restitution) * rel / (1 / massA + 1 / massB);
    va.x -= (j / massA) * n.x; va.z -= (j / massA) * n.z;
    vb.x += (j / massB) * n.x; vb.z += (j / massB) * n.z;
  }
  return true;
}

/** Segment vs box intersection (Liang–Barsky) — used for line-of-sight checks. */
export function segmentHitsBox(a: Vec2, b: Vec2, box: Box): boolean {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dz = b.z - a.z;
  const checks: [number, number][] = [[-dx, a.x - box.x], [dx, box.x + box.w - a.x], [-dz, a.z - box.z], [dz, box.z + box.d - a.z]];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return true;
}

export function lineOfSight(a: Vec2, b: Vec2, walls: readonly Box[]): boolean {
  return !walls.some(w => segmentHitsBox(a, b, w));
}

/** Strict numeric validation for client-supplied values. */
export function finiteIn(v: unknown, lo: number, hi: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

export function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value as object).length === keys.length
    && keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}

/** Movement input shared by real-time games: a direction stick plus buttons. */
export interface StickInput { kind: 'stick'; x: number; z: number; jump: boolean; action: boolean }

export function parseStick(raw: unknown): StickInput | null {
  if (!exactKeys(raw, ['kind', 'x', 'z', 'jump', 'action'])) return null;
  if (raw.kind !== 'stick' || !finiteIn(raw.x, -1, 1) || !finiteIn(raw.z, -1, 1)
      || typeof raw.jump !== 'boolean' || typeof raw.action !== 'boolean') return null;
  const s = clampLen({ x: raw.x, z: raw.z }, 1);
  return { kind: 'stick', x: s.x, z: s.z, jump: raw.jump, action: raw.action };
}

/** Accelerates a velocity toward a target with a bounded rate (no teleporting). */
export function steer(vel: Vec2, wish: Vec2, maxSpeed: number, accel: number, dt: number): void {
  const target = scale(clampLen(wish, 1), maxSpeed);
  const delta = sub(target, vel);
  const step = clampLen(delta, accel * dt);
  vel.x += step.x; vel.z += step.z;
}

/** Keeps a circle inside an arena rectangle, reflecting velocity on contact. */
export function containCircle(pos: Vec2, vel: Vec2, r: number, minX: number, minZ: number, maxX: number, maxZ: number, restitution: number): boolean {
  let hit = false;
  if (pos.x < minX + r) { pos.x = minX + r; if (vel.x < 0) vel.x = -vel.x * restitution; hit = true; }
  if (pos.x > maxX - r) { pos.x = maxX - r; if (vel.x > 0) vel.x = -vel.x * restitution; hit = true; }
  if (pos.z < minZ + r) { pos.z = minZ + r; if (vel.z < 0) vel.z = -vel.z * restitution; hit = true; }
  if (pos.z > maxZ - r) { pos.z = maxZ - r; if (vel.z > 0) vel.z = -vel.z * restitution; hit = true; }
  return hit;
}
