// The server's own copy of the ten games plays the recorded matches of rust/bridge-game-core/vectors
// exactly: same results, messages, positions and pictures as the web client and the Rust core.
// The match host and the arcade registry around them follow.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MINI_GAMES } from '../lib/social-world/catalog';
import { type DodgeState } from '../lib/social-world/games/dodgeball';
import { escapeGame } from '../lib/social-world/games/escape';
import { type FootballState } from '../lib/social-world/games/football';
import { type HideSeekState } from '../lib/social-world/games/hideseek';
import { CONTROLS, GAME_MODULES, SCENES, nearestInteractable } from '../lib/social-world/games/index';
import { type KartState, trackDistance } from '../lib/social-world/games/kart';
import { Rng, type Vec2, collideCircles, resolveCircleBox, segmentHitsBox } from '../lib/social-world/games/kit';
import { type LastOneState, lastOneGame } from '../lib/social-world/games/lastone';
import { type AnyGameModule, Arcade, GameMatch, type GameResult } from '../lib/social-world/games/match';
import { COURSE, type ParkourState } from '../lib/social-world/games/parkour';
import { poolGame } from '../lib/social-world/games/pool';
import { type TowerState, landBlock } from '../lib/social-world/games/tower';
import { atan2, cos, sin } from '../lib/social-world/games/trig';
import {
  WORLD_PORTALS, isWalkableWorldSegment, nearbyWorldPortal, visibleWorldDistricts, worldDistrictAt,
} from '../lib/social-world/world-map';

const vectors = <T>(name: string): T =>
  JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors', name), 'utf8')) as T;
/** As JSON carries it: no -0 and no undefined. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

type Named = { id: string; x: number; z: number };
type Frame = { t: number; event?: string; hud?: string[]; players?: Named[]; karts?: [string, number, number][]; runners?: Named[] };
type Run = {
  seed: number; n?: number; ticks: number; frames: Frame[]; result: GameResult; log?: unknown[];
  scene?: { prims: number; focus: unknown; zoom: number; hud: string[] };
  course?: unknown;
};
type Input = (id: string, raw: unknown) => string | null;
/** Applies everything the players do in tick `t`; true ends the match before that tick runs. */
type Script = (state: unknown, t: number, input: Input, module: AnyGameModule) => boolean | void;

function moduleOf(id: string): AnyGameModule {
  const found = GAME_MODULES.find(m => m.id === id);
  if (!found) throw new Error(`no game ${id}`);
  return found;
}

function replay(game: string, run: Run, script: Script): void {
  const module = moduleOf(game);
  const players = Array.from({ length: run.n ?? 2 }, (_, i) => `p${i}`);
  const setup = run.course === undefined ? undefined : module.parseSetup?.({ course: run.course }) ?? undefined;
  if (run.course !== undefined) expect(setup).toBeDefined();
  const state = setup === undefined
    ? module.create(players, new Rng(run.seed))
    : module.create(players, new Rng(run.seed), setup);
  const draw = () => {
    const scene = SCENES[game]?.(module.view(state, 'p0'));
    if (!scene) throw new Error(`no scene for ${game}`);
    return scene;
  };
  const input: Input = (id, raw) => {
    const parsed = module.parseInput(raw);
    expect(parsed).not.toBeNull();
    try { module.apply(state, id, parsed); return null; } catch (error) { return (error as Error).message; }
  };
  const frames = new Map(run.frames.map(f => [f.t, f]));
  for (let t = 1; t <= run.ticks; t++) {
    const over = script(state, t, input, module) === true;
    if (!over) module.tick(state, 0.05);
    const frame = frames.get(t);
    if (frame) {
      const now = state as { event?: string; lastEvent?: string; players?: { id: string; pos: Vec2 }[]; karts?: { id: string; pos: Vec2 }[]; runners?: { id: string; pos: Vec2 }[] };
      if (frame.hud) expect(draw().hud).toEqual(frame.hud);
      if (frame.event !== undefined) expect(now.event ?? now.lastEvent).toBe(frame.event);
      const places = (list: { id: string; pos: Vec2 }[] | undefined) => plain(list?.map(p => [p.id, p.pos.x, p.pos.z]));
      if (frame.players) expect(places(now.players)).toEqual(frame.players.map(p => [p.id, p.x, p.z]));
      if (frame.runners) expect(places(now.runners)).toEqual(frame.runners.map(p => [p.id, p.x, p.z]));
      if (frame.karts) expect(places(now.karts)).toEqual(frame.karts.map(k => k.slice(0, 3)));
    }
    if (over || module.result(state).finished) break;
  }
  expect(plain(module.result(state))).toEqual(run.result);
  if (run.scene) {
    const { prims, focus, zoom, hud } = draw();
    expect(plain({ prims: prims.length, focus, zoom, hud })).toEqual({
      prims: run.scene.prims, focus: run.scene.focus, zoom: run.scene.zoom, hud: run.scene.hud,
    });
  }
}

