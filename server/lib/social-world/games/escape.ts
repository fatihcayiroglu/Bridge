// COPY of client/staging/bridge-core/activities/games/escape.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Escape Room 3D — an original cooperative two-room puzzle.
 * Room 1: three notes each reveal one keypad digit, and a painting shows a
 *         lever pattern. A clue is shown ONLY to the player who examined it,
 *         so players must talk to each other.
 * Room 2: four levers must match the painting while two pressure plates are
 *         held at the same time; then the exit unlocks.
 * Codes and patterns are seeded per round. Wrong codes trigger a team-wide
 * cooldown, so brute force cannot beat the clock. All interactions are range-
 * checked on the server against the player's authoritative position.
 */
import { at, type Box, type Vec2, dist, exactKeys, parseStick, resolveCircleBox, round4, steer, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, box, colorFor, cyl } from './scene';
import { atan2 } from './trig';

const R = 0.4;
const RUN = 5;
const REACH = 1.8;
const TIME_LIMIT = 600;
const WRONG_CODE_COOLDOWN = 3;

export const INTERACTABLES: Readonly<Record<string, Vec2>> = Object.freeze({
  'note-1': { x: 2, z: 2 }, 'note-2': { x: 12, z: 2 }, 'note-3': { x: 2, z: 10 }, painting: { x: 7, z: 0.6 },
  keypad: { x: 13.2, z: 4.2 }, 'lever-1': { x: 20, z: 1 }, 'lever-2': { x: 23, z: 1 }, 'lever-3': { x: 26, z: 1 }, 'lever-4': { x: 29, z: 1 },
});
const PLATES: readonly Vec2[] = Object.freeze([{ x: 19, z: 10 }, { x: 28, z: 10 }]);
const OUTER: readonly Box[] = Object.freeze([
  { x: -1, z: -1, w: 32, d: 1 }, { x: -1, z: 12, w: 32, d: 1 }, { x: -1, z: -1, w: 1, d: 14 },
  { x: 14, z: -1, w: 2, d: 6 }, { x: 14, z: 7, w: 2, d: 6 }, { x: 30, z: -1, w: 1, d: 6 }, { x: 30, z: 7, w: 1, d: 6 },
] as Box[]);
const INNER_DOOR: Box = { x: 14, z: 5, w: 2, d: 2 };
const EXIT_DOOR: Box = { x: 30, z: 5, w: 1, d: 2 };

interface EPlayer { id: string; pos: Vec2; vel: Vec2; input: StickInput; facing: number; clues: Set<string> }
export interface EscapeState {
  players: EPlayer[]; code: string; pattern: boolean[]; levers: boolean[]; innerOpen: boolean; exitOpen: boolean;
  cooldown: number; time: number; escaped: boolean; done: boolean; event: string; attempts: number;
}
type EscapeInput = StickInput | { kind: 'interact'; target: string; code: string | null };

function walls(s: EscapeState): Box[] {
  const list = [...OUTER];
  if (!s.innerOpen) list.push(INNER_DOOR);
  if (!s.exitOpen) list.push(EXIT_DOOR);
  return list;
}

export function clueText(s: EscapeState, clue: string): string {
  if (clue.startsWith('note-')) {
    const i = Number(clue.slice(5)) - 1;
    return `Note ${at(['I', 'II', 'III'], i)}: position ${at(['I', 'II', 'III'], i)} of the keypad code is ${s.code.charAt(i)}`;
  }
  if (clue === 'painting') return `Painting: levers ${s.pattern.map(b => (b ? 'UP' : 'down')).join(' · ')}`;
  return '';
}

