// client/js/core/golf-course/golf-course.ts — a Mini Golf course as its editor needs it (D10-10-20, D10-20-02).
// The limits and the reading are those of games/golf.ts, which the server runs too: what the editor calls playable is
// what the server keeps, and the editor names the first thing in the way so that a mistake is shown where it is made.
import { t } from '../i18n/reactive.svelte.ts';
import { COURSE_LIMITS, parseCourse, reachable, type Hole } from '../../../staging/bridge-core/activities/games/golf.ts';

export { COURSE_LIMITS };

export interface Spot { x: number; z: number }
export interface Part { x: number; z: number; w: number; d: number }
export interface Slope extends Part { ax: number; az: number }
export interface DraftHole { name: string; w: number; d: number; par: number; tee: Spot; cup: Spot; walls: Part[]; slopes: Slope[] }
export interface Draft { name: string; holes: DraftHole[] }
/** A course in the community's list. */
export interface CourseRow { id: string; name: string; holes: number; pars: number; version: number; updatedAt: number }

/** A quarter of a unit, as the editor places things. */
export const snap = (v: number): number => Math.round(v * 4) / 4;
const BALL_R = 0.22;
const CUP_R = 0.42;

/** A plain first hole: a straight lane with a wall to go round. */
export function newHole(number: number): DraftHole {
  return {
    name: t('gc_hole_default', undefined, { n: number }), w: 20, d: 10, par: 3, tee: { x: 2, z: 5 }, cup: { x: 18, z: 5 },
    walls: [{ x: 9.5, z: 0, w: 1, d: 6 }], slopes: [],
  };
}
export const newCourse = (): Draft => ({ name: '', holes: [newHole(1)] });

const copyHole = (h: DraftHole): DraftHole => ({
  ...h, tee: { ...h.tee }, cup: { ...h.cup }, walls: h.walls.map((w) => ({ ...w })), slopes: h.slopes.map((s) => ({ ...s })),
});
export const copyCourse = (c: Draft): Draft => ({ name: c.name, holes: c.holes.map(copyHole) });

/** A course as the server sent it, or the plain one when it is not one. */
export function draftOf(body: Record<string, unknown>): Draft {
  const course = parseCourse({ name: body.name, holes: body.holes });
  return course ? { name: course.name, holes: course.holes.map((h) => copyHole(h as unknown as DraftHole)) } : newCourse();
}

const inside = (p: Spot, h: DraftHole): boolean =>
  p.x >= COURSE_LIMITS.margin && p.x <= h.w - COURSE_LIMITS.margin && p.z >= COURSE_LIMITS.margin && p.z <= h.d - COURSE_LIMITS.margin;
const touches = (p: Spot, r: number, b: Part): boolean => {
  const nx = Math.min(Math.max(p.x, b.x), b.x + b.w), nz = Math.min(Math.max(p.z, b.z), b.z + b.d);
  return (p.x - nx) ** 2 + (p.z - nz) ** 2 < r * r;
};
const fits = (b: Part, h: DraftHole): boolean =>
  b.x >= 0 && b.z >= 0 && b.w >= COURSE_LIMITS.minPart && b.d >= COURSE_LIMITS.minPart && b.x + b.w <= h.w && b.z + b.d <= h.d;

export type Problem = 'NAME' | 'SIZE' | 'PAR' | 'TEE_OUTSIDE' | 'CUP_OUTSIDE' | 'TOO_CLOSE' | 'PART_OUTSIDE' | 'PULL' | 'WALL_ON_TEE'
  | 'WALL_ON_CUP' | 'UNREACHABLE' | 'TOO_MANY';

/** The first thing that keeps a hole from being played, or null when the server will take it. */
export function problemOf(h: DraftHole): Problem | null {
  const L = COURSE_LIMITS;
  if (!h.name.trim() || h.name.length > L.name) return 'NAME';
  if (!(h.w >= L.minSide && h.w <= L.maxSide && h.d >= L.minSide && h.d <= L.maxSide)) return 'SIZE';
  if (!Number.isInteger(h.par) || h.par < L.minPar || h.par > L.maxPar) return 'PAR';
  if (!inside(h.tee, h)) return 'TEE_OUTSIDE';
  if (!inside(h.cup, h)) return 'CUP_OUTSIDE';
  if (Math.hypot(h.tee.x - h.cup.x, h.tee.z - h.cup.z) < L.apart) return 'TOO_CLOSE';
  if (h.walls.length > L.walls || h.slopes.length > L.slopes) return 'TOO_MANY';
  if (![...h.walls, ...h.slopes].every((b) => fits(b, h))) return 'PART_OUTSIDE';
  if (!h.slopes.every((s) => Math.abs(s.ax) <= L.maxPull && Math.abs(s.az) <= L.maxPull)) return 'PULL';
  if (h.walls.some((b) => touches(h.tee, BALL_R, b))) return 'WALL_ON_TEE';
  if (h.walls.some((b) => touches(h.cup, CUP_R, b))) return 'WALL_ON_CUP';
  if (!reachable(h as unknown as Hole)) return 'UNREACHABLE';
  return null;
}