/** The entries of a run's input log, by tick. */
function byTick<T>(log: unknown[] | undefined, tick: (entry: T) => number): (t: number) => T[] {
  const ticks = new Map<number, T[]>();
  for (const entry of (log ?? []) as T[]) ticks.set(tick(entry), [...(ticks.get(tick(entry)) ?? []), entry]);
  return t => ticks.get(t) ?? [];
}

/** Players in the order they joined (p0, p1, …): a game may shuffle its own list. */
const seated = <P extends { id: string }>(players: P[]): P[] => [...players].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
const q = (v: number) => Math.round(v * 1000) / 1000;
const stick = (x: number, z: number, action = false, jump = false) => ({ kind: 'stick', x, z, jump, action });
const toward = (dx: number, dz: number): [number, number] => {
  const m = Math.max(Math.abs(dx), Math.abs(dz), 1e-9);
  return [q(dx / m), q(dz / m)];
};
function nearest(from: Vec2, targets: Vec2[]): [number, number] | null {
  let best: [number, number] | null = null;
  let distance = Infinity;
  for (const to of targets) {
    const dx = to.x - from.x, dz = to.z - from.z;
    if (dx * dx + dz * dz < distance) { distance = dx * dx + dz * dz; best = [dx, dz]; }
  }
  return best;
}

