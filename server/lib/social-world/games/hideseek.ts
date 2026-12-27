// COPY of client/staging/bridge-core/activities/games/hideseek.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Hide & Seek 3D — an original walled garden maze. One random seeker waits
 * frozen while hiders scatter, then tags hiders by reaching them with line of
 * sight. Tagged hiders join the seekers. Anti-wallhack: the server only sends a
 * viewer the players they can actually see (teammates, or line of sight within
 * view range); hidden positions never leave the server.
 */
import { at, type Box, type Vec2, dist, lineOfSight, parseStick, resolveCircleBox, round4, steer, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, box } from './scene';
import { atan2, cos, sin } from './trig';

export const ARENA = Object.freeze({ w: 40, d: 40 });
export const WALLS: readonly Box[] = Object.freeze([
  { x: 6, z: 6, w: 10, d: 1 }, { x: 24, z: 6, w: 10, d: 1 }, { x: 6, z: 6, w: 1, d: 10 }, { x: 33, z: 6, w: 1, d: 10 },
  { x: 12, z: 14, w: 1, d: 12 }, { x: 27, z: 14, w: 1, d: 12 }, { x: 16, z: 19, w: 8, d: 1 },
  { x: 6, z: 24, w: 1, d: 10 }, { x: 33, z: 24, w: 1, d: 10 }, { x: 6, z: 33, w: 10, d: 1 }, { x: 24, z: 33, w: 10, d: 1 },
  { x: 18, z: 2, w: 4, d: 3 }, { x: 18, z: 35, w: 4, d: 3 }, { x: 1, z: 18, w: 3, d: 4 }, { x: 36, z: 18, w: 3, d: 4 },
] as Box[]);
const R = 0.45;
const HIDER_SPEED = 6;
const SEEKER_SPEED = 6.6;
const HIDE_SECONDS = 15;
const SEEK_SECONDS = 120;
const TAG_RANGE = 1.6;
const VIEW_RANGE = 14;

interface HPlayer { id: string; seeker: boolean; pos: Vec2; vel: Vec2; input: StickInput; facing: number; taggedAt: number | null; tags: number }
export interface HideSeekState { players: HPlayer[]; time: number; firstSeeker: string; done: boolean; event: string }

export function visibleTo(s: HideSeekState, viewer: HPlayer, other: HPlayer): boolean {
  if (viewer.id === other.id || viewer.seeker === other.seeker) return true;
  return dist(viewer.pos, other.pos) <= VIEW_RANGE && lineOfSight(viewer.pos, other.pos, WALLS);
}

function move(p: HPlayer, speed: number, dt: number): void {
  steer(p.vel, { x: p.input.x, z: p.input.z }, speed, 40, dt);
  if (Math.hypot(p.input.x, p.input.z) > 0.1) p.facing = atan2(p.input.z, p.input.x);
  p.pos.x += p.vel.x * dt; p.pos.z += p.vel.z * dt;
  for (const w of WALLS) resolveCircleBox(p.pos, R, w);
  p.pos.x = Math.min(ARENA.w - R, Math.max(R, p.pos.x));
  p.pos.z = Math.min(ARENA.d - R, Math.max(R, p.pos.z));
}

