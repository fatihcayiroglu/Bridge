// COPY of client/staging/bridge-core/activities/world-map.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities V2 / Expanded Social World: shared, deterministic geography.
 * STAGING ONLY: not a production navigation or network protocol.
 * Coordinates are metres in the X/Z floor plane; districts share walkable edges.
 */
export interface WorldPoint { readonly x: number; readonly z: number }
export interface WorldBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}
import type { MiniGameId } from './catalog';

export interface WorldDistrict {
  readonly id: 'plaza' | 'park' | 'arcade' | 'festival';
  readonly title: string;
  readonly subtitle: string;
  readonly kind: 'plaza' | 'nature' | 'games' | 'events';
  readonly bounds: WorldBounds;
}

// All edges are contiguous; crossing from one district to the next requires real,
// speed-validated movement. No client-supplied teleport or zone claim is accepted.
export const WORLD_BOUNDS: Readonly<WorldBounds> = Object.freeze({ minX: -16, maxX: 48, minZ: -16, maxZ: 48 });
export const WORLD_DISTRICTS: readonly Readonly<WorldDistrict>[] = Object.freeze([
  Object.freeze({id:'plaza', title:'Merkez Meydan', subtitle:'Buluşma, sahne ve sosyal alan', kind:'plaza', bounds:Object.freeze({minX:-16,maxX:16,minZ:-16,maxZ:16})}),
  Object.freeze({id:'park', title:'Yeşil Park', subtitle:'Yürüyüş, ağaçlar ve oturma alanları', kind:'nature', bounds:Object.freeze({minX:16,maxX:48,minZ:-16,maxZ:16})}),
  Object.freeze({id:'arcade', title:'Oyun Salonu', subtitle:'Mini Golf ve aktiviteler için girişler', kind:'games', bounds:Object.freeze({minX:-16,maxX:16,minZ:16,maxZ:48})}),
  Object.freeze({id:'festival', title:'Etkinlik Meydanı', subtitle:'Gösteriler ve topluluk buluşmaları', kind:'events', bounds:Object.freeze({minX:16,maxX:48,minZ:16,maxZ:48})}),
]);

export function isWorldPosition(value: unknown): value is WorldPoint {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<WorldPoint>;
  return typeof p.x === 'number' && typeof p.z === 'number'
    && Number.isFinite(p.x) && Number.isFinite(p.z)
    && p.x >= WORLD_BOUNDS.minX && p.x <= WORLD_BOUNDS.maxX
    && p.z >= WORLD_BOUNDS.minZ && p.z <= WORLD_BOUNDS.maxZ;
}

export function worldDistrictAt(position: WorldPoint): Readonly<WorldDistrict> | null {
  if (!isWorldPosition(position)) return null;
  const right = position.x >= 16, lower = position.z >= 16;
  return WORLD_DISTRICTS[lower ? (right ? 3 : 2) : (right ? 1 : 0)] ?? null;
}

/** For bounded client-side geometry rendering. Does not grant access to an area. */
export function visibleWorldDistricts(position: WorldPoint, radius: number): readonly Readonly<WorldDistrict>[] {
  if (!isWorldPosition(position) || !Number.isFinite(radius) || radius < 0 || radius > 128) return [];
  return WORLD_DISTRICTS.filter(d => {
    const dx=Math.max(d.bounds.minX-position.x, 0, position.x-d.bounds.maxX);
    const dz=Math.max(d.bounds.minZ-position.z, 0, position.z-d.bounds.maxZ);
    return dx*dx+dz*dz<=radius*radius;
  });
}

/** World geometry used by the *server* for collision checking; renderer copies
 * only visual geometry. Obstacles correspond to visible solid scene props. */
export interface WorldObstacle {
  readonly id: string;
  readonly bounds: WorldBounds;
}
const obstacle = (id: string, x: number, z: number, width: number, depth: number): Readonly<WorldObstacle> =>
  Object.freeze({id, bounds: Object.freeze({
    minX: x - width / 2, maxX: x + width / 2,
    minZ: z - depth / 2, maxZ: z + depth / 2,
  })});