describe('recorded matches, replayed from their input logs', () => {
  test('Mini Golf 3D', () => {
    type Entry = { t: number; id: string; angle: number; power: number; error: string | null; remove?: string };
    for (const run of vectors<Run[]>('golf.json')) {
      const entries = byTick<Entry>(run.log, e => e.t);
      replay('mini-golf', run, (state, t, input, module) => {
        for (const e of entries(t)) {
          if (e.remove) module.remove(state, e.remove);
          else expect(input(e.id, { kind: 'shot', angle: e.angle, power: e.power })).toBe(e.error);
        }
      });
    }
  });

  // One test for each recording: together they are too long for the time limit of one.
  test.each(vectors<Run[]>('pool.json').map((run, i) => [i + 1, run] as const))('8-Ball Pool, recording %i', (_i, run) => {
    type Entry = [number, string, 'shot' | 'place' | 'leave', number, number, string | null];
    const entries = byTick<Entry>(run.log, e => e[0]);
    replay('eight-ball-pool', run, (state, t, input, module) => {
      for (const [, id, kind, a, b, error] of entries(t)) {
        if (kind === 'leave') { module.remove(state, id); return true; }
        expect(input(id, kind === 'shot' ? { kind, angle: a, power: b } : { kind, x: a, z: b })).toBe(error);
      }
      return false;
    });
  });

  test('Tower Chaos', () => {
    type Entry = [number, string, 'drop' | 'leave' | 'tall', string | null];
    for (const run of vectors<Run[]>('tower-game.json')) {
      const entries = byTick<Entry>(run.log, e => e[0]);
      replay('tower-chaos', run, (state, t, input, module) => {
        const tower = state as TowerState;
        for (const [, id, kind, error] of entries(t)) {
          if (kind === 'leave') module.remove(state, id);
          else if (kind === 'tall') tower.stack = [...tower.stack.slice(0, 1), ...Array.from({ length: 29 }, () => ({ x: 0, w: 2, owner: id }))];
          else expect(input(id, { kind: 'drop' })).toBe(error);
        }
      });
    }
  });

  test('Mini Kart Racing', () => {
    type Entry = [number, string, 'stick' | 'leave', number, number, number];
    for (const run of vectors<(Run & { grid: string[] })[]>('kart-race.json')) {
      const entries = byTick<Entry>(run.log, e => e[0]);
      replay('mini-kart-racing', run, (state, t, input, module) => {
        if (t === 1) expect((state as KartState).karts.map(k => k.id)).toEqual(run.grid);
        for (const [, id, kind, x, z, action] of entries(t)) {
          if (kind === 'leave') module.remove(state, id);
          else expect(input(id, stick(x, z, action === 1))).toBeNull();
        }
      });
    }
  });

  test('Parkour Party', () => {
    type Entry = [number, string, number | 'lift', number, number];
    for (const run of vectors<Run[]>('parkour.json')) {
      const entries = byTick<Entry>(run.log, e => e[0]);
      replay('parkour-party', run, (state, t, input) => {
        for (const [, id, x, z, jump] of entries(t)) {
          if (x !== 'lift') { expect(input(id, stick(x, z, false, jump === 1))).toBeNull(); continue; }
          // The recording puts one runner on the finish platform.
          const parkour = state as ParkourState;
          const runner = parkour.runners.find(r => r.id === id);
          const platforms = parkour.platforms ?? COURSE;
          const finish = platforms.at(-1);
          if (!runner || !finish) throw new Error('nobody to lift');
          Object.assign(runner, {
            pos: { x: finish.x + finish.w / 2, z: finish.z + finish.d / 2 }, y: finish.top, vy: 0, vel: { x: 0, z: 0 }, ground: platforms.length - 1,
          });
        }
      });
    }
  });

  test('Escape Room', () => {
    type Entry = { t: number; id: string; x: number; z: number; target?: string; code: string | null; error: string | null };
    const { runs, nearest: near } = vectors<{ runs: Run[]; nearest: { x: number; z: number; id: string | null }[] }>('escape.json');
    for (const run of runs) {
      const entries = byTick<Entry>(run.log, e => e.t);
      replay('escape-room', run, (_state, t, input) => {
        for (const e of entries(t)) {
          if (e.target === undefined) expect(input(e.id, stick(e.x, e.z))).toBeNull();
          else expect(input(e.id, { kind: 'interact', target: e.target, code: e.code })).toBe(e.error);
        }
      });
    }
    for (const { x, z, id } of near) expect(nearestInteractable(x, z)).toBe(id);
  });
});

