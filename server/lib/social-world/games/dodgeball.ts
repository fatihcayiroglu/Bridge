// COPY of client/staging/bridge-core/activities/games/dodgeball.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Dodgeball Arena — two teams on a split court. Players may not cross the
 * centre line; they pick up free balls, throw them (server-computed flight),
 * and a live ball that reaches an opponent knocks them out. A player holding a
 * ball who presses action while a live ball arrives catches it, putting the
 * thrower out instead. Last team standing wins.
 */
import { at, type Vec2, containCircle, dist, exactKeys, finiteIn, len, norm, parseStick, round4, steer, type StickInput, Rng } from './kit';
import type { GameModule, GameResult } from './match';
import { type Prim, type Scene, avatar, ball, box } from './scene';
import { atan2, cos, sin } from './trig';

export const COURT: Court = Object.freeze({ hw: 12, hd: 6 });
const COURT_USUAL = COURT;
const R = 0.5;
const BALL_R = 0.3;
const RUN = 6;
const THROW_SPEED = 18;
const LIVE_TIME = 0.9;
const PICK_RANGE = R + BALL_R + 0.4;
const CATCH_WINDOW = 0.35;
const BALL_SUBSTEPS = 4;
const BALL_COUNT = 5;
const TIME_LIMIT = 150;
/** How far apart the balls lie along the centre line at the start. */
const BALL_GAP = 2.2;

/** Half the length and half the width of a court. */
export interface Court { readonly hw: number; readonly hd: number }

/**
 * What a court built by a community may be (D10-20-02): sixteen to forty long, twelve to twenty-four wide, so that six
 * players of a team line up on their half, and one to nine balls, as many as lie along the centre line a unit clear of
 * the walls. The court every server has is twenty-four by twelve with five balls.
 */
export const COURT_LIMITS = Object.freeze({ name: 40, length: [16, 40], width: [12, 24], balls: [1, 9] } as const);

/** A court as the rules run it; sent anywhere (to the Rust rules, in a vector) it goes as it was built. */
export interface DodgeCourt { readonly name: string; readonly court: readonly [number, number, number]; toJSON(): unknown }

const named = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);

/** The first measure out of bounds, or null: `length`, `width` or `balls` (more than lie along the line counts as one). */
export function courtProblem(length: number, width: number, balls: number): 'length' | 'width' | 'balls' | null {
  const L = COURT_LIMITS;
  if (!finiteIn(length, L.length[0], L.length[1])) return 'length';
  if (!finiteIn(width, L.width[0], L.width[1])) return 'width';
  if (!Number.isInteger(balls) || balls < L.balls[0] || balls > L.balls[1] || (balls - 1) / 2 * BALL_GAP > width / 2 - 1) return 'balls';
  return null;
}

/** What a host may choose, `{ name, court: [length, width, balls] }`, read strictly: anything else is no court at all. */
export function parseDodgeCourt(raw: unknown): DodgeCourt | null {
  if (!exactKeys(raw, ['name', 'court']) || !named(raw.name, COURT_LIMITS.name)) return null;
  if (!Array.isArray(raw.court) || raw.court.length !== 3 || !raw.court.every(v => typeof v === 'number')) return null;
  const [length, width, balls] = raw.court as [number, number, number];
  if (courtProblem(length, width, balls) !== null) return null;
  const name = raw.name.trim();
  const court = [length, width, balls] as const;
  return { name, court, toJSON: () => ({ name, court: [...court] }) };
}

interface DPlayer { id: string; team: 0 | 1; pos: Vec2; vel: Vec2; input: StickInput; facing: number; out: boolean; holding: number | null; actionHeld: boolean; hits: number; catching: number }
interface DBall { pos: Vec2; vel: Vec2; holder: string | null; thrower: string | null; live: number; team: 0 | 1 | null }
export interface DodgeState { players: DPlayer[]; balls: DBall[]; time: number; event: string; done: boolean; court: Court; courtName: string | null; measures: readonly [number, number, number] | null }

function side(team: 0 | 1, hw: number): [number, number] { return team === 0 ? [-hw, 0] : [0, hw]; }