export const hideSeekGame: GameModule<HideSeekState, StickInput> = {
  id: 'hide-and-seek', title: 'Hide & Seek 3D', minPlayers: 3, maxPlayers: 12, realtime: true, maxInputsPerSecond: 30,
  secret: true,
  create(players, rng: Rng) {
    const order = rng.shuffle([...players]);
    const ps: HPlayer[] = order.map((id, i) => ({ id, seeker: i === 0, pos: { x: 20 + cos(i) * 2, z: 23 + sin(i) * 2 },
      vel: { x: 0, z: 0 }, input: { kind: 'stick', x: 0, z: 0, jump: false, action: false }, facing: 0, taggedAt: null, tags: 0 }));
    at(ps, 0).pos = { x: 20, z: 10 };
    return { players: ps, time: 0, firstSeeker: at(order, 0), done: false, event: `${at(order, 0)} is seeking — hide!` };
  },
  parseInput: parseStick,
  apply(s, player, input) { const p = s.players.find(x => x.id === player); if (!p) throw new Error('not_in_round'); p.input = input; },
  tick(s, dt) {
    if (s.done) return;
    s.time += dt;
    const seeking = s.time >= HIDE_SECONDS;
    for (const p of s.players) {
      if (p.seeker && !seeking) { p.vel = { x: 0, z: 0 }; continue; }
      move(p, p.seeker ? SEEKER_SPEED : HIDER_SPEED, dt);
    }
    if (!seeking) return;
    for (const seeker of s.players.filter(p => p.seeker)) {
      if (!seeker.input.action) continue;
      for (const h of s.players) {
        if (h.seeker || dist(seeker.pos, h.pos) > TAG_RANGE || !lineOfSight(seeker.pos, h.pos, WALLS)) continue;
        h.seeker = true; h.taggedAt = round4(s.time - HIDE_SECONDS); seeker.tags++;
        s.event = `${seeker.id} found ${h.id}`;
      }
    }
    if (s.players.every(p => p.seeker) || s.time >= HIDE_SECONDS + SEEK_SECONDS) s.done = true;
  },
  remove(s, player) {
    s.players = s.players.filter(p => p.id !== player);
    if (!s.players.some(p => p.seeker) || s.players.every(p => p.seeker)) s.done = true;
  },
  result(s): GameResult {
    const hiders = s.players.filter(p => !p.seeker);
    const scores = Object.fromEntries(s.players.map(p => [p.id, p.tags * 10 + Math.round(p.taggedAt ?? (p.seeker && p.id === s.firstSeeker ? 0 : Math.max(0, s.time - HIDE_SECONDS)))]));
    if (!s.done) return { finished: false, winners: [], scores };
    return hiders.length > 0
      ? { finished: true, winners: hiders.map(h => h.id), scores, reason: 'hiders_survived' }
      : { finished: true, winners: s.players.filter(p => p.id === s.firstSeeker || p.tags > 0).map(p => p.id), scores, reason: 'all_found' };
  },
  view(s, viewer) {
    const me = s.players.find(p => p.id === viewer);
    const visible = me ? s.players.filter(o => visibleTo(s, me, o)) : [];
    return { viewer, time: round4(s.time), hideSeconds: HIDE_SECONDS, seekSeconds: SEEK_SECONDS, event: s.event,
      hidersLeft: s.players.filter(p => !p.seeker).length,
      players: visible.map(p => ({ id: p.id, seeker: p.seeker, x: round4(p.pos.x), z: round4(p.pos.z), f: round4(p.facing) })) };
  },
};

export interface HideSeekView { viewer: string; time: number; hideSeconds: number; seekSeconds: number; event: string; hidersLeft: number; players: { id: string; seeker: boolean; x: number; z: number; f: number }[] }

export function hideSeekScene(v: HideSeekView): Scene {
  const prims: Prim[] = [box(ARENA.w / 2, -0.1, ARENA.d / 2, ARENA.w, 0.2, ARENA.d, [0.42, 0.62, 0.35])];
  for (const w of WALLS) prims.push(box(w.x + w.w / 2, 1.25, w.z + w.d / 2, w.w, 2.5, w.d, [0.25, 0.45, 0.25]));
  prims.push(box(ARENA.w / 2, 0.75, -0.25, ARENA.w, 1.5, 0.5, [0.5, 0.4, 0.3]), box(ARENA.w / 2, 0.75, ARENA.d + 0.25, ARENA.w, 1.5, 0.5, [0.5, 0.4, 0.3]),
    box(-0.25, 0.75, ARENA.d / 2, 0.5, 1.5, ARENA.d, [0.5, 0.4, 0.3]), box(ARENA.w + 0.25, 0.75, ARENA.d / 2, 0.5, 1.5, ARENA.d, [0.5, 0.4, 0.3]));
  let focus = { x: ARENA.w / 2, y: 0, z: ARENA.d / 2 };
  const me = v.players.find(p => p.id === v.viewer);
  for (const p of v.players) {
    prims.push(...avatar(p.x, 0, p.z, p.f, p.seeker ? [0.9, 0.25, 0.25] : [0.3, 0.6, 0.95]));
    if (p.id === v.viewer) focus = { x: p.x, y: 0, z: p.z };
  }
  const hiding = v.time < v.hideSeconds;
  const left = hiding ? v.hideSeconds - v.time : v.hideSeconds + v.seekSeconds - v.time;
  return { prims, focus, zoom: 13,
    hud: [`${hiding ? 'Hide' : 'Seek'} phase · ${Math.max(0, left).toFixed(0)} s`, me ? (me.seeker ? 'You are SEEKING: press action next to a hider you can see' : 'You are HIDING: stay out of sight') : 'Spectating', `${v.hidersLeft} hiders left · ${v.event}`] };
}
