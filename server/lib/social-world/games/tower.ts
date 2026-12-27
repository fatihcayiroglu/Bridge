// COPY of client/staging/bridge-core/activities/games/tower.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Tower Chaos 3D — players take turns dropping blocks from a swinging crane.
 * The crane position comes from the server clock (clients only press "drop"),
 * blocks fall under gravity, and every landing runs a static-stability check:
 * the centre of mass of everything above a block must lie over that block.
 * A miss or a collapse costs a life; the last player with lives wins.
 */
import { at, exactKeys, round4, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, box, colorFor, cyl } from './scene';
import { sin } from './trig';

const BLOCK_H = 0.8;
const BASE_W = 4;
const GRAVITY = 20;
const DROP_HEIGHT = 6;
const TURN_SECONDS = 8;
const LIVES = 3;
const WIN_HEIGHT = 30;

export interface Block { x: number; w: number; owner: string }
export interface TowerState {
  order: string[]; turn: number; lives: Record<string, number>; placed: Record<string, number>; stack: Block[];
  time: number; turnTime: number; falling: { x: number; w: number; y: number; vy: number; owner: string } | null;
  nextWidth: number; event: string; done: boolean; rng: Rng;
}
type TowerInput = { kind: 'drop' };

export function craneX(s: TowerState): number {
  const level = s.stack.length;
  const speed = 1.1 + level * 0.07;
  const amp = 3.5 + Math.min(level * 0.08, 2);
  return sin(s.time * speed) * amp;
}

/** Returns 'miss' if the block does not rest on the top, 'collapse' if the stack topples, else 'ok'. */
export function landBlock(stack: readonly Block[], block: Block): 'ok' | 'miss' | 'collapse' {
  const top = at(stack, stack.length - 1);
  const overlap = Math.min(top.x + top.w / 2, block.x + block.w / 2) - Math.max(top.x - top.w / 2, block.x - block.w / 2);
  if (overlap <= 0.05) return 'miss';
  const all = [...stack, block];
  // For every block k >= 1, the combined COM of blocks k..top must be over block k-1.
  for (let k = all.length - 1; k >= 1; k--) {
    let mass = 0, moment = 0;
    for (let i = k; i < all.length; i++) { const m = at(all, i).w; mass += m; moment += m * at(all, i).x; }
    const com = moment / mass;
    const support = at(all, k - 1);
    if (com < support.x - support.w / 2 || com > support.x + support.w / 2) return 'collapse';
  }
  return 'ok';
}

function alive(s: TowerState): string[] { return s.order.filter(p => at(s.lives, p) > 0); }
function advanceTurn(s: TowerState): void {
  const n = s.order.length;
  for (let i = 1; i <= n; i++) { const idx = (s.turn + i) % n; if (at(s.lives, at(s.order, idx)) > 0) { s.turn = idx; break; } }
  s.turnTime = 0;
  s.nextWidth = Math.max(1.4, 3.2 - s.stack.length * 0.04 + s.rng.range(-0.3, 0.3));
}
function drop(s: TowerState, owner: string): void {
  s.falling = { x: craneX(s), w: s.nextWidth, y: s.stack.length * BLOCK_H + DROP_HEIGHT, vy: 0, owner };
}