describe('recorded matches of seeded players', () => {
  test('Last One Standing', () => {
    for (const run of vectors<Run[]>('lastone.json')) {
      const inputs = new Rng((run.seed ^ 0x5bd1e995) >>> 0);
      replay('last-one-standing', run, (state, _t, input) => {
        for (const { id } of seated((state as LastOneState).players)) {
          const x = q(inputs.range(-1, 1)), z = q(inputs.range(-1, 1));
          const jump = inputs.next() < 0.05, action = inputs.next() < 0.05;
          input(id, stick(x, z, action, jump));
        }
      });
    }
  });

  test('Hide & Seek 3D', () => {
    for (const run of vectors<(Run & { chase: boolean })[]>('hideseek.json')) {
      const inputs = new Rng((run.seed ^ 0x2545f491) >>> 0);
      replay('hide-and-seek', run, (state, _t, input) => {
        const { players } = state as HideSeekState;
        for (const me of seated(players)) {
          let x = q(inputs.range(-1, 1)), z = q(inputs.range(-1, 1));
          const action = inputs.next() < 0.5;
          const prey = me.seeker && run.chase ? nearest(me.pos, players.filter(p => !p.seeker).map(p => p.pos)) : null;
          if (prey) [x, z] = toward(...prey);
          input(me.id, stick(x, z, action));
        }
      });
    }
  });

  // One test for each recording: together they are too long for the time limit of one.
  test.each(vectors<Run[]>('football.json').map((run, i) => [i + 1, run] as const))('Mini Football, recording %i', (_i, run) => {
    const inputs = new Rng((run.seed ^ 0x68e31da4) >>> 0);
    replay('mini-football', run, (state, _t, input) => {
      const { players, ball } = state as FootballState;
      for (const me of seated(players)) {
        const attack = me.team === 0 ? 1 : -1;
        let x = q(inputs.range(-1, 1)), z = q(inputs.range(-1, 1)), action = false;
        const wander = inputs.next() < 0.2;
        const dx = ball.pos.x - me.pos.x, dz = ball.pos.z - me.pos.z;
        if (!wander && dx * dx + dz * dz <= (0.6 + 0.35 + 0.45) ** 2) {
          [x, z] = toward(attack * 16 - me.pos.x, -me.pos.z);
          action = true;
        } else if (!wander) [x, z] = toward(dx - attack * 0.8, dz);
        input(me.id, stick(x, z, action));
      }
    });
  });

  test('Dodgeball Arena', () => {
    for (const run of vectors<(Run & { passive: boolean })[]>('dodgeball.json')) {
      const inputs = new Rng((run.seed ^ 0x1b873593) >>> 0);
      replay('dodgeball-arena', run, (state, t, input) => {
        const { players, balls } = state as DodgeState;
        for (const me of seated(players)) {
          let x = q(inputs.range(-1, 1)), z = q(inputs.range(-1, 1)), action = false;
          if (inputs.next() >= 0.4) {
            const armed = me.holding !== null;
            const target = nearest(me.pos, armed
              ? players.filter(p => !p.out && p.team !== me.team).map(p => p.pos)
              : balls.filter(b => b.holder === null).map(b => b.pos));
            if (target) [x, z] = toward(...target);
            action = !run.passive && t % (armed ? 25 : 4) === 0;
          }
          input(me.id, stick(x, z, action));
        }
      });
    }
  });
});