export const escapeGame: GameModule<EscapeState, EscapeInput> = {
  id: 'escape-room', title: 'Escape Room 3D', minPlayers: 2, maxPlayers: 6, realtime: true, maxInputsPerSecond: 30,
  create(players, rng: Rng) {
    const code = Array.from({ length: 3 }, () => String(rng.int(10))).join('');
    let pattern = Array.from({ length: 4 }, () => rng.next() < 0.5);
    if (pattern.every(b => !b)) pattern = [true, false, true, false];
    const ps: EPlayer[] = players.map((id, i) => ({ id, pos: { x: 4 + (i % 3) * 2, z: 5 + Math.floor(i / 3) * 2 }, vel: { x: 0, z: 0 },
      input: { kind: 'stick', x: 0, z: 0, jump: false, action: false }, facing: 0, clues: new Set() }));
    return { players: ps, code, pattern, levers: [false, false, false, false], innerOpen: false, exitOpen: false, cooldown: 0, time: 0,
      escaped: false, done: false, event: 'find the way out', attempts: 0 };
  },
  parseInput(raw) {
    const stick = parseStick(raw);
    if (stick) return stick;
    if (!exactKeys(raw, ['kind', 'target', 'code']) || raw.kind !== 'interact' || typeof raw.target !== 'string'
        || !Object.prototype.hasOwnProperty.call(INTERACTABLES, raw.target)) return null;
    if (raw.code !== null && (typeof raw.code !== 'string' || !/^[0-9]{3}$/.test(raw.code))) return null;
    return { kind: 'interact', target: raw.target, code: raw.code };
  },
  apply(s, player, input) {
    const p = s.players.find(x => x.id === player);
    if (!p) throw new Error('not_in_round');
    if (input.kind === 'stick') { p.input = input; return; }
    if (s.done) throw new Error('round_finished');
    if (dist(p.pos, at(INTERACTABLES, input.target)) > REACH) throw new Error('too_far');
    if (input.target.startsWith('note-') || input.target === 'painting') { p.clues.add(input.target); return; }
    if (input.target === 'keypad') {
      if (s.innerOpen) return;
      if (input.code === null) throw new Error('code_required');
      if (s.cooldown > 0) throw new Error('keypad_cooldown');
      s.attempts++;
      if (input.code === s.code) { s.innerOpen = true; s.event = `${p.id} unlocked the inner door`; }
      else { s.cooldown = WRONG_CODE_COOLDOWN; s.event = `${p.id} entered a wrong code`; }
      return;
    }
    const lever = Number(input.target.slice(6)) - 1;
    s.levers[lever] = !s.levers[lever];
    s.event = `${p.id} pulled lever ${lever + 1}`;
  },
  tick(s, dt) {
    if (s.done) return;
    s.time += dt;
    s.cooldown = Math.max(0, s.cooldown - dt);
    const w = walls(s);
    for (const p of s.players) {
      steer(p.vel, { x: p.input.x, z: p.input.z }, RUN, 30, dt);
      if (Math.hypot(p.input.x, p.input.z) > 0.1) p.facing = atan2(p.input.z, p.input.x);
      p.pos.x += p.vel.x * dt; p.pos.z += p.vel.z * dt;
      for (const b of w) resolveCircleBox(p.pos, R, b);
    }
    const platesHeld = PLATES.every(pl => s.players.some(p => dist(p.pos, pl) < 1));
    if (!s.exitOpen && platesHeld && s.levers.every((l, i) => l === s.pattern[i])) { s.exitOpen = true; s.event = 'the exit is open!'; }
    if (s.exitOpen && s.players.some(p => p.pos.x > 31)) { s.escaped = true; s.done = true; s.event = 'escaped!'; }
    if (s.time >= TIME_LIMIT) s.done = true;
  },
  remove(s, player) { s.players = s.players.filter(p => p.id !== player); if (s.players.length === 0) s.done = true; },
  result(s): GameResult {
    const score = s.escaped ? Math.max(1, Math.round(TIME_LIMIT - s.time)) : 0;
    const scores = Object.fromEntries(s.players.map(p => [p.id, score]));
    if (!s.done) return { finished: false, winners: [], scores };
    return { finished: true, winners: s.escaped ? s.players.map(p => p.id) : [], scores, reason: s.escaped ? 'escaped' : 'time_up' };
  },
  view(s, viewer) {
    const me = s.players.find(p => p.id === viewer);
    return { viewer, time: round4(s.time), limit: TIME_LIMIT, innerOpen: s.innerOpen, exitOpen: s.exitOpen, levers: [...s.levers],
      cooldown: round4(s.cooldown), event: s.event,
      // Clues are private to whoever examined them; the code itself is never sent.
      clues: me ? [...me.clues].sort().map(c => clueText(s, c)) : [],
      plates: PLATES.map(pl => s.players.some(p => dist(p.pos, pl) < 1)),
      players: s.players.map(p => ({ id: p.id, x: round4(p.pos.x), z: round4(p.pos.z), f: round4(p.facing) })) };
  },
};

