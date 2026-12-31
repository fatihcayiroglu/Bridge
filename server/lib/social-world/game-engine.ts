// server/lib/social-world/game-engine.ts
//
// Which rules decide a match (ADR-0019). The TypeScript modules in ./games decide today; rust/bridge-game-rules is the
// same ten games from the Rust core every native client draws with, compiled to WebAssembly. Until the Rust rules have
// shown that they decide as the TypeScript ones do, they only run beside them:
//
//   SOCIAL_GAMES_ENGINE=ts      the TypeScript rules alone (the default)
//   SOCIAL_GAMES_ENGINE=shadow  the TypeScript rules decide; the Rust rules get every input and tick too, and the
//                               first difference of a match (refusal, view or result) is logged and counted
//   SOCIAL_GAMES_ENGINE=wasm    the Rust rules decide
//
// The module (`SOCIAL_GAMES_WASM`, or game-rules.wasm next to the built server) imports nothing: no clock, network,
// randomness or storage. Its seed is the match's own, so both engines draw the same numbers. A module that cannot be
// loaded leaves the TypeScript rules in charge and says so in the log; it never stops the server.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import logger from '../logger';
import type { AnyGameModule, GameResult } from './games/match';
import type { Rng } from './games/kit';

export type Engine = 'ts' | 'shadow' | 'wasm';

interface Door {
  memory: WebAssembly.Memory;
  rules_input(len: number): number;
  rules_output(): number;
  rules_output_len(): number;
  rules_create(seed: number): number;
  rules_check(): number;
  rules_apply(handle: number): number;
  rules_tick(handle: number, dt: number): void;
  rules_remove(handle: number): void;
  rules_view(handle: number): number;
  rules_result(handle: number): number;
  rules_free(handle: number): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The Rust rules behind their C door. One instance serves every match of this process. */
export class RustRules {
  private readonly door: Door;
  private readonly freed = new FinalizationRegistry<number>(handle => this.door.rules_free(handle));

  constructor(bytes: Uint8Array) {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)), {});
    this.door = instance.exports as unknown as Door;
  }

  private put(text: string): void {
    const bytes = encoder.encode(text);
    const at = this.door.rules_input(bytes.length);
    if (at === 0) throw new Error('invalid_input');
    // Memory may have grown and detached older views: look at it afresh every time.
    new Uint8Array(this.door.memory.buffer, at, bytes.length).set(bytes);
  }

  private out(): string {
    return decoder.decode(new Uint8Array(this.door.memory.buffer, this.door.rules_output(), this.door.rules_output_len()));
  }

  /**
   * A game for `players`; `owner` is freed with its handle once nothing refers to it. `setup` is the host's choice as the
   * TypeScript `parseSetup` read it (a community's course); the Rust rules read it again as strictly.
   */
  create(game: string, players: readonly string[], seed: number, owner: object, setup?: unknown): number {
    this.put(JSON.stringify(setup === undefined ? { game, players } : { game, players, setup }));
    const handle = this.door.rules_create(seed >>> 0);
    if (handle === 0) throw new Error(this.out() || 'invalid');
    this.freed.register(owner, handle);
    return handle;
  }

  /** Whether `raw` is an input of `game` at all, read as strictly as the TypeScript `parseInput`. */
  check(game: string, raw: unknown): boolean {
    let text: string;
    try { text = JSON.stringify({ game, input: raw }); } catch { return false; }
    if (text === undefined || text.length > 60_000) return false;
    this.put(text);
    return this.door.rules_check() === 1;
  }

  /** Applies `raw` for `player`; throws the code of a refusal as the TypeScript rules do. */
  apply(handle: number, player: string, raw: unknown): void {
    this.put(JSON.stringify({ player, input: raw }));
    const answer = this.door.rules_apply(handle);
    if (answer === 1) throw new Error(this.out());
    if (answer === 2) throw new Error('invalid_input');
  }

  tick(handle: number, dt: number): void { this.door.rules_tick(handle, dt); }

  remove(handle: number, player: string): void {
    this.put(player);
    this.door.rules_remove(handle);
  }

  view(handle: number, viewer: string): unknown {
    this.put(viewer);
    if (this.door.rules_view(handle) !== 1) throw new Error('no_such_game');
    return JSON.parse(this.out());
  }

  result(handle: number): GameResult {
    if (this.door.rules_result(handle) !== 1) throw new Error('no_such_game');
    return JSON.parse(this.out()) as GameResult;
  }
}