describe('the parts the games share', () => {
  test('random numbers, collisions, tower stability and the kart track', () => {
    for (const { seed, values } of vectors<{ seed: number; values: number[] }[]>('rng.json')) {
      const rng = new Rng(seed);
      expect(values.map(() => rng.next())).toEqual(values);
    }
    type Box = { x: number; z: number; w: number; d: number };
    type Bodies = { pa: Vec2; va: Vec2; pb: Vec2; vb: Vec2 };
    const hits = vectors<{
      circleBox: { box: Box; pos: Vec2; r: number; out: Vec2; normal: Vec2 | null }[];
      circles: (Bodies & { ra: number; rb: number; e: number; ma: number; mb: number; hit: boolean; out: Bodies })[];
      segments: { a: Vec2; b: Vec2; box: Box; hit: boolean }[];
    }>('collision.json');
    for (const { box, pos, r, out, normal } of hits.circleBox) {
      const moved = { ...pos };
      expect(plain(resolveCircleBox(moved, r, box))).toEqual(normal);
      expect(plain(moved)).toEqual(out);
    }
    for (const c of hits.circles) {
      const io = { pa: { ...c.pa }, va: { ...c.va }, pb: { ...c.pb }, vb: { ...c.vb } };
      expect(collideCircles(io.pa, io.va, io.pb, io.vb, c.ra, c.rb, c.e, c.ma, c.mb)).toBe(c.hit);
      expect(plain(io)).toEqual(c.out);
    }
    for (const { a, b, box, hit } of hits.segments) expect(segmentHitsBox(a, b, box)).toBe(hit);
    type Block = { x: number; w: number; owner: string };
    for (const c of vectors<{ stack: Block[]; block: Block; outcome: string }[]>('tower.json')) {
      expect(landBlock(c.stack, c.block)).toBe(c.outcome);
    }
    for (const { p, d, seg } of vectors<{ p: Vec2; d: number; seg: number }[]>('kart-track.json')) {
      expect(trackDistance(p)).toEqual({ d, seg });
    }
  });

  test('the world: obstacles, districts and portals', () => {
    const world = vectors<{
      segments: [number, number, number, number, boolean][];
      places: { x: number; z: number; radius: number; district: string | null; visible: string[]; portal: string | null }[];
    }>('world.json');
    for (const [ax, az, bx, bz, walkable] of world.segments) {
      expect(isWalkableWorldSegment({ x: ax, z: az }, { x: bx, z: bz })).toBe(walkable);
    }
    for (const p of world.places) {
      expect(worldDistrictAt(p)?.id ?? null).toBe(p.district);
      expect(visibleWorldDistricts(p, p.radius).map(d => d.id)).toEqual(p.visible);
      expect(WORLD_PORTALS.find(portal => nearbyWorldPortal(p, portal.id))?.id ?? null).toBe(p.portal);
    }
  });

  test('ten games, the same ones in the catalogue, behind the portals and with controls', () => {
    const recorded = vectors<{ id: string; control: string }[]>('catalog.json');
    expect(plain(GAME_MODULES.map(m => ({
      id: m.id, title: m.title, minPlayers: m.minPlayers, maxPlayers: m.maxPlayers,
      maxInputsPerSecond: m.maxInputsPerSecond, realtime: m.realtime, control: CONTROLS[m.id],
    })))).toEqual(recorded);
    const ids = GAME_MODULES.map(m => m.id).sort();
    expect(MINI_GAMES.map(g => g.id).sort()).toEqual(ids);
    expect(WORLD_PORTALS.map(p => p.gameId).sort()).toEqual(ids);
  });

  test('every game refuses malformed input', () => {
    const bad: unknown[] = [
      null, 1, 'x', [], {}, stick(5, 0), stick(Number.NaN, 0), { ...stick(0, 0), jump: 'yes' }, { ...stick(0, 0), extra: 1 },
      { kind: 'shot', angle: 0, power: 3 }, { kind: 'shot', angle: '0', power: 0.5 }, { kind: 'place', x: -1, z: 0 },
      { kind: 'drop', extra: 1 }, { kind: 'interact', target: 'vault', code: null }, { kind: 'interact', target: 'keypad', code: '12' },
      { kind: 'teleport', x: 1, z: 1 },
    ];
    for (const m of GAME_MODULES) for (const raw of bad) expect([m.id, raw, m.parseInput(raw)]).toEqual([m.id, raw, null]);
  });
});

