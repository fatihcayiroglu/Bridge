// Unit tests covering all branches of client/js/core/golf-course/golf-course.ts (D10-10-20, D10-20-02).
import { describe, expect, it } from 'vitest';
import {
  COURSE_LIMITS, NO_STEPS, STEPS_KEPT, boxBetween, copyCourse, draftOf, newCourse, newHole,
  playable, problemOf, problemText, redo, refusalText, remember, snap, undo,
  type Draft, type DraftHole, type Problem,
} from '../js/core/golf-course/golf-course.ts';

function validHole(): DraftHole {
  return {
    name: 'Hole 1',
    w: 20,
    d: 10,
    par: 3,
    tee: { x: 2, z: 5 },
    cup: { x: 18, z: 5 },
    walls: [{ x: 9.5, z: 0, w: 1, d: 5 }],
    slopes: [{ x: 4, z: 2, w: 2, d: 2, ax: 1, az: -1 }],
  };
}

describe('golf-course model', () => {
  it('snaps to quarter units and builds/copies/parses courses', () => {
    expect(snap(1.13)).toBe(1.25);
    expect(snap(1.12)).toBe(1);

    const base = newCourse();
    expect(base.holes).toHaveLength(1);
    const copy = copyCourse(base);
    copy.holes[0]!.tee.x = 99;
    expect(base.holes[0]!.tee.x).not.toBe(99);

    // draftOf valid and invalid inputs
    const parsed = draftOf({ name: 'Meadow', holes: [validHole()] });
    expect(parsed.name).toBe('Meadow');
    expect(parsed.holes).toHaveLength(1);
    expect(playable(parsed)).toBe(true);

    const fallback = draftOf({ name: '', holes: [] });
    expect(fallback.name).toBe('');
    expect(fallback.holes).toHaveLength(1);
    expect(playable(fallback)).toBe(false);
  });

  it('detects every hole problem and returns localized text for each', () => {
    const L = COURSE_LIMITS;
    expect(problemOf(validHole())).toBeNull();
    expect(problemOf({ ...validHole(), name: '   ' })).toBe('NAME');
    expect(problemOf({ ...validHole(), name: 'x'.repeat(L.name + 1) })).toBe('NAME');
    expect(problemOf({ ...validHole(), w: L.minSide - 1 })).toBe('SIZE');
    expect(problemOf({ ...validHole(), d: L.maxSide + 1 })).toBe('SIZE');
    expect(problemOf({ ...validHole(), par: 2.5 })).toBe('PAR');
    expect(problemOf({ ...validHole(), par: L.minPar - 1 })).toBe('PAR');
    expect(problemOf({ ...validHole(), par: L.maxPar + 1 })).toBe('PAR');
    expect(problemOf({ ...validHole(), tee: { x: 0, z: 5 } })).toBe('TEE_OUTSIDE');
    expect(problemOf({ ...validHole(), cup: { x: 20, z: 5 } })).toBe('CUP_OUTSIDE');
    expect(problemOf({ ...validHole(), tee: { x: 5, z: 5 }, cup: { x: 5.5, z: 5 } })).toBe('TOO_CLOSE');

    const tooManyWalls = Array.from({ length: L.walls + 1 }, () => ({ x: 6, z: 1, w: 1, d: 1 }));
    expect(problemOf({ ...validHole(), walls: tooManyWalls })).toBe('TOO_MANY');
    const tooManySlopes = Array.from({ length: L.slopes + 1 }, () => ({ x: 6, z: 1, w: 1, d: 1, ax: 0, az: 0 }));
    expect(problemOf({ ...validHole(), slopes: tooManySlopes })).toBe('TOO_MANY');

    expect(problemOf({ ...validHole(), walls: [{ x: 19.5, z: 0, w: 2, d: 2 }] })).toBe('PART_OUTSIDE');
    expect(problemOf({ ...validHole(), slopes: [{ x: 4, z: 2, w: 2, d: 2, ax: L.maxPull + 1, az: 0 }] })).toBe('PULL');
    expect(problemOf({ ...validHole(), walls: [{ x: 1.5, z: 4.5, w: 1, d: 1 }] })).toBe('WALL_ON_TEE');
    expect(problemOf({ ...validHole(), walls: [{ x: 17.5, z: 4.5, w: 1, d: 1 }] })).toBe('WALL_ON_CUP');
    expect(problemOf({ ...validHole(), walls: [{ x: 9.5, z: 0, w: 1, d: 10 }] })).toBe('UNREACHABLE');

    const problems: Problem[] = [
      'NAME', 'SIZE', 'PAR', 'TEE_OUTSIDE', 'CUP_OUTSIDE', 'TOO_CLOSE',
      'PART_OUTSIDE', 'PULL', 'WALL_ON_TEE', 'WALL_ON_CUP', 'UNREACHABLE', 'TOO_MANY',
    ];
    for (const p of problems) {
      expect(typeof problemText(p)).toBe('string');
      expect(problemText(p).length).toBeGreaterThan(0);
    }
  });

  it('maps server refusal statuses and codes to messages', () => {
    expect(refusalText(403, 'FORBIDDEN').length).toBeGreaterThan(0);
    expect(refusalText(404, 'WORLD_OFF').length).toBeGreaterThan(0);
    for (const code of ['FULL', 'NAME_TAKEN', 'CHANGED', 'NOT_FOUND', 'INVALID', 'OTHER']) {
      expect(refusalText(409, code).length).toBeGreaterThan(0);
    }
  });

  it('tracks undo/redo history up to STEPS_KEPT and deduplicates identical snapshots', () => {
    const d1: Draft = { name: 'A', holes: [newHole(1)] };
    const d2: Draft = { name: 'B', holes: [newHole(1)] };
    expect(undo(NO_STEPS, d1)).toBeNull();
    expect(redo(NO_STEPS, d1)).toBeNull();

    let steps = remember(NO_STEPS, d1);
    steps = remember(steps, d1); // duplicate ignored
    expect(steps.back).toHaveLength(1);

    const undone = undo(steps, d2);
    expect(undone?.course.name).toBe('A');
    const redone = redo(undone!.steps, undone!.course);
    expect(redone?.course.name).toBe('B');

    // Cap at STEPS_KEPT
    let many = NO_STEPS;
    for (let i = 0; i < STEPS_KEPT + 5; i++) {
      many = remember(many, { name: `C${i}`, holes: [newHole(1)] });
    }
    expect(many.back).toHaveLength(STEPS_KEPT);
  });

  it('clamps and snaps boxBetween, returning null when smaller than minPart', () => {
    const h = validHole();
    expect(boxBetween({ x: -2, z: -1 }, { x: 5.1, z: 3.1 }, h)).toEqual({ x: 0, z: 0, w: 5, d: 3 });
    expect(boxBetween({ x: 5, z: 5 }, { x: 5.1, z: 5.1 }, h)).toBeNull();
  });
});
