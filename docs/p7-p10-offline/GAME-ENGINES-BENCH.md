# The cost of a match under each rules engine (ADR-0019)

Measured 2026-12-27 in the cloud with `server/scripts/bench-game-engines.ts` (directive 47, D47-01-08): one minute of play
(1200 ticks) per game, the most players each game allows up to 8, every player sending an input half of the ticks, a view
for every player every second tick as `game-host.ts` sends them. Three rounds after a warm-up; times are means.

Node v22.24.0, linux x64, Intel Xeon @ 2.30GHz.

| Game | Players | Tick TS µs | Tick Rust µs | Input TS µs | Input Rust µs | View TS µs | View Rust µs |
|---|---|---|---|---|---|---|---|
| mini-golf | 8 | 4.7 | 0.9 | 5.9 | 9.1 | 0.7 | 18.9 |
| eight-ball-pool | 2 | 90.2 | 8.4 | 7.3 | 9.1 | 0.8 | 17.2 |
| tower-chaos | 8 | 0.2 | 24.0 | 5.4 | 9.0 | 0.4 | 18.2 |
| mini-kart-racing | 8 | 13.4 | 2.8 | 0.1 | 4.0 | 2.6 | 28.7 |
| parkour-party | 8 | 14.1 | 2.0 | 0.1 | 3.1 | 0.4 | 21.6 |
| mini-football | 8 | 7.0 | 0.8 | 0.1 | 2.8 | 0.3 | 16.7 |
| hide-and-seek | 8 | 7.9 | 1.9 | 0.1 | 2.7 | 1.5 | 12.5 |
| dodgeball-arena | 8 | 5.8 | 0.8 | 0.1 | 3.1 | 0.8 | 24.4 |
| escape-room | 6 | 4.4 | 1.1 | 0.2 | 2.8 | 0.9 | 11.5 |
| last-one-standing | 8 | 0.5 | 0.1 | 0.1 | 2.8 | 0.9 | 27.5 |

WebAssembly memory after all games: 1.5 MiB; the module is 2.3 MiB (Rapier is most of it).

## What it says

- **Simulation** is 4 to 10 times faster in Rust; the slowest, pool, goes from 90 to 8 µs a tick.
- **Crossing the border costs**: an input is 3 to 9 µs and a view 12 to 29 µs in Rust, against a fraction of a microsecond for a
  TypeScript object, because Rust writes JSON that Node reads back. The TypeScript object is turned into JSON later anyway when it
  is sent, so the real difference is smaller; at 8 players, 10 views a second, it is under 3 ms of a second per match.
- **Tower Chaos** columns are two different games: the TypeScript one does a static check once a block lands; the Rust one steps
  rigid bodies (24 µs a tick while a block moves, nothing while it waits).
- A node with 64 tables (`MAX_TABLES`) of the most expensive game stays under 2 % of one core either way.

## Not measured

Synchronisation over real networks (latency, loss) and the web drawing either engine's views on slow phones: both need real devices
and networks.