describe('the match host', () => {
  function clock() {
    let now = 1_000;
    return { now: () => now, add: (ms: number) => { now += ms; } };
  }

  test('refuses invalid identities, ids, clocks and ticks', () => {
    const { now } = clock();
    expect(() => new GameMatch(escapeGame, 'a b', now, () => 1)).toThrow('invalid_match_id');
    expect(() => new GameMatch(escapeGame, 'm', undefined as unknown as () => number, () => 1)).toThrow('invalid_clock');
    expect(() => new GameMatch(escapeGame, 'm', now, () => 1, { tickMs: 5 })).toThrow('invalid_tick');
    expect(() => new GameMatch(escapeGame, 'm', now, () => 1).join('no spaces')).toThrow('invalid_identity');
  });

  test('only the host starts, and only with enough connected players', () => {
    const c = clock();
    const m = new GameMatch(escapeGame, 'm1', c.now, () => 5, { disconnectMs: 2_000, graceMs: 3_000 });
    const alice = m.join('alice');
    expect(() => m.start('alice', alice)).toThrow('not_enough_players');
    expect(() => m.input('alice', alice, 1, stick(0, 0))).toThrow('match_not_running');
    const bob = m.join('bob');
    expect(() => m.start('bob', bob)).toThrow('host_only');
    expect(() => m.start('alice', 'forged')).toThrow('stale_membership');
    expect(() => m.start('mallory', alice)).toThrow('not_a_member');
    // Carol stopped answering in the lobby: she gets no seat in the round.
    m.join('carol');
    c.add(2_500);
    m.heartbeat('bob', bob);
    m.heartbeat('alice', alice);
    m.start('alice', alice);
    expect([m.phase, m.round, m.host, m.playerIds]).toEqual(['playing', 1, 'alice', ['alice', 'bob']]);
    expect(() => m.start('alice', alice)).toThrow('match_in_progress');
    expect(() => m.join('carol')).toThrow('match_in_progress');
    expect(() => m.restart('alice', alice)).toThrow('round_not_finished');
  });

  test('inputs are in sequence, valid and bounded in rate', () => {
    const c = clock();
    const m = new GameMatch(escapeGame, 'm2', c.now, () => 5);
    const alice = m.join('alice');
    m.join('bob');
    m.start('alice', alice);
    m.input('alice', alice, 1, stick(1, 0));
    expect(() => m.input('alice', alice, 1, stick(1, 0))).toThrow('replayed_input');
    expect(() => m.input('alice', alice, 1.5, stick(1, 0))).toThrow('replayed_input');
    expect(() => m.input('alice', alice, 2, stick(9, 0))).toThrow('invalid_input');
    const flood = () => { for (let i = 3; i < 200; i++) m.input('alice', alice, i, stick(0, 0)); };
    expect(flood).toThrow('rate_limited');
    c.add(1_000);
    m.input('alice', alice, 500, stick(0, 0));
  });

  test('a reconnect takes over the seat; silence past the grace period forfeits; then a new round', () => {
    const c = clock();
    const m = new GameMatch(escapeGame, 'm3', c.now, () => 5, { disconnectMs: 2_000, graceMs: 3_000 });
    const alice = m.join('alice');
    const old = m.join('bob');
    m.start('alice', alice);
    const bob = m.join('bob');
    expect(() => m.heartbeat('bob', old)).toThrow('stale_membership');
    m.heartbeat('bob', bob);
    expect(m.snapshot('mallory')).toMatchObject({ member: false, view: null });
    expect(m.snapshot('alice')).toMatchObject({ member: true, phase: 'playing', game: 'escape-room', view: { viewer: 'alice' } });
    for (let i = 0; i < 25; i++) { c.add(100); m.heartbeat('alice', alice); }
    expect(m.publicState('alice').players).toEqual([
      { id: 'alice', connected: true, inRound: true }, { id: 'bob', connected: false, inRound: true },
    ]);
    for (let i = 0; i < 30; i++) { c.add(100); m.heartbeat('alice', alice); }
    expect(m.phase).toBe('finished');
    expect(m.result).toMatchObject({ winners: ['alice'], reason: 'forfeit' });
    const again = m.join('bob');
    expect(() => m.restart('bob', again)).toThrow('host_only');
    m.restart('alice', alice);
    expect([m.phase, m.round, m.result]).toEqual(['playing', 2, null]);
    // The host leaves: the seat passes on and the other one wins.
    m.leave('alice', alice);
    expect([m.host, m.phase, m.result?.winners]).toEqual(['bob', 'finished', ['bob']]);
    m.leave('bob', again);
    expect([m.host, m.empty]).toEqual([null, true]);
  });

  test('a stalled clock runs a bounded number of steps, and a turn-based game runs none', () => {
    const c = clock();
    let ticks = 0;
    const counted = { ...lastOneGame, tick: (s: LastOneState, dt: number) => { ticks++; lastOneGame.tick(s, dt); } };
    const m = new GameMatch(counted, 'm4', c.now, () => 9, { disconnectMs: 120_000 });
    const alice = m.join('alice');
    m.join('bob');
    m.start('alice', alice);
    c.add(60_000);
    m.advance();
    expect(ticks).toBeGreaterThan(0);
    expect(ticks).toBeLessThanOrEqual(20);
    const still = { ...counted, realtime: false };
    ticks = 0;
    const turns = new GameMatch(still, 'm5', c.now, () => 9, { disconnectMs: 120_000 });
    const host = turns.join('alice');
    turns.join('bob');
    turns.start('alice', host);
    c.add(1_000);
    turns.advance();
    expect([ticks, turns.phase]).toEqual([0, 'playing']);
  });

  test('the arcade: known games, bounded lobbies, empty ones collected', () => {
    const c = clock();
    let next = 0;
    const arcade = new Arcade(GAME_MODULES, c.now, () => 3, () => `x${++next}`, {}, 2);
    expect(arcade.games().map(g => g.id)).toEqual(GAME_MODULES.map(m => m.id));
    const { match, generation } = arcade.create('eight-ball-pool', 'u1');
    match.join('u2');
    expect(() => match.join('u3')).toThrow('match_full');
    expect(arcade.lobbies('eight-ball-pool')).toEqual([{ matchId: 'x1', phase: 'lobby', players: 2, maxPlayers: 2 }]);
    expect(arcade.lobbies('tower-chaos')).toEqual([]);
    const other = arcade.create('tower-chaos', 'u3');
    expect(() => arcade.create('escape-room', 'u4')).toThrow('arcade_full');
    expect(() => arcade.create('no-such-game', 'u4')).toThrow('unknown_game');
    expect(arcade.get('x1')).toBe(match);
    expect(() => arcade.get('x9')).toThrow('unknown_match');
    expect(() => arcade.get(7)).toThrow('unknown_match');
    match.leave('u1', generation);
    other.match.leave('u3', other.generation);
    arcade.advanceAll();
    expect(arcade.size).toBe(1);
    const twice = [poolGame, poolGame] as unknown as AnyGameModule[];
    expect(() => new Arcade(twice, c.now, () => 3, () => 'x')).toThrow('duplicate_game');
    const crowded = [{ ...poolGame, maxPlayers: 17 }] as unknown as AnyGameModule[];
    expect(() => new Arcade(crowded, c.now, () => 3, () => 'x')).toThrow('invalid_capacity');
  });
});

