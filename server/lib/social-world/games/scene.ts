// COPY of client/staging/bridge-core/activities/games/scene.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities V2 — render-agnostic scene description.
 * Every game turns its per-viewer view into a list of 3D primitives; the shared
 * WebGL renderer draws them. Static geometry lives in game code, so it is never
 * re-sent over the network, and the renderer never decides game rules.
 */
import { at } from './kit';
import { cos, sin } from './trig';
export type Rgb = readonly [number, number, number];
export interface Prim {
  /** box: axis-aligned (with optional Y rotation and Z tilt); ball: sphere; cyl: vertical cylinder. */
  readonly s: 'box' | 'ball' | 'cyl';
  /** Centre position x, y, z. */
  readonly p: readonly [number, number, number];
  /** Full size x, y, z (ball uses x as diameter). */
  readonly d: readonly [number, number, number];
  readonly c: Rgb;
  /** Rotation about Y in radians. */
  readonly r?: number;
  /** Tilt about the depth axis (Z) in radians, before the rotation about Y: a block that tips over. */
  readonly t?: number;
}
export interface Scene {
  readonly prims: readonly Prim[];
  /** Camera target on the floor plane (usually the viewer's avatar). */
  readonly focus: { readonly x: number; readonly y: number; readonly z: number };
  /** Camera distance hint. */
  readonly zoom: number;
  /** Short, plain-text HUD lines (also exposed to screen readers). */
  readonly hud: readonly string[];
}

export const PALETTE: readonly Rgb[] = Object.freeze([
  [0.95, 0.35, 0.30], [0.25, 0.55, 0.95], [0.30, 0.80, 0.40], [0.98, 0.78, 0.20],
  [0.70, 0.40, 0.90], [0.20, 0.80, 0.85], [0.98, 0.55, 0.15], [0.90, 0.45, 0.70],
  [0.55, 0.75, 0.25], [0.45, 0.45, 0.95], [0.85, 0.25, 0.50], [0.35, 0.65, 0.55],
  [0.75, 0.60, 0.40], [0.60, 0.85, 0.95], [0.95, 0.90, 0.55], [0.50, 0.50, 0.50],
] as Rgb[]);

export function colorFor(index: number): Rgb { return at(PALETTE, ((index % PALETTE.length) + PALETTE.length) % PALETTE.length); }

export function box(x: number, y: number, z: number, w: number, h: number, d: number, c: Rgb, r?: number): Prim {
  return r === undefined ? { s: 'box', p: [x, y, z], d: [w, h, d], c } : { s: 'box', p: [x, y, z], d: [w, h, d], c, r };
}
export function ball(x: number, y: number, z: number, diameter: number, c: Rgb): Prim {
  return { s: 'ball', p: [x, y, z], d: [diameter, diameter, diameter], c };
}
export function cyl(x: number, y: number, z: number, diameter: number, h: number, c: Rgb): Prim {
  return { s: 'cyl', p: [x, y, z], d: [diameter, h, diameter], c };
}
/** Simple original avatar: body, head and a facing marker. */
export function avatar(x: number, y: number, z: number, facing: number, c: Rgb, dim = false): Prim[] {
  const k = dim ? 0.45 : 1;
  const col: Rgb = [c[0] * k, c[1] * k, c[2] * k];
  return [
    cyl(x, y + 0.55, z, 0.8, 1.1, col),
    ball(x, y + 1.35, z, 0.6, [0.96 * k, 0.86 * k, 0.74 * k]),
    box(x + cos(facing) * 0.35, y + 1.4, z + sin(facing) * 0.35, 0.18, 0.12, 0.18, [0.1, 0.1, 0.12], -facing),
  ];
}