interface RustState { readonly handle: number }

/** `module` with the Rust rules deciding; what a module only describes (names, limits) is the TypeScript one's. */
export function rustModule(rules: RustRules, module: AnyGameModule): AnyGameModule {
  return {
    id: module.id, title: module.title, minPlayers: module.minPlayers, maxPlayers: module.maxPlayers,
    realtime: module.realtime, maxInputsPerSecond: module.maxInputsPerSecond,
    ...(module.secret ? { secret: true as const } : {}),
    create(players, rng, setup) {
      const state = {} as { handle: number };
      state.handle = rules.create(module.id, players, (rng as Rng).state(), state, setup);
      return state;
    },
    // What the host may choose is read by the TypeScript rules first, and by the Rust ones again as the game starts.
    ...(module.parseSetup ? { parseSetup: module.parseSetup.bind(module) } : {}),
    parseInput: raw => (rules.check(module.id, raw) ? raw : null),
    apply: (state, player, input) => rules.apply((state as RustState).handle, player, input),
    tick: (state, dt) => rules.tick((state as RustState).handle, dt),
    remove: (state, player) => rules.remove((state as RustState).handle, player),
    result: state => rules.result((state as RustState).handle),
    view: (state, viewer) => rules.view((state as RustState).handle, viewer),
  };
}