export interface EscapeView { viewer: string; time: number; limit: number; innerOpen: boolean; exitOpen: boolean; levers: boolean[]; cooldown: number; event: string; clues: string[]; plates: boolean[]; players: { id: string; x: number; z: number; f: number }[] }

export function nearestInteractable(x: number, z: number): string | null {
  let best: string | null = null, bestD = REACH;
  for (const [id, p] of Object.entries(INTERACTABLES)) { const d = Math.hypot(p.x - x, p.z - z); if (d <= bestD) { best = id; bestD = d; } }
  return best;
}

export function escapeScene(v: EscapeView): Scene {
  const prims: Prim[] = [box(7, -0.1, 6, 14, 0.2, 12, [0.55, 0.45, 0.35]), box(23, -0.1, 6, 14, 0.2, 12, [0.4, 0.42, 0.5]), box(15, -0.1, 6, 2, 0.2, 2, [0.5, 0.5, 0.5])];
  for (const b of OUTER) prims.push(box(b.x + b.w / 2, 1.5, b.z + b.d / 2, b.w, 3, b.d, [0.8, 0.78, 0.72]));
  if (!v.innerOpen) prims.push(box(15, 1.25, 6, 0.4, 2.5, 2, [0.5, 0.3, 0.15]));
  if (!v.exitOpen) prims.push(box(30.5, 1.25, 6, 0.4, 2.5, 2, [0.35, 0.2, 0.1]));
  else prims.push(box(33, -0.05, 6, 4, 0.1, 4, [0.95, 0.9, 0.5]));
  for (const id of ['note-1', 'note-2', 'note-3']) { const p = at(INTERACTABLES, id); prims.push(cyl(p.x, 0.5, p.z, 0.6, 1, [0.6, 0.6, 0.65]), box(p.x, 1.05, p.z, 0.5, 0.05, 0.35, [0.98, 0.96, 0.85])); }
  prims.push(box(7, 1.8, 0.15, 3, 2, 0.1, [0.2, 0.35, 0.6]), box(13.6, 1.3, 4.2, 0.15, 0.6, 0.5, [0.15, 0.15, 0.15]));
  v.levers.forEach((up, i) => { const p = at(INTERACTABLES, `lever-${i + 1}`); prims.push(box(p.x, 0.5, p.z, 0.6, 1, 0.4, [0.3, 0.3, 0.3]), box(p.x, up ? 1.3 : 0.9, p.z, 0.12, 0.6, 0.12, up ? [0.3, 0.85, 0.4] : [0.85, 0.3, 0.3])); });
  PLATES.forEach((pl, i) => prims.push(cyl(pl.x, 0.03, pl.z, 1.6, 0.06, at(v.plates, i) ? [0.3, 0.9, 0.4] : [0.7, 0.7, 0.2])));
  let focus = { x: 7, y: 0, z: 6 };
  const ids = v.players.map(p => p.id).sort();
  for (const p of v.players) { prims.push(...avatar(p.x, 0, p.z, p.f, colorFor(ids.indexOf(p.id)))); if (p.id === v.viewer) focus = { x: p.x, y: 0, z: p.z }; }
  const left = Math.max(0, v.limit - v.time);
  return { prims, focus, zoom: 12,
    hud: [`Time left ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}${v.cooldown > 0 ? ` · keypad locked ${v.cooldown.toFixed(1)} s` : ''}`,
      !v.players.some(p => p.id === v.viewer) ? 'Spectating' : v.clues.length ? `Your clues: ${v.clues.join(' | ')}` : 'Examine notes and the painting (action / E)', v.event] };
}
