// Measures what one match costs under each rules engine (ADR-0019, directive 47 D47-01-08): time per tick and per input,
// and the memory of the WebAssembly module, for all ten games with the most players each allows (up to 8).
//
//   cd server && npx ts-node --transpile-only scripts/bench-game-engines.ts [rounds]
//
// Needs rust/target/wasm32-unknown-unknown/release/bridge_game_rules.wasm (or SOCIAL_GAMES_WASM). Prints a table in
// Markdown; the numbers depend on the computer, so a report names it.
import { readFileSync } from 'node:fs';
import { cpus, platform, arch } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { GAME_MODULES } from '../lib/social-world/games/index';
import { Rng } from '../lib/social-world/games/kit';
import type { AnyGameModule } from '../lib/social-world/games/match';
import { RustRules, rustModule } from '../lib/social-world/game-engine';

const WASM = process.env.SOCIAL_GAMES_WASM ?? join(__dirname, '../../rust/target/wasm32-unknown-unknown/release/bridge_game_rules.wasm');
const ROUNDS = Number(process.argv[2] ?? 5);
const TICKS = 1200; // one minute of play at 20 ticks a second

function input(game: string, r: Rng): unknown {
  switch (game) {
    case 'mini-golf': return { kind: 'shot', angle: r.range(-3, 3), power: r.range(0.1, 1) };
    case 'eight-ball-pool': return { kind: 'shot', angle: r.range(-3, 3), power: r.range(0.1, 1) };
    case 'tower-chaos': return { kind: 'drop' };
    default: return { kind: 'stick', x: r.range(-1, 1), z: r.range(-1, 1), jump: r.next() < 0.1, action: r.next() < 0.2 };
  }
}

function play(module: AnyGameModule, seed: number): { tickUs: number; inputUs: number; viewUs: number } {
  const players = Array.from({ length: Math.min(module.maxPlayers, 8) }, (_, i) => `bench${i}`);
  const state = module.create(players, new Rng(seed));
  const r = new Rng(seed + 1);
  let tick = 0, inp = 0, view = 0, inputs = 0, views = 0;
  for (let t = 0; t < TICKS; t++) {
    for (const p of players) {
      if (r.next() < 0.5) {
        const raw = input(module.id, r);
        const parsed = module.parseInput(raw);
        const a = performance.now();
        try { if (parsed !== null) module.apply(state, p, parsed); } catch { /* refusals count too */ }
        inp += performance.now() - a; inputs++;
      }
    }
    const a = performance.now();
    module.tick(state, 0.05);
    tick += performance.now() - a;
    if (t % 2 === 0) { // game-host.ts sends every second tick, a view per player
      const b = performance.now();
      for (const p of players) module.view(state, p);
      view += performance.now() - b; views += players.length;
    }
  }
  return { tickUs: (tick / TICKS) * 1000, inputUs: (inp / Math.max(1, inputs)) * 1000, viewUs: (view / Math.max(1, views)) * 1000 };
}

const rules = new RustRules(readFileSync(WASM));
const rows: string[] = [];
for (const ts of GAME_MODULES) {
  const rust = rustModule(rules, ts);
  const sum = { ts: { tickUs: 0, inputUs: 0, viewUs: 0 }, rust: { tickUs: 0, inputUs: 0, viewUs: 0 } };
  play(ts, 1); play(rust, 1); // warm up the JIT and the module
  for (let i = 0; i < ROUNDS; i++) {
    for (const [k, m] of [['ts', ts], ['rust', rust]] as const) {
      const one = play(m, 100 + i);
      sum[k].tickUs += one.tickUs / ROUNDS; sum[k].inputUs += one.inputUs / ROUNDS; sum[k].viewUs += one.viewUs / ROUNDS;
    }
  }
  const f = (n: number): string => n.toFixed(1);
  rows.push(`| ${ts.id} | ${Math.min(ts.maxPlayers, 8)} | ${f(sum.ts.tickUs)} | ${f(sum.rust.tickUs)} | ${f(sum.ts.inputUs)} | ${f(sum.rust.inputUs)} | ${f(sum.ts.viewUs)} | ${f(sum.rust.viewUs)} |`);
}
const memory = (rules as unknown as { door: { memory: WebAssembly.Memory } }).door.memory.buffer.byteLength;
console.log(`Node ${process.version}, ${platform()} ${arch()}, ${cpus()[0]?.model ?? 'unknown CPU'}; ${ROUNDS} rounds of ${TICKS} ticks per game.`);
console.log('');
console.log('| Game | Players | Tick TS µs | Tick Rust µs | Input TS µs | Input Rust µs | View TS µs | View Rust µs |');
console.log('|---|---|---|---|---|---|---|---|');
for (const row of rows) console.log(row);
console.log('');
console.log(`WebAssembly memory after all games: ${(memory / 1024 / 1024).toFixed(1)} MiB; module ${(readFileSync(WASM).length / 1024).toFixed(0)} KiB.`);
console.log('Tower Chaos runs rigid bodies in Rust and the static check in TypeScript: its two columns are different games.');
