// The room of a voice channel's world (D10-09-03): which rooms can be, and that nobody is shut in or out.
import {
  DECOR, DECOR_KINDS, MAX_ITEMS, ROOM_SPAWNS, everyPlaceReached, footprint, nearestClear, parseRoom, roomAllows, roomSolids, standsInside,
  type DecorItem,
} from '../lib/social-world/room-decor';
import { WORLD_OBSTACLES } from '../lib/social-world/world-map';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const item = (kind: DecorItem['kind'], x: number, z: number, turned = false): DecorItem => ({ kind, x, z, turned });

describe('the room of a world', () => {
  test('the plain square is walkable everywhere, and every place where people appear is free', () => {
    expect(everyPlaceReached([])).toBe(true);
    expect(parseRoom({ theme: 'classic', items: [] })).toEqual({ theme: 'classic', items: [] });
    for (const p of ROOM_SPAWNS) expect(standsInside([], p)).toBe(false);
  });

  test('things on the grid, inside the square, away from spawns, props and each other', () => {
    const ok = parseRoom({ theme: 'garden', items: [item('bench', 11.5, -2), item('tree', -11, 6), item('rug', 0, -6), item('flowers', -8, -8), { kind: 'lamp', x: 6.5, z: 10 }] });
    expect(ok).toMatchObject({ theme: 'garden', items: [{ kind: 'bench' }, { kind: 'tree' }, { kind: 'rug' }, { kind: 'flowers' }, { kind: 'lamp', turned: false }] });
    // Rugs and flowers lie on the floor: on a spawn place is fine.
    expect(parseRoom({ theme: 'night', items: [item('crate', 0, 0)] })).toBe('ON_SPAWN');
    expect(parseRoom({ theme: 'night', items: [item('crate', 14, 0)] })).toBe('OUTSIDE');
    // Turned, a bench is narrow across and long along.
    expect(parseRoom({ theme: 'night', items: [item('bench', 13, 0)] })).toBe('OUTSIDE');
    expect(parseRoom({ theme: 'night', items: [item('bench', 13, 0, true)] })).toMatchObject({ items: [{ turned: true }] });
    expect(parseRoom({ theme: 'night', items: [item('crate', 0, 8)] })).toBe('OVERLAP'); // the fountain
    expect(parseRoom({ theme: 'night', items: [item('crate', 10, 10), item('plant', 10.5, 10.5)] })).toBe('OVERLAP');
    for (const bad of [null, [], { theme: 'pink', items: [] }, { theme: 'night' }, { theme: 'night', items: [item('crate', 10.2, 10)] },
      { theme: 'night', items: [{ kind: 'sofa', x: 10, z: 10 }] }, { theme: 'night', items: [{ kind: 'crate', x: 10, z: 10, turned: 'yes' }] },
      { theme: 'night', items: [null] }, { theme: 'night', items: [{ kind: 'crate', x: Infinity, z: 10 }] }]) expect(parseRoom(bad)).toBe('INVALID');
    expect(parseRoom({ theme: 'night', items: Array.from({ length: MAX_ITEMS + 1 }, () => item('rug', 10, 10)) })).toBe('TOO_MANY');
  });

  test('a ring of things that shuts a corner in is refused; the same ring with a gap is not', () => {
    // A box of crates around (10, 10), inside the square and clear of the lamp at (12, 12).
    const ring = [];
    for (let x = 7; x <= 11; x += 1) { ring.push(item('crate', x, 7)); ring.push(item('crate', x, 11)); }
    for (let z = 8; z <= 10; z += 1) { ring.push(item('crate', 7, z)); ring.push(item('crate', 11, z)); }
    expect(parseRoom({ theme: 'classic', items: ring })).toBe('SHUTS_IN');
    const gap = ring.filter(i => !(i.x === 11 && i.z === 9)).filter(i => !(i.x === 11 && i.z === 10));
    expect(parseRoom({ theme: 'classic', items: gap })).toMatchObject({ theme: 'classic' });
  });

  test('walking: solid things stop the avatar, the floor ones do not; a moved person stands clear', () => {
    const solids = roomSolids({ theme: 'classic', items: [item('table', 5, 5), item('rug', -5, 5)] });
    expect(solids).toEqual([footprint(item('table', 5, 5))]);
    expect(roomAllows(solids, { x: 2, z: 5 }, { x: 3.5, z: 5 })).toBe(true);
    expect(roomAllows(solids, { x: 3.5, z: 5 }, { x: 4, z: 5 })).toBe(false);
    expect(roomAllows(solids, { x: 2, z: 3 }, { x: 8, z: 3 })).toBe(true);
    expect(roomAllows(solids, { x: 2, z: 5 }, { x: 8, z: 5 })).toBe(false);
    const p = nearestClear(solids, { x: 5, z: 5 });
    expect(standsInside(solids, p)).toBe(false);
    expect(Math.hypot(p.x - 5, p.z - 5)).toBeLessThan(2);
  });

  test('the Rust client knows the same things, sizes, themes and limits', () => {
    const rust = readFileSync(join(__dirname, '../../rust/bridge-game-core/src/room.rs'), 'utf8');
    for (const kind of DECOR_KINDS) {
      const { w, d, solid } = DECOR[kind];
      expect(rust).toMatch(new RegExp(`"${kind}" => Some\\(\\(Self::\\w+, ${w.toFixed(1)}, ${d.toFixed(1)}, ${solid}\\)\\)`));
    }
    for (const theme of ['classic', 'night', 'garden', 'festival', 'winter']) expect(rust).toContain(`"${theme}"`);
    expect(rust).toContain(`pub const MAX_ITEMS: usize = ${MAX_ITEMS};`);
    expect(WORLD_OBSTACLES.length).toBeGreaterThan(0);
  });
});
