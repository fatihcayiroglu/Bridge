/**
 * Bridge Activities V2 — render-agnostic scene description.
 * Every game turns its per-viewer view into a list of 3D primitives; the shared
 * WebGL renderer draws them. Static geometry lives in game code, so it is never
 * re-sent over the network, and the renderer never decides game rules.
 */
import { at } from './kit.mjs';
import { cos, sin } from './trig.mjs';
export const PALETTE = Object.freeze([
    [0.95, 0.35, 0.30], [0.25, 0.55, 0.95], [0.30, 0.80, 0.40], [0.98, 0.78, 0.20],
    [0.70, 0.40, 0.90], [0.20, 0.80, 0.85], [0.98, 0.55, 0.15], [0.90, 0.45, 0.70],
    [0.55, 0.75, 0.25], [0.45, 0.45, 0.95], [0.85, 0.25, 0.50], [0.35, 0.65, 0.55],
    [0.75, 0.60, 0.40], [0.60, 0.85, 0.95], [0.95, 0.90, 0.55], [0.50, 0.50, 0.50],
]);
export function colorFor(index) { return at(PALETTE, ((index % PALETTE.length) + PALETTE.length) % PALETTE.length); }
export function box(x, y, z, w, h, d, c, r) {
    return r === undefined ? { s: 'box', p: [x, y, z], d: [w, h, d], c } : { s: 'box', p: [x, y, z], d: [w, h, d], c, r };
}
export function ball(x, y, z, diameter, c) {
    return { s: 'ball', p: [x, y, z], d: [diameter, diameter, diameter], c };
}
export function cyl(x, y, z, diameter, h, c) {
    return { s: 'cyl', p: [x, y, z], d: [diameter, h, diameter], c };
}
/** Simple original avatar: body, head and a facing marker. */
export function avatar(x, y, z, facing, c, dim = false) {
    const k = dim ? 0.45 : 1;
    const col = [c[0] * k, c[1] * k, c[2] * k];
    return [
        cyl(x, y + 0.55, z, 0.8, 1.1, col),
        ball(x, y + 1.35, z, 0.6, [0.96 * k, 0.86 * k, 0.74 * k]),
        box(x + cos(facing) * 0.35, y + 1.4, z + sin(facing) * 0.35, 0.18, 0.12, 0.18, [0.1, 0.1, 0.12], -facing),
    ];
}