export function stepDodge(s: DodgeState, dt: number): void {
  const COURT = s.court;
  s.time += dt;
  for (const p of s.players) {
    if (p.out) continue;
    p.catching = Math.max(0, p.catching - dt);
    steer(p.vel, { x: p.input.x, z: p.input.z }, p.holding !== null ? RUN * 0.85 : RUN, 40, dt);
    if (Math.hypot(p.input.x, p.input.z) > 0.1) p.facing = atan2(p.input.z, p.input.x);
    p.pos.x += p.vel.x * dt; p.pos.z += p.vel.z * dt;
    const [minX, maxX] = side(p.team, COURT.hw);
    containCircle(p.pos, p.vel, R, minX, -COURT.hd, maxX, COURT.hd, 0);
    const pressed = p.input.action && !p.actionHeld;
    p.actionHeld = p.input.action;
    if (!pressed) continue;
    if (p.holding !== null) {
      // Throw toward the stick direction, or straight at the other half.
      const b = at(s.balls, p.holding);
      const stick = { x: p.input.x, z: p.input.z };
      const dir = len(stick) > 0.2 ? norm(stick) : { x: p.team === 0 ? 1 : -1, z: 0 };
      b.holder = null; b.thrower = p.id; b.team = p.team; b.live = LIVE_TIME;
      b.pos = { x: p.pos.x + dir.x * (R + BALL_R + 0.05), z: p.pos.z + dir.z * (R + BALL_R + 0.05) };
      b.vel = { x: dir.x * THROW_SPEED, z: dir.z * THROW_SPEED };
      p.holding = null;
      continue;
    }
    // Pick up a free ball in reach; otherwise brace to catch for a short window.
    const free = s.balls.findIndex(b => b.holder === null && b.live <= 0 && len(b.vel) < 4 && dist(b.pos, p.pos) <= PICK_RANGE);
    if (free >= 0) { at(s.balls, free).holder = p.id; at(s.balls, free).vel = { x: 0, z: 0 }; p.holding = free; }
    else p.catching = CATCH_WINDOW;
  }
  for (const b of s.balls) {
    if (b.holder !== null) {
      const h = s.players.find(p => p.id === b.holder)!;
      b.pos = { x: h.pos.x + cos(h.facing) * 0.6, z: h.pos.z + sin(h.facing) * 0.6 };
      continue;
    }
    // Sub-stepped flight so a fast throw cannot tunnel through a player.
    const h = dt / BALL_SUBSTEPS;
    for (let k = 0; k < BALL_SUBSTEPS; k++) {
      b.pos.x += b.vel.x * h; b.pos.z += b.vel.z * h;
      if (containCircle(b.pos, b.vel, BALL_R, -COURT.hw, -COURT.hd, COURT.hw, COURT.hd, 0.5)) b.live = 0;
      if (b.live <= 0) continue;
      const victim = s.players.find(p => !p.out && p.team !== b.team && dist(p.pos, b.pos) < R + BALL_R);
      if (!victim) continue;
      const thrower = s.players.find(p => p.id === b.thrower);
      if (victim.catching > 0 && victim.holding === null) {
        // Clean catch: the thrower is out and the catcher keeps the ball.
        if (thrower && !thrower.out) { thrower.out = true; dropBall(s, thrower); }
        b.holder = victim.id; b.live = 0; b.team = null; b.vel = { x: 0, z: 0 };
        victim.holding = s.balls.indexOf(b); victim.catching = 0;
        s.event = `${victim.id} caught ${b.thrower}'s throw!`;
        break;
      }
      victim.out = true; dropBall(s, victim);
      if (thrower) thrower.hits++;
      s.event = `${b.thrower} hit ${victim.id}`;
      b.live = 0; b.vel = { x: -b.vel.x * 0.2, z: -b.vel.z * 0.2 };
      break;
    }
    if (b.holder !== null) continue;
    const sp = len(b.vel);
    if (sp > 0) { const ns = Math.max(0, sp - (b.live > 0 ? 1 : 9) * dt); b.vel.x *= ns / sp; b.vel.z *= ns / sp; }
    if (b.live > 0) b.live -= dt;
  }
}

function dropBall(s: DodgeState, p: DPlayer): void {
  if (p.holding === null) return;
  const b = at(s.balls, p.holding);
  b.holder = null; b.vel = { x: 0, z: 0 }; b.live = 0; p.holding = null;
}

function teamAlive(s: DodgeState, t: 0 | 1): number { return s.players.filter(p => p.team === t && !p.out).length; }