describe('the trigonometry of the games', () => {
  // On 64-bit ARM Math.sin, Math.cos and Math.atan2 differ from these in the last bit now and then.
  const { sincos, atan2: pairs } = vectors<{ sincos: string[][]; atan2: string[][] }>('trig.json');
  const number = (bits: string): number => new Float64Array(new BigUint64Array([BigInt(bits)]).buffer)[0]!;

  it('has every bit of the recorded values, on every computer', () => {
    const wrong = [
      ...sincos.filter(([x, s, c]) => !Object.is(sin(number(x!)), number(s!)) || !Object.is(cos(number(x!)), number(c!))),
      ...pairs.filter(([y, x, a]) => !Object.is(atan2(number(y!), number(x!)), number(a!))),
    ];
    expect(wrong).toEqual([]);
    expect(sincos.length + pairs.length).toBeGreaterThan(3000);
  });

  it('is what every game uses', () => {
    const dir = join(__dirname, '../lib/social-world/games');
    for (const file of readdirSync(dir).filter(f => f !== 'trig.ts')) {
      expect({ file, uses: readFileSync(join(dir, file), 'utf8').match(/Math\.(sin|cos|tan|atan2?|asin|acos|exp|log\w*|pow|cbrt)\b/g) }).toEqual({ file, uses: null });
    }
  });

  it('goes on beyond the reach of the short reduction and keeps NaN', () => {
    expect(sin(1e9)).toBeCloseTo(Math.sin(1e9), 12);
    expect(cos(-1e9)).toBeCloseTo(Math.cos(1e9), 12);
    for (const bad of [NaN, Infinity, -Infinity]) expect([sin(bad), cos(bad)]).toEqual([NaN, NaN]);
    expect(atan2(NaN, 1)).toBeNaN();
  });
});
