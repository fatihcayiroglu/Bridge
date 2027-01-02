// ADR-0019: the ten games of the Rust core (rust/bridge-game-rules as WebAssembly) decide as the TypeScript rules do.
// Random matches, the same seed for both, inputs good and bad from every player, ticks and players leaving: after
// every step both engines must agree on the reading of the input, the refusal, every player's view, the onlooker's
// view and the result. Then the engine choice of the server: the default, the fallback and the shadow report.
//
// The module is built by `cargo build -p bridge-game-rules --release --target wasm32-unknown-unknown` in rust/;
// CI builds it before this file runs. It is not skipped when missing: that fails, with the command to run.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GAME_MODULES } from '../lib/social-world/games/index';
import { Rng } from '../lib/social-world/games/kit';
import type { AnyGameModule } from '../lib/social-world/games/match';
import {
  DIFFERENT_ON_PURPOSE, RustRules, chooseEngine, firstDifference, rustModule, shadowDivergences, shadowModule,
} from '../lib/social-world/game-engine';

const WASM = process.env.SOCIAL_GAMES_WASM
  ?? join(__dirname, '../../rust/target/wasm32-unknown-unknown/release/bridge_game_rules.wasm');

function load(): RustRules {
  if (!existsSync(WASM)) {
    throw new Error(`${WASM} is missing: cd rust && cargo build -p bridge-game-rules --release --target wasm32-unknown-unknown`);
  }
  return new RustRules(readFileSync(WASM));
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** Something a client might send: mostly valid for the game, sometimes not. */
function randomInput(game: AnyGameModule, r: Rng): unknown {
  const pick = r.next();
  const n = (lo: number, hi: number): number => Math.round(r.range(lo, hi) * 1e4) / 1e4;
  if (pick < 0.08) {
    const odd: unknown[] = [null, 3, 'stick', [], { kind: 'stick' }, { kind: 'stick', x: 2, z: 0, jump: false, action: false },
      { kind: 'shot', angle: 1, power: 0 }, { kind: 'drop', more: 1 }, { kind: 'interact', target: 'keypad' },
      { kind: 'place', x: -1, z: 1 }, { kind: 'stick', x: 0, z: 0, jump: 'no', action: false }];
    return odd[r.int(odd.length)];
  }
  switch (game.id) {
    case 'mini-golf':
      return { kind: 'shot', angle: n(-Math.PI, Math.PI), power: n(0.02, 1) };
    case 'eight-ball-pool':
      return pick < 0.2 ? { kind: 'place', x: n(0, 20), z: n(0, 10) } : { kind: 'shot', angle: n(-Math.PI, Math.PI), power: n(0.02, 1) };
    case 'tower-chaos':
      return { kind: 'drop' };
    case 'escape-room':
      if (pick < 0.3) {
        const targets = ['note-1', 'note-2', 'note-3', 'painting', 'keypad', 'lever-1', 'lever-2', 'lever-3', 'lever-4'];
        const code = r.next() < 0.5 ? null : String(r.int(1000)).padStart(3, '0');
        return { kind: 'interact', target: targets[r.int(targets.length)], code };
      }
      return { kind: 'stick', x: n(-1, 1), z: n(-1, 1), jump: r.next() < 0.2, action: r.next() < 0.3 };
    default:
      return { kind: 'stick', x: n(-1, 1), z: n(-1, 1), jump: r.next() < 0.2, action: r.next() < 0.3 };
  }
}

const refusal = (step: () => void): string | null => {
  try { step(); return null; } catch (e) { return (e as Error).message; }
};

describe('the Rust rules decide as the TypeScript rules (ADR-0019)', () => {
  const rules = load();

  const SAME = GAME_MODULES.filter(m => !DIFFERENT_ON_PURPOSE.has(m.id));
  it('only Tower Chaos differs on purpose', () => expect([...DIFFERENT_ON_PURPOSE]).toEqual(['tower-chaos']));

  it.each(SAME.map(m => [m.id, m] as const))('%s: random matches step by step', (_id, ts) => {
    const rust = rustModule(rules, ts);
    const MATCHES = 12;
    const STEPS = 600;
    for (let m = 0; m < MATCHES; m++) {
      const r = new Rng(1000 + m * 7919);
      const count = ts.minPlayers + r.int(Math.min(ts.maxPlayers, ts.minPlayers + 3) - ts.minPlayers + 1);
      const players = Array.from({ length: count }, (_, i) => `p${m}x${i}`);
      const seed = 1 + r.int(2 ** 31);
      const a = ts.create(players, new Rng(seed));
      const b = rust.create(players, new Rng(seed));
      const present = [...players];
      const where = (step: number, what: string): string => `${ts.id} match ${m} (seed ${seed}) step ${step}: ${what}`;
      for (let step = 0; step < STEPS; step++) {
        const roll = r.next();
        if (roll < 0.45 && present.length) {
          const who = present[r.int(present.length)]!;
          const raw = randomInput(ts, r);
          const pa = ts.parseInput(raw);
          const pb = rust.parseInput(raw);
          expect([where(step, `read ${JSON.stringify(raw)}`), pa !== null]).toEqual([where(step, `read ${JSON.stringify(raw)}`), pb !== null]);
          if (pa !== null && pb !== null) {
            const ra = refusal(() => ts.apply(a, who, pa));
            const rb = refusal(() => rust.apply(b, who, pb));
            expect([where(step, `apply ${JSON.stringify(raw)} by ${who}`), ra]).toEqual([where(step, `apply ${JSON.stringify(raw)} by ${who}`), rb]);
          }
        } else if (roll < 0.452 && present.length > 1) {
          const who = present.splice(r.int(present.length), 1)[0]!;
          ts.remove(a, who);
          rust.remove(b, who);
        } else {
          ts.tick(a, 0.05);
          rust.tick(b, 0.05);
        }
        if (step % 5 === 0 || step === STEPS - 1) {
          for (const viewer of [...players, '']) {
            const d = firstDifference(plain(ts.view(a, viewer)), rust.view(b, viewer));
            expect(where(step, `view of '${viewer}' ${d ?? ''}`)).toBe(where(step, `view of '${viewer}' `));
          }
          const d = firstDifference(plain(ts.result(a)), rust.result(b));
          expect(where(step, `result ${d ?? ''}`)).toBe(where(step, 'result '));
        }
        if ((ts.result(a) as { finished: boolean }).finished) break;
      }
    }
  });

  it('mini-golf on a community course: the Rust rules read the same courses and play them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/golf-courses.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'mini-golf')!;
    const rust = rustModule(rules, ts);
    // A course the TypeScript rules refuse never reaches the Rust ones; one they read, the Rust ones read alike.
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('mini-golf', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    expect(() => rules.create('mini-football', ['a', 'b'], 1, {}, { course: (cases[0] as Case).raw })).toThrow('invalid_setup');
    const setup = ts.parseSetup!({ course: (cases[0] as Case).raw });
    for (let m = 0; m < 6; m++) {
      const r = new Rng(77 + m * 31);
      const players = Array.from({ length: 2 + r.int(3) }, (_, i) => `c${m}x${i}`);
      const seed = 1 + r.int(2 ** 31);
      const a = ts.create(players, new Rng(seed), setup);
      const b = rust.create(players, new Rng(seed), setup);
      for (let step = 0; step < 1500 && !(ts.result(a) as { finished: boolean }).finished; step++) {
        const raw = randomInput(ts, r);
        const pa = ts.parseInput(raw);
        if (pa !== null && step % 4 === 0) {
          const who = players[r.int(players.length)]!;
          expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
        }
        ts.tick(a, 0.05);
        rust.tick(b, 0.05);
        if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
      }
      expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
    }
  });

  it('Parkour Party on a community course: the Rust rules read the same courses and run them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/parkour-courses.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'parkour-party')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('parkour-party', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    const setup = ts.parseSetup!({ course: (cases[0] as Case).raw });
    for (let m = 0; m < 4; m++) {
      const r = new Rng(91 + m * 17);
      const players = Array.from({ length: 2 + r.int(4) }, (_, i) => `k${m}x${i}`);
      const seed = 1 + r.int(2 ** 31);
      const a = ts.create(players, new Rng(seed), setup);
      const b = rust.create(players, new Rng(seed), setup);
      for (let step = 0; step < 1200 && !(ts.result(a) as { finished: boolean }).finished; step++) {
        const raw = randomInput(ts, r);
        const pa = ts.parseInput(raw);
        if (pa !== null && step % 3 === 0) {
          const who = players[r.int(players.length)]!;
          expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
        }
        ts.tick(a, 0.05);
        rust.tick(b, 0.05);
        if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
      }
      expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
    }
  });

  it('Mini Kart Racing on a community track: the Rust rules read the same tracks and race them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/kart-tracks.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'mini-kart-racing')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('mini-kart-racing', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    const setup = ts.parseSetup!({ course: (cases[0] as Case).raw });
    for (let m = 0; m < 4; m++) {
      const r = new Rng(73 + m * 19);
      const players = Array.from({ length: 2 + r.int(6) }, (_, i) => `k${m}x${i}`);
      const seed = 1 + r.int(2 ** 31);
      const a = ts.create(players, new Rng(seed), setup);
      const b = rust.create(players, new Rng(seed), setup);
      for (let step = 0; step < 1500 && !(ts.result(a) as { finished: boolean }).finished; step++) {
        const raw = randomInput(ts, r);
        const pa = ts.parseInput(raw);
        if (pa !== null && step % 3 === 0) {
          const who = players[r.int(players.length)]!;
          expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
        }
        ts.tick(a, 0.05);
        rust.tick(b, 0.05);
        if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
      }
      expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
    }
  });

  it('Last One Standing on a community floor: the Rust rules read the same floors and play them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/lastone-floors.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'last-one-standing')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('last-one-standing', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    for (const which of [0, 1]) {
      const setup = ts.parseSetup!({ course: (cases[which] as Case).raw });
      for (let m = 0; m < 3; m++) {
        const r = new Rng(41 + m * 23 + which * 7);
        const players = Array.from({ length: 2 + r.int(15) }, (_, i) => `f${m}x${i}`);
        const seed = 1 + r.int(2 ** 31);
        const a = ts.create(players, new Rng(seed), setup);
        const b = rust.create(players, new Rng(seed), setup);
        expect(firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))).toBeNull();
        for (let step = 0; step < 1500 && !(ts.result(a) as { finished: boolean }).finished; step++) {
          const raw = randomInput(ts, r);
          const pa = ts.parseInput(raw);
          if (pa !== null && step % 3 === 0) {
            const who = players[r.int(players.length)]!;
            expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
          }
          ts.tick(a, 0.05);
          rust.tick(b, 0.05);
          if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
        }
        expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
      }
    }
  });

  it('Hide & Seek in a community maze: the Rust rules read the same mazes and play them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/hideseek-mazes.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'hide-and-seek')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('hide-and-seek', ['a', 'b', 'c'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    for (const which of [0, 1]) {
      const setup = ts.parseSetup!({ course: (cases[which] as Case).raw });
      for (let m = 0; m < 3; m++) {
        const r = new Rng(53 + m * 29 + which * 11);
        const players = Array.from({ length: 3 + r.int(10) }, (_, i) => `h${m}x${i}`);
        const seed = 1 + r.int(2 ** 31);
        const a = ts.create(players, new Rng(seed), setup);
        const b = rust.create(players, new Rng(seed), setup);
        for (let step = 0; step < 3000 && !(ts.result(a) as { finished: boolean }).finished; step++) {
          const raw = randomInput(ts, r);
          const pa = ts.parseInput(raw);
          if (pa !== null && step % 3 === 0) {
            const who = players[r.int(players.length)]!;
            expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
          }
          ts.tick(a, 0.05);
          rust.tick(b, 0.05);
          if (step % 50 === 0) for (const who of players) expect([step, who, firstDifference(plain(ts.view(a, who)), rust.view(b, who))]).toEqual([step, who, null]);
        }
        expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
      }
    }
  });

  it('Mini Football on a community pitch: the Rust rules read the same pitches and play them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/football-pitches.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'mini-football')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('mini-football', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    for (const which of [0, 1]) {
      const setup = ts.parseSetup!({ course: (cases[which] as Case).raw });
      for (let m = 0; m < 3; m++) {
        const r = new Rng(61 + m * 31 + which * 13);
        const players = Array.from({ length: 2 + r.int(9) }, (_, i) => `b${m}x${i}`);
        const seed = 1 + r.int(2 ** 31);
        const a = ts.create(players, new Rng(seed), setup);
        const b = rust.create(players, new Rng(seed), setup);
        for (let step = 0; step < 2000 && !(ts.result(a) as { finished: boolean }).finished; step++) {
          const raw = randomInput(ts, r);
          const pa = ts.parseInput(raw);
          if (pa !== null && step % 3 === 0) {
            const who = players[r.int(players.length)]!;
            expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
          }
          ts.tick(a, 0.05);
          rust.tick(b, 0.05);
          if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
        }
        expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
      }
    }
  });

  it('Dodgeball Arena on a community court: the Rust rules read the same courts and play them alike (D10-20-02)', () => {
    type Case = { raw: unknown; course: unknown };
    const cases = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/dodgeball-courts.json'), 'utf8')) as Case[];
    const ts = GAME_MODULES.find(m => m.id === 'dodgeball-arena')!;
    const rust = rustModule(rules, ts);
    for (const { raw, course } of cases) {
      const setup = ts.parseSetup!({ course: raw });
      expect(setup === null ? null : plain((setup as { course: unknown }).course)).toEqual(course);
      if (setup === null) expect(() => rules.create('dodgeball-arena', ['a', 'b'], 1, {}, { course: raw })).toThrow('invalid_setup');
    }
    for (const which of [0, 1]) {
      const setup = ts.parseSetup!({ course: (cases[which] as Case).raw });
      for (let m = 0; m < 3; m++) {
        const r = new Rng(67 + m * 29 + which * 11);
        const players = Array.from({ length: 2 + r.int(9) }, (_, i) => `b${m}x${i}`);
        const seed = 1 + r.int(2 ** 31);
        const a = ts.create(players, new Rng(seed), setup);
        const b = rust.create(players, new Rng(seed), setup);
        for (let step = 0; step < 2000 && !(ts.result(a) as { finished: boolean }).finished; step++) {
          const raw = randomInput(ts, r);
          const pa = ts.parseInput(raw);
          if (pa !== null && step % 3 === 0) {
            const who = players[r.int(players.length)]!;
            expect([step, refusal(() => rust.apply(b, who, rust.parseInput(raw)))]).toEqual([step, refusal(() => ts.apply(a, who, pa))]);
          }
          ts.tick(a, 0.05);
          rust.tick(b, 0.05);
          if (step % 25 === 0) expect([step, firstDifference(plain(ts.view(a, players[0]!)), rust.view(b, players[0]!))]).toEqual([step, null]);
        }
        expect(firstDifference(plain(ts.result(a)), rust.result(b))).toBeNull();
      }
    }
  });

  it('Tower Chaos with rigid bodies plays the recorded match to the bit (as natively on every processor)', () => {
    type Kept = { seed: number; players: string[]; waits: number[]; frames: unknown[] };
    const kept = JSON.parse(readFileSync(join(__dirname, '../../rust/bridge-game-core/vectors/tower-physics.json'), 'utf8')) as Kept;
    const tower = rustModule(rules, GAME_MODULES.find(m => m.id === 'tower-chaos')!);
    const s = tower.create(kept.players, new Rng(kept.seed));
    type V = { turn: string; event: string; lives: Record<string, number>; order: string[];
      stack: { x: number; y?: number; a?: number; w: number }[]; falling: { x: number; y: number; a?: number; w: number } | null };
    const view = (): V => tower.view(s, '') as V;
    const frames: unknown[] = [];
    const frame = (tick: number): unknown => {
      const v = view();
      return { tick, event: v.event, lives: v.order.map(p => v.lives[p]), stack: v.stack.map(b => [b.x, b.y, b.a, b.w]),
        falling: v.falling ? [v.falling.x, v.falling.y, v.falling.a, v.falling.w] : null };
    };
    let tick = 0;
    for (const wait of kept.waits) {
      if ((tower.result(s) as { finished: boolean }).finished) break;
      for (let i = 0; i < wait; i++) { tower.tick(s, 0.05); tick++; }
      refusal(() => tower.apply(s, view().turn, { kind: 'drop' }));
      let n = 0;
      while (view().falling !== null && n < 400) {
        tower.tick(s, 0.05); tick++; n++;
        if (n % 5 === 0) frames.push(frame(tick));
      }
      frames.push(frame(tick));
    }
    expect(frames.length).toBe(kept.frames.length);
    frames.forEach((f, i) => expect([i, f]).toEqual([i, kept.frames[i]]));
  });

  it('a tower of bodies is drawn leaning: the scene carries the tilt', () => {
    const tower = rustModule(rules, GAME_MODULES.find(m => m.id === 'tower-chaos')!);
    const s = tower.create(['aaaa', 'bbbb'], new Rng(3));
    const v = tower.view(s, 'aaaa') as { stack: { y?: number; a?: number }[] };
    expect(v.stack[0]).toEqual(expect.objectContaining({ y: 0.4, a: 0 }));
  });

  it('refuses what is not a game, and frees what nobody holds', () => {
    expect(() => rules.create('no-game', ['a', 'b'], 1, {})).toThrow('unknown_game');
    expect(() => rules.create('mini-golf', ['a'], 1, {})).toThrow('bad_player_count');
    expect(rules.check('mini-golf', { kind: 'shot', angle: 0, power: 0.5 })).toBe(true);
    expect(rules.check('mini-golf', { kind: 'shot', angle: 0, power: 0.5, more: true })).toBe(false);
    expect(rules.check('mini-golf', undefined)).toBe(false);
    expect(rules.check('mini-golf', { kind: 'x'.repeat(70_000) })).toBe(false);
    // Thousands of matches one after another: handles come back once their state is gone (or the module refuses).
    for (let i = 0; i < 200; i++) rustModule(rules, GAME_MODULES[0]!).create(['a', 'b'], new Rng(i + 1));
  });

  it('a difference in shadow mode is reported and the TypeScript result stands', () => {
    const golf = GAME_MODULES.find(m => m.id === 'mini-golf')!;
    // A TypeScript module that answers differently from the Rust one after the first tick.
    const altered: AnyGameModule = { ...golf, view: (s, v) => ({ ...(golf.view(s, v) as object), event: 'something else' }) };
    const shadow = shadowModule(rules, altered);
    const before = shadowDivergences();
    const state = shadow.create(['aaaa', 'bbbb'], new Rng(5));
    const view = shadow.view(state, 'aaaa') as { event: string };
    expect(view.event).toBe('something else');
    expect(shadowDivergences()).toBe(before + 1);
    shadow.view(state, 'aaaa');
    expect(shadowDivergences()).toBe(before + 1); // once per match
  });

  it('shadow mode with equal engines reports nothing', () => {
    const before = shadowDivergences();
    for (const ts of SAME) {
      const shadow = shadowModule(rules, ts);
      const players = Array.from({ length: ts.minPlayers }, (_, i) => `s${i}aaa`);
      const s = shadow.create(players, new Rng(99));
      for (let i = 0; i < 40; i++) {
        const raw = randomInput(ts, new Rng(i + 3));
        const parsed = shadow.parseInput(raw);
        if (parsed !== null) refusal(() => shadow.apply(s, players[i % players.length]!, parsed));
        shadow.tick(s, 0.05);
        shadow.view(s, players[0]!);
        shadow.result(s);
      }
    }
    expect(shadowDivergences()).toBe(before);
  });
});