export const towerGame: GameModule<TowerState, TowerInput> = {
  id: 'tower-chaos', title: 'Tower Chaos 3D', minPlayers: 2, maxPlayers: 8, realtime: true, maxInputsPerSecond: 4,
  create(players, rng) {
    const order = rng.shuffle([...players]);
    return { order, turn: 0, lives: Object.fromEntries(order.map(p => [p, LIVES])), placed: Object.fromEntries(order.map(p => [p, 0])),
      stack: [{ x: 0, w: BASE_W, owner: '' }], time: 0, turnTime: 0, falling: null, nextWidth: 3.2, event: 'build!', done: false, rng };
  },
  parseInput(raw) { return exactKeys(raw, ['kind']) && raw.kind === 'drop' ? { kind: 'drop' } : null; },
  apply(s, player) {
    if (s.done) throw new Error('round_finished');
    if (s.falling) throw new Error('block_in_motion');
    if (s.order[s.turn] !== player) throw new Error('wrong_turn');
    drop(s, player);
  },
  tick(s, dt) {
    if (s.done) return;
    s.time += dt;
    if (!s.falling) {
      s.turnTime += dt;
      // Stalling is not allowed: the crane releases automatically.
      if (s.turnTime >= TURN_SECONDS) drop(s, at(s.order, s.turn));
      return;
    }
    const f = s.falling;
    f.vy += GRAVITY * dt; f.y -= f.vy * dt;
    const landingY = s.stack.length * BLOCK_H;
    if (f.y > landingY) return;
    const block = { x: f.x, w: f.w, owner: f.owner };
    const outcome = landBlock(s.stack, block);
    s.falling = null;
    if (outcome === 'ok') {
      s.stack.push(block); s.placed[f.owner] = at(s.placed, f.owner) + 1;
      s.event = `${f.owner} placed block ${s.stack.length - 1}`;
    } else {
      s.lives[f.owner] = at(s.lives, f.owner) - 1;
      s.event = outcome === 'miss' ? `${f.owner} missed the tower` : `${f.owner} toppled the tower!`;
      if (outcome === 'collapse') s.stack = [at(s.stack, 0)];
    }
    if (alive(s).length <= 1 || s.stack.length - 1 >= WIN_HEIGHT) { s.done = true; return; }
    advanceTurn(s);
  },
  remove(s, player) {
    s.lives[player] = 0;
    if (s.falling?.owner === player) s.falling = null;
    if (s.order[s.turn] === player && !s.done) advanceTurn(s);
    if (alive(s).length <= 1) s.done = true;
  },
  result(s): GameResult {
    const scores = { ...s.placed };
    if (!s.done) return { finished: false, winners: [], scores };
    const survivors = alive(s);
    const pool = survivors.length > 0 ? survivors : s.order;
    const best = Math.max(...pool.map(p => at(s.placed, p)));
    return { finished: true, winners: survivors.length === 1 ? survivors : pool.filter(p => s.placed[p] === best), scores, reason: 'last_builder' };
  },
  view(s, viewer) {
    return { order: [...s.order], turn: at(s.order, s.turn), lives: { ...s.lives }, placed: { ...s.placed }, viewer, event: s.event,
      crane: round4(craneX(s)), nextWidth: round4(s.nextWidth), timeLeft: round4(Math.max(0, TURN_SECONDS - s.turnTime)),
      stack: s.stack.map(b => ({ x: round4(b.x), w: round4(b.w), owner: b.owner })),
      falling: s.falling ? { x: round4(s.falling.x), y: round4(s.falling.y), w: round4(s.falling.w), owner: s.falling.owner } : null };
  },
};

/** `y` (the centre's height) and `a` (the tilt) come only from the Rust rules with rigid bodies (ADR-0019). */
export interface TowerView { order: string[]; turn: string; lives: Record<string, number>; placed: Record<string, number>; viewer: string; event: string;
  crane: number; nextWidth: number; timeLeft: number; stack: { x: number; w: number; owner: string; y?: number; a?: number }[];
  falling: { x: number; y: number; w: number; owner: string; a?: number } | null }

/** A block that leans: the tilt is drawn only when there is one, so upright scenes stay as they were. */
const leaning = (prim: Prim, a: number | undefined): Prim => (a ? { ...prim, t: a } : prim);

export function towerScene(v: TowerView): Scene {
  const prims: Prim[] = [box(0, -0.25, 0, 16, 0.5, 8, [0.35, 0.4, 0.5])];
  v.stack.forEach((b, i) => prims.push(leaning(box(b.x, b.y ?? i * BLOCK_H + BLOCK_H / 2, 0, b.w, BLOCK_H, 2.4, i === 0 ? [0.4, 0.4, 0.45] : colorFor(v.order.indexOf(b.owner))), b.a)));
  const top = v.stack.length * BLOCK_H;
  const craneY = top + DROP_HEIGHT + 1.2;
  prims.push(box(0, craneY + 0.6, 0, 12, 0.25, 0.4, [0.95, 0.75, 0.1]), cyl(v.crane, craneY, 0, 0.12, 1.2, [0.2, 0.2, 0.2]));
  if (v.falling) prims.push(leaning(box(v.falling.x, v.falling.y + BLOCK_H / 2, 0, v.falling.w, BLOCK_H, 2.4, colorFor(v.order.indexOf(v.falling.owner))), v.falling.a));
  else prims.push(box(v.crane, craneY - 1, 0, v.nextWidth, BLOCK_H, 2.4, colorFor(v.order.indexOf(v.turn))));
  const lives = v.order.map(p => `${p}${p === v.viewer ? ' (you)' : ''}: ${'♥'.repeat(Math.max(0, at(v.lives, p)))} ${at(v.placed, p)}`).join(' · ');
  return { prims, focus: { x: 0, y: top * 0.8, z: 0 }, zoom: 16 + top * 0.3,
    hud: [`Height ${v.stack.length - 1} — ${v.turn === v.viewer ? `your drop (${v.timeLeft.toFixed(1)} s)` : `${v.turn} is dropping`}`, lives, v.event] };
}