export const dodgeballGame: GameModule<DodgeState, StickInput> = {
  id: 'dodgeball-arena', title: 'Dodgeball Arena', minPlayers: 2, maxPlayers: 12, realtime: true, maxInputsPerSecond: 30,
  create(players, rng: Rng, setup?: unknown) {
    const built = (setup as { course?: DodgeCourt } | undefined)?.course ?? null;
    const COURT = built ? { hw: built.court[0] / 2, hd: built.court[1] / 2 } : COURT_USUAL;
    const n = built ? built.court[2] : BALL_COUNT;
    const count: [number, number] = [0, 0];
    const ps: DPlayer[] = rng.shuffle([...players]).map((id, i) => {
      const team = (i % 2) as 0 | 1; const k = count[team]++;
      return { id, team, pos: { x: (team === 0 ? -1 : 1) * (COURT.hw - 2), z: (k - 2.5) * 2 }, vel: { x: 0, z: 0 },
        input: { kind: 'stick', x: 0, z: 0, jump: false, action: false }, facing: team === 0 ? 0 : Math.PI, out: false, holding: null, actionHeld: false, hits: 0, catching: 0 };
    });
    const balls: DBall[] = Array.from({ length: n }, (_, i) => ({ pos: { x: (i % 2 === 0 ? -0.8 : 0.8), z: (i - (n - 1) / 2) * BALL_GAP }, vel: { x: 0, z: 0 }, holder: null, thrower: null, live: 0, team: null }));
    return { players: ps, balls, time: 0, event: 'rush for the balls!', done: false,
      court: COURT, courtName: built ? built.name : null, measures: built ? built.court : null };
  },
  /** `{ course }`, a court already read by `parseDodgeCourt`, or nothing for the court every server has. */
  parseSetup(raw: unknown): { course: DodgeCourt } | null {
    if (!exactKeys(raw, ['course'])) return null;
    const course = parseDodgeCourt(raw.course);
    return course ? { course } : null;
  },
  parseInput: parseStick,
  apply(s, player, input) { const p = s.players.find(x => x.id === player); if (!p) throw new Error('not_in_round'); p.input = input; },
  tick(s, dt) {
    if (s.done) return;
    stepDodge(s, dt);
    if (teamAlive(s, 0) === 0 || teamAlive(s, 1) === 0 || s.time >= TIME_LIMIT) s.done = true;
  },
  remove(s, player) {
    const p = s.players.find(x => x.id === player);
    if (p) { dropBall(s, p); s.players = s.players.filter(x => x.id !== player); }
    for (const b of s.balls) if (b.holder === player) b.holder = null;
    if (teamAlive(s, 0) === 0 || teamAlive(s, 1) === 0) s.done = true;
  },
  result(s): GameResult {
    const scores = Object.fromEntries(s.players.map(p => [p.id, p.hits * 10 + (p.out ? 0 : 5)]));
    if (!s.done) return { finished: false, winners: [], scores };
    const a = teamAlive(s, 0), b = teamAlive(s, 1);
    const win = a > b ? 0 : b > a ? 1 : null;
    return { finished: true, winners: win === null ? [] : s.players.filter(p => p.team === win).map(p => p.id), scores, reason: win === null ? 'draw' : 'last_team' };
  },
  view(s, viewer) {
    const view: DodgeView = { viewer, time: round4(s.time), limit: TIME_LIMIT, event: s.event, alive: [teamAlive(s, 0), teamAlive(s, 1)],
      players: s.players.map(p => ({ id: p.id, team: p.team, out: p.out, x: round4(p.pos.x), z: round4(p.pos.z), f: round4(p.facing), holding: p.holding !== null })),
      balls: s.balls.map(b => ({ x: round4(b.pos.x), z: round4(b.pos.z), live: b.live > 0, held: b.holder !== null })) };
    if (s.courtName !== null && s.measures !== null) view.court = { name: s.courtName, court: [...s.measures] };
    return view;
  },
};

export interface DodgeView { viewer: string; time: number; limit: number; event: string; alive: number[]; players: { id: string; team: number; out: boolean; x: number; z: number; f: number; holding: boolean }[]; balls: { x: number; z: number; live: boolean; held: boolean }[]; court?: { name: string; court: number[] } }

export function dodgeScene(v: DodgeView): Scene {
  const built = v.court ? parseDodgeCourt(v.court) : null;
  const COURT = built ? { hw: built.court[0] / 2, hd: built.court[1] / 2 } : COURT_USUAL;
  const prims: Prim[] = [box(-COURT.hw / 2, -0.1, 0, COURT.hw, 0.2, COURT.hd * 2, [0.35, 0.45, 0.75]), box(COURT.hw / 2, -0.1, 0, COURT.hw, 0.2, COURT.hd * 2, [0.75, 0.45, 0.35]),
    box(0, 0.02, 0, 0.2, 0.04, COURT.hd * 2, [0.95, 0.95, 0.95])];
  for (const z of [-COURT.hd - 0.25, COURT.hd + 0.25]) prims.push(box(0, 0.5, z, COURT.hw * 2 + 1, 1, 0.5, [0.3, 0.3, 0.35]));
  for (const x of [-COURT.hw - 0.25, COURT.hw + 0.25]) prims.push(box(x, 0.5, 0, 0.5, 1, COURT.hd * 2 + 1, [0.3, 0.3, 0.35]));
  let focus = { x: 0, y: 0, z: 0 };
  for (const p of v.players) {
    if (p.out) prims.push(...avatar(p.team === 0 ? -COURT.hw - 1.5 : COURT.hw + 1.5, 0, p.z, p.f, [0.4, 0.4, 0.4], true));
    else prims.push(...avatar(p.x, 0, p.z, p.f, p.team === 0 ? [0.25, 0.45, 0.95] : [0.95, 0.45, 0.25]));
    if (p.id === v.viewer) focus = { x: p.out ? 0 : p.x * 0.6, y: 0, z: p.out ? 0 : p.z * 0.6 };
  }
  for (const b of v.balls) prims.push(ball(b.x, b.held ? 1.1 : b.live ? 0.9 : BALL_R, b.z, BALL_R * 2, b.live ? [0.98, 0.9, 0.2] : [0.85, 0.2, 0.25]));
  const me = v.players.find(p => p.id === v.viewer);
  return { prims, focus, zoom: 17,
    hud: [`Blue ${at(v.alive, 0)} vs Orange ${at(v.alive, 1)} · ${Math.max(0, v.limit - v.time).toFixed(0)} s`, me ? (me.out ? 'You are out — cheer your team' : me.holding ? 'Holding a ball: action throws' : 'Action: pick up / catch') : 'Spectating', v.event] };
}