/** Whether the server will keep the course as it is: the same reading as a round's. */
export const playable = (c: Draft): boolean => parseCourse(JSON.parse(JSON.stringify(c))) !== null;

export function problemText(p: Problem): string {
  switch (p) {
    case 'NAME': return t('gc_err_hole_name', undefined, { max: COURSE_LIMITS.name });
    case 'SIZE': return t('gc_err_size', undefined, { min: COURSE_LIMITS.minSide, max: COURSE_LIMITS.maxSide });
    case 'PAR': return t('gc_err_par', undefined, { min: COURSE_LIMITS.minPar, max: COURSE_LIMITS.maxPar });
    case 'TEE_OUTSIDE': return t('gc_err_tee_outside');
    case 'CUP_OUTSIDE': return t('gc_err_cup_outside');
    case 'TOO_CLOSE': return t('gc_err_too_close', undefined, { min: COURSE_LIMITS.apart });
    case 'PART_OUTSIDE': return t('gc_err_part_outside');
    case 'PULL': return t('gc_err_pull', undefined, { max: COURSE_LIMITS.maxPull });
    case 'WALL_ON_TEE': return t('gc_err_wall_on_tee');
    case 'WALL_ON_CUP': return t('gc_err_wall_on_cup');
    case 'UNREACHABLE': return t('gc_err_unreachable');
    default: return t('gc_err_too_many', undefined, { walls: COURSE_LIMITS.walls, slopes: COURSE_LIMITS.slopes });
  }
}

/** The words for an answer of the server. */
export function refusalText(status: number, code: unknown): string {
  if (status === 403) return t('gc_err_forbidden');
  if (status === 404 && code !== 'NOT_FOUND') return t('gc_err_off');
  switch (code) {
    case 'FULL': return t('gc_err_full');
    case 'NAME_TAKEN': return t('gc_err_name_taken');
    case 'CHANGED': return t('gc_err_changed');
    case 'NOT_FOUND': return t('gc_err_gone');
    case 'INVALID': return t('gc_err_invalid');
    default: return t('gc_err_failed');
  }
}

/** How many steps back the editor keeps (D10-20-09). */
export const STEPS_KEPT = 50;
export interface Steps { back: Draft[]; ahead: Draft[] }
export const NO_STEPS: Steps = { back: [], ahead: [] };
const same = (a: Draft, b: Draft): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Before a change: the course as it was can be gone back to, and what was undone can no longer be redone. */
export function remember(steps: Steps, before: Draft): Steps {
  const last = steps.back[steps.back.length - 1];
  if (last && same(last, before)) return { back: steps.back, ahead: [] };
  return { back: [...steps.back, copyCourse(before)].slice(-STEPS_KEPT), ahead: [] };
}

export function undo(steps: Steps, now: Draft): { steps: Steps; course: Draft } | null {
  const was = steps.back[steps.back.length - 1];
  if (!was) return null;
  return { steps: { back: steps.back.slice(0, -1), ahead: [...steps.ahead, copyCourse(now)] }, course: copyCourse(was) };
}

export function redo(steps: Steps, now: Draft): { steps: Steps; course: Draft } | null {
  const next = steps.ahead[steps.ahead.length - 1];
  if (!next) return null;
  return { steps: { back: [...steps.back, copyCourse(now)].slice(-STEPS_KEPT), ahead: steps.ahead.slice(0, -1) }, course: copyCourse(next) };
}

/** A box drawn from one corner to the other, inside the hole and on the quarter grid. */
export function boxBetween(a: Spot, b: Spot, h: DraftHole): Part | null {
  const x = snap(Math.max(0, Math.min(a.x, b.x))), z = snap(Math.max(0, Math.min(a.z, b.z)));
  const w = snap(Math.min(h.w, Math.max(a.x, b.x)) - x), d = snap(Math.min(h.d, Math.max(a.z, b.z)) - z);
  return w >= COURSE_LIMITS.minPart && d >= COURSE_LIMITS.minPart ? { x, z, w, d } : null;
}