export const WORLD_OBSTACLES: readonly Readonly<WorldObstacle>[] = Object.freeze([
  obstacle('plaza-stage', 0, -11, 8, 3),
  obstacle('plaza-fountain', 0, 8, 6, 6),
  ...([-12, 12] as const).flatMap(x => [-12, 12].map(z => obstacle(`plaza-lamp-${x}-${z}`, x, z, .85, .85))),
  ...([20, 28, 36, 44] as const).flatMap(x => [-12, 12].map(z => obstacle(`park-tree-${x}-${z}`, x, z, .85, .85))),
  ...([-7, 7] as const).map(z => obstacle(`park-bench-${z}`, 32, z, 4, .8)),
  ...([-11, -5, 5, 11] as const).map(x => obstacle(`arcade-booth-${x}`, x, 36, 3, 4)),
  obstacle('arcade-back-wall', 0, 46, 6, 1.1),
  obstacle('festival-stage', 32, 43, 17, 5),
  ...([21, 27, 37, 43] as const).flatMap(x => [22, 30].map(z => obstacle(`festival-light-${x}-${z}`, x, z, 2, 2))),
]);

export const AVATAR_COLLISION_RADIUS = 0.45;
/** Swept avatar-circle vs static, expanded AABBs: prevents walking through
 * props even when a request has a long permitted step after network delay. */
export function isWalkableWorldSegment(from: WorldPoint, to: WorldPoint): boolean {
  if (!isWorldPosition(from) || !isWorldPosition(to)) return false;
  const r = AVATAR_COLLISION_RADIUS;
  if (to.x < WORLD_BOUNDS.minX+r || to.x > WORLD_BOUNDS.maxX-r ||
      to.z < WORLD_BOUNDS.minZ+r || to.z > WORLD_BOUNDS.maxZ-r) return false;
  const dx=to.x-from.x, dz=to.z-from.z;
  for (const solid of WORLD_OBSTACLES) {
    let enter=0, leave=1, intersect=true;
    for (const [p, d, low, high] of [
      [from.x, dx, solid.bounds.minX-r, solid.bounds.maxX+r],
      [from.z, dz, solid.bounds.minZ-r, solid.bounds.maxZ+r],
    ] as const) {
      if (Math.abs(d) < 1e-12) {
        if (p < low || p > high) {intersect=false;break;}
      } else {
        const a=(low-p)/d, b=(high-p)/d;
        enter=Math.max(enter, Math.min(a,b));
        leave=Math.min(leave, Math.max(a,b));
        if (enter > leave) {intersect=false;break;}
      }
    }
    if (intersect && enter <= leave) return false;
  }
  return true;
}

export interface WorldPortal {
  readonly id: MiniGameId;
  readonly gameId: MiniGameId;
  readonly title: string;
  readonly position: WorldPoint;
  /** 'lab' means a local demo exists, not production availability. */
  readonly stage: 'lab' | 'planned';
  readonly activationRadius: number;
}
const portal = (id: MiniGameId, title: string, x: number, z: number, stage: 'lab' | 'planned'): Readonly<WorldPortal> =>
  Object.freeze({id, gameId:id, title, position:Object.freeze({x,z}), stage, activationRadius:2.0});
export const WORLD_PORTALS: readonly Readonly<WorldPortal>[] = Object.freeze([
  portal('mini-golf', 'Mini Golf 3D', -12, 23, 'lab'),
  portal('eight-ball-pool', '8-Ball Pool 3D', -6, 23, 'lab'),
  portal('tower-chaos', 'Tower Chaos 3D', 0, 23, 'lab'),
  portal('mini-kart-racing', 'Mini Kart Racing', 6, 23, 'lab'),
  portal('parkour-party', 'Parkour Party', 12, 23, 'lab'),
  portal('mini-football', 'Mini Football', -12, 42, 'lab'),
  portal('hide-and-seek', 'Hide & Seek 3D', -6, 42, 'lab'),
  portal('dodgeball-arena', 'Dodgeball Arena', 0, 42, 'lab'),
  portal('escape-room', 'Escape Room 3D', 6, 42, 'lab'),
  portal('last-one-standing', 'Last One Standing', 12, 42, 'lab'),
]);
export function nearbyWorldPortal(position: WorldPoint, portalId: string): Readonly<WorldPortal> | null {
  if (!isWorldPosition(position) || typeof portalId !== 'string') return null;
  const item = WORLD_PORTALS.find(p=>p.id===portalId);
  return item && Math.hypot(position.x-item.position.x, position.z-item.position.z) <= item.activationRadius ? item : null;
}