describe('the engine of a server', () => {
  it('is TypeScript unless named, and falls back to it when the name or the module is wrong', () => {
    expect(chooseEngine(GAME_MODULES, undefined).engine).toBe('ts');
    expect(chooseEngine(GAME_MODULES, 'ts').modules.get('mini-golf')).toBe(GAME_MODULES[0]);
    expect(chooseEngine(GAME_MODULES, 'lua').engine).toBe('ts');
    const saved = process.env.SOCIAL_GAMES_WASM;
    process.env.SOCIAL_GAMES_WASM = join(__dirname, 'no-such.wasm');
    try {
      expect(chooseEngine(GAME_MODULES, 'wasm').engine).toBe('ts');
    } finally {
      if (saved === undefined) delete process.env.SOCIAL_GAMES_WASM; else process.env.SOCIAL_GAMES_WASM = saved;
    }
  });

  it('runs the Rust rules when asked, with the TypeScript names and limits', () => {
    const saved = process.env.SOCIAL_GAMES_WASM;
    process.env.SOCIAL_GAMES_WASM = WASM;
    try {
      const chosen = chooseEngine(GAME_MODULES, 'wasm');
      expect(chosen.engine).toBe('wasm');
      const pool = chosen.modules.get('eight-ball-pool')!;
      const ts = GAME_MODULES.find(m => m.id === 'eight-ball-pool')!;
      expect([pool.minPlayers, pool.maxPlayers, pool.realtime, pool.maxInputsPerSecond]).toEqual([ts.minPlayers, ts.maxPlayers, ts.realtime, ts.maxInputsPerSecond]);
      const shadow = chooseEngine(GAME_MODULES, 'shadow');
      expect(shadow.engine).toBe('shadow');
      // Different on purpose: the TypeScript tower alone under shadow.
      expect(shadow.modules.get('tower-chaos')).toBe(GAME_MODULES.find(m => m.id === 'tower-chaos'));
      expect(chosen.modules.get('hide-and-seek')!.secret).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.SOCIAL_GAMES_WASM; else process.env.SOCIAL_GAMES_WASM = saved;
    }
  });
});