/** JSON as both engines send it: -0 is 0, and nothing else is changed. */
function same(a: unknown, b: unknown): string | null {
  const walk = (x: unknown, y: unknown, path: string): string | null => {
    if (typeof x === 'number' && typeof y === 'number') return (x === y || (x === 0 && y === 0)) ? null : path;
    if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return x === y ? null : path;
    if (Array.isArray(x) !== Array.isArray(y)) return path;
    const kx = Object.keys(x as object).filter(k => (x as Record<string, unknown>)[k] !== undefined).sort();
    const ky = Object.keys(y as object).filter(k => (y as Record<string, unknown>)[k] !== undefined).sort();
    if (kx.join('\u0000') !== ky.join('\u0000')) return `${path}{${kx.join(',')}|${ky.join(',')}}`;
    for (const k of kx) {
      const d = walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  };
  return walk(a, b, '$');
}
export { same as firstDifference };

interface ShadowState { ts: unknown; rust: RustState; diverged: string | null }

let shadowDifferences = 0;
/** Matches whose engines disagreed since the start of this process. */
export const shadowDivergences = (): number => shadowDifferences;

/** The TypeScript rules decide; the Rust rules follow every step, and their first difference is reported. */
export function shadowModule(rules: RustRules, module: AnyGameModule): AnyGameModule {
  const rust = rustModule(rules, module);
  const differ = (s: ShadowState, what: string, path: string): void => {
    if (s.diverged) return;
    s.diverged = `${what} at ${path}`;
    shadowDifferences++;
    logger.warn({ event: 'socialworld.games_shadow_difference', game: module.id, what, path }, '[games] the Rust rules differ from the TypeScript ones');
  };
  // The Rust engine must never take a match down: whatever it throws only counts as a difference.
  const follow = (s: ShadowState, what: string, step: () => void): void => {
    if (s.diverged) return;
    try { step(); } catch (e) { differ(s, what, `threw ${(e as Error).message}`); }
  };
  return {
    ...module,
    create(players, rng, setup) {
      const seed = (rng as Rng).state();
      const ts = setup === undefined ? module.create(players, rng) : module.create(players, rng, setup);
      const s: ShadowState = { ts, rust: undefined as unknown as RustState, diverged: null };
      try {
        s.rust = { handle: rules.create(module.id, players, seed, s, setup) };
      } catch (e) {
        differ(s, 'create', (e as Error).message);
      }
      return s;
    },
    parseInput(raw) {
      const parsed = module.parseInput(raw);
      if ((parsed !== null) !== rules.check(module.id, raw)) {
        // No state here: counted, not tied to a match.
        shadowDifferences++;
        logger.warn({ event: 'socialworld.games_shadow_difference', game: module.id, what: 'input', accepted: parsed !== null }, '[games] the engines read an input differently');
      }
      return parsed === null ? null : { parsed, raw };
    },
    apply(state, player, input) {
      const s = state as ShadowState;
      const { parsed, raw } = input as { parsed: unknown; raw: unknown };
      let refusal: string | null = null;
      try { module.apply(s.ts, player, parsed); } catch (e) { refusal = (e as Error).message; }
      follow(s, 'apply', () => {
        let theirs: string | null = null;
        try { rust.apply(s.rust, player, raw); } catch (e) { theirs = (e as Error).message; }
        if (theirs !== refusal) differ(s, 'refusal', `${refusal ?? 'accepted'} | ${theirs ?? 'accepted'}`);
      });
      if (refusal !== null) throw new Error(refusal);
    },
    tick(state, dt) {
      const s = state as ShadowState;
      module.tick(s.ts, dt);
      follow(s, 'tick', () => rust.tick(s.rust, dt));
    },
    remove(state, player) {
      const s = state as ShadowState;
      module.remove(s.ts, player);
      follow(s, 'remove', () => rust.remove(s.rust, player));
    },
    result(state) {
      const s = state as ShadowState;
      const mine = module.result(s.ts);
      follow(s, 'result', () => {
        const d = same(mine, rust.result(s.rust));
        if (d) differ(s, 'result', d);
      });
      return mine;
    },
    view(state, viewer) {
      const s = state as ShadowState;
      const mine = module.view(s.ts, viewer);
      follow(s, 'view', () => {
        const d = same(JSON.parse(JSON.stringify(mine)), rust.view(s.rust, viewer));
        if (d) differ(s, 'view', d);
      });
      return mine;
    },
  };
}

function wasmPath(): string | null {
  const named = process.env.SOCIAL_GAMES_WASM;
  const candidates = named ? [named] : [
    join(__dirname, '..', '..', 'game-rules.wasm'),
    resolve(__dirname, '..', '..', '..', '..', 'rust', 'target', 'wasm32-unknown-unknown', 'release', 'bridge_game_rules.wasm'),
    resolve(__dirname, '..', '..', '..', 'rust', 'target', 'wasm32-unknown-unknown', 'release', 'bridge_game_rules.wasm'),
  ];
  return candidates.find(p => existsSync(p)) ?? null;
}

/**
 * Games whose Rust rules differ from the TypeScript ones on purpose (ADR-0019 point 7): Tower Chaos stacks rigid bodies
 * with Rapier. Under `shadow` they keep the TypeScript rules alone; under `wasm` the Rust ones decide.
 */
export const DIFFERENT_ON_PURPOSE: ReadonlySet<string> = new Set(['tower-chaos']);

let loaded: { engine: Engine; modules: Map<string, AnyGameModule> } | null = null;

/** The engine named in the environment, or the TypeScript one when it is not set, unknown or cannot be loaded. */
export function chooseEngine(typescript: readonly AnyGameModule[], env: string | undefined = process.env.SOCIAL_GAMES_ENGINE): { engine: Engine; modules: Map<string, AnyGameModule> } {
  const plain = { engine: 'ts' as Engine, modules: new Map(typescript.map(m => [m.id, m])) };
  const wanted = (env ?? 'ts').trim().toLowerCase();
  if (wanted === '' || wanted === 'ts') return plain;
  if (wanted !== 'shadow' && wanted !== 'wasm') {
    logger.error({ event: 'socialworld.games_engine', value: wanted }, '[games] unknown SOCIAL_GAMES_ENGINE; the TypeScript rules decide');
    return plain;
  }
  const path = wasmPath();
  if (!path) {
    logger.error({ event: 'socialworld.games_engine', engine: wanted }, '[games] game-rules.wasm not found; the TypeScript rules decide');
    return plain;
  }
  let rules: RustRules;
  try {
    rules = new RustRules(readFileSync(path));
  } catch (e) {
    logger.error({ event: 'socialworld.games_engine', error: (e as Error).message }, '[games] game-rules.wasm could not be loaded; the TypeScript rules decide');
    return plain;
  }
  const wrap = (m: AnyGameModule): AnyGameModule => {
    if (wanted === 'wasm') return rustModule(rules, m);
    return DIFFERENT_ON_PURPOSE.has(m.id) ? m : shadowModule(rules, m);
  };
  logger.info({ event: 'socialworld.games_engine', engine: wanted, path }, '[games] rules engine');
  return { engine: wanted, modules: new Map(typescript.map(m => [m.id, wrap(m)])) };
}

/** The module that decides `game` in this process. */
export function gameModule(typescript: readonly AnyGameModule[], game: string): AnyGameModule | undefined {
  loaded ??= chooseEngine(typescript);
  return loaded.modules.get(game);
}

export const activeEngine = (): Engine | null => loaded?.engine ?? null;
