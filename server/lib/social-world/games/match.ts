// COPY of client/staging/bridge-core/activities/games/match.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities V2 — generic server-authoritative match host.
 *
 * One lifecycle (lobby → playing → finished → restart) shared by all ten
 * mini-games. A game module only supplies rules; this host owns identity,
 * seats, membership generations, replay protection, input rate limits, the
 * fixed-step clock, disconnect grace and reconnection.
 *
 * Actor IDs passed in MUST come from server-side authentication. Clients only
 * ever submit an intent payload that the game module parses strictly.
 */
import { ID_PATTERN, Rng } from './kit';

export interface GameResult {
  readonly finished: boolean;
  readonly winners: readonly string[];
  readonly scores: Readonly<Record<string, number>>;
  readonly reason?: string;
}

export interface GameModule<S, I> {
  readonly id: string;
  readonly title: string;
  readonly minPlayers: number;
  readonly maxPlayers: number;
  /** Real-time games are stepped by tick(); turn-based ones may ignore it. */
  readonly realtime: boolean;
  /** Upper bound on accepted intents per player per second. */
  readonly maxInputsPerSecond: number;
  /** `setup`, when given, is what `parseSetup` read: the choices of the match's host (a community's course). */
  create(players: readonly string[], rng: Rng, setup?: unknown): S;
  /** The host's choices for a round, read as strictly as an input; a game without any has none. */
  parseSetup?(raw: unknown): unknown;
  /** Strict parse of untrusted input; return null to reject. */
  parseInput(raw: unknown): I | null;
  /** Apply a validated intent from an authenticated player. Throw Error(code) to reject. */
  apply(state: S, player: string, input: I): void;
  /** Advance simulation by dt seconds. */
  tick(state: S, dt: number): void;
  /** Player removed permanently (left or disconnect grace expired). */
  remove(state: S, player: string): void;
  result(state: S): GameResult;
  /** What one player does not know of another decides this game: a view for somebody who only watches would give it away. */
  readonly secret?: true;
  /** Per-viewer view. Must omit anything the viewer is not entitled to see. */
  view(state: S, viewer: string): unknown;
}

/** A game whose state and intents only it understands: the host passes them back unread. */
export type AnyGameModule = GameModule<unknown, unknown>;

export type MatchPhase = 'lobby' | 'playing' | 'finished';

interface Seat {
  readonly id: string;
  generation: string;
  lastSeenMs: number;
  connected: boolean;
  lastSeq: number;
  tokens: number;
  tokenStampMs: number;
}

export interface MatchOptions {
  readonly tickMs?: number;
  readonly disconnectMs?: number;
  readonly graceMs?: number;
  readonly newGeneration?: () => string;
}

const MAX_CATCHUP_STEPS = 20;

export class GameMatch<S, I> {
  readonly id: string;
  readonly module: GameModule<S, I>;
  private readonly now: () => number;
  private readonly seedSource: () => number;
  private readonly tickMs: number;
  private readonly disconnectMs: number;
  private readonly graceMs: number;
  private readonly newGeneration: () => string;
  private seats: Seat[] = [];
  private state: S | null = null;
  private phaseValue: MatchPhase = 'lobby';
  private hostId: string | null = null;
  private roundNumber = 0;
  private versionNumber = 0;
  private clockMs = 0;
  private finalResult: GameResult | null = null;
  private roster: string[] = [];
  /** What the host chose for the rounds; kept for the next one. */
  private setup: unknown = undefined;

  constructor(module: GameModule<S, I>, id: string, now: () => number, seedSource: () => number, options: MatchOptions = {}) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new TypeError('invalid_match_id');
    if (typeof now !== 'function' || typeof seedSource !== 'function') throw new TypeError('invalid_clock');
    this.id = id;
    this.module = module;
    this.now = now;
    this.seedSource = seedSource;
    this.tickMs = options.tickMs ?? 50;
    this.disconnectMs = options.disconnectMs ?? 6_000;
    this.graceMs = options.graceMs ?? 30_000;
    let counter = 0;
    this.newGeneration = options.newGeneration ?? (() => `${id}-g${++counter}`);
    if (!Number.isSafeInteger(this.tickMs) || this.tickMs < 10 || this.tickMs > 200) throw new TypeError('invalid_tick');
  }

  get phase(): MatchPhase { return this.phaseValue; }
  get host(): string | null { return this.hostId; }
  get version(): number { return this.versionNumber; }
  get round(): number { return this.roundNumber; }
  get playerIds(): string[] { return this.seats.map(s => s.id); }
  get result(): GameResult | null { return this.finalResult; }
  isMember(actor: string): boolean { return this.seats.some(s => s.id === actor); }

  private seat(actor: string): Seat {
    const seat = this.seats.find(s => s.id === actor);
    if (!seat) throw new Error('not_a_member');
    return seat;
  }

  private checkGeneration(actor: string, generation: unknown): Seat {
    const seat = this.seat(actor);
    if (typeof generation !== 'string' || generation !== seat.generation) throw new Error('stale_membership');
    return seat;
  }

  /** Join the lobby, or reconnect to a running match as the same seat. Returns the new generation. */
  join(actor: string): string {
    if (typeof actor !== 'string' || !ID_PATTERN.test(actor)) throw new Error('invalid_identity');
    this.advance();
    const now = this.now();
    const existing = this.seats.find(s => s.id === actor);
    if (existing) {
      // Reconnect: a fresh generation invalidates commands from the old tab.
      existing.generation = this.newGeneration();
      existing.connected = true;
      existing.lastSeenMs = now;
      existing.lastSeq = 0;
      this.versionNumber++;
      return existing.generation;
    }
    if (this.phaseValue === 'playing') throw new Error('match_in_progress');
    if (this.seats.length >= this.module.maxPlayers) throw new Error('match_full');
    const seat: Seat = { id: actor, generation: this.newGeneration(), lastSeenMs: now, connected: true,
      lastSeq: 0, tokens: this.module.maxInputsPerSecond, tokenStampMs: now };
    this.seats.push(seat);
    if (!this.hostId) this.hostId = actor;
    this.versionNumber++;
    return seat.generation;
  }

  leave(actor: string, generation: unknown): void {
    this.checkGeneration(actor, generation);
    this.removeSeat(actor);
  }

  private removeSeat(actor: string): void {
    this.seats = this.seats.filter(s => s.id !== actor);
    if (this.state && this.phaseValue === 'playing' && this.roster.includes(actor)) {
      this.module.remove(this.state, actor);
    }
    if (this.hostId === actor) this.hostId = this.seats[0]?.id ?? null;
    this.versionNumber++;
    this.checkFinished();
  }

  heartbeat(actor: string, generation: unknown): void {
    const seat = this.checkGeneration(actor, generation);
    seat.lastSeenMs = this.now();
    seat.connected = true;
    this.advance();
  }

  /**
   * `setup`: what the host chooses for this round and the next ones, read by the game's `parseSetup`; left out, the last
   * choice stays; null, the game plays without one.
   */
  start(actor: string, generation: unknown, setup?: unknown): void {
    this.checkGeneration(actor, generation);
    this.advance();
    if (actor !== this.hostId) throw new Error('host_only');
    if (this.phaseValue === 'playing') throw new Error('match_in_progress');
    // Nothing keeps the last choice; null goes back to what the game plays with none.
    let chosen = setup === null ? undefined : this.setup;
    if (setup !== undefined && setup !== null) {
      chosen = this.module.parseSetup?.(setup) ?? null;
      if (chosen === null) throw new Error('invalid_setup');
    }
    const ready = this.seats.filter(s => s.connected);
    if (ready.length < this.module.minPlayers) throw new Error('not_enough_players');
    // Disconnected lobby seats are dropped rather than given a ghost avatar.
    for (const s of this.seats.filter(seat => !seat.connected)) this.removeSeat(s.id);
    this.roster = ready.slice(0, this.module.maxPlayers).map(s => s.id);
    const rng = new Rng(this.seedSource());
    this.state = chosen === undefined ? this.module.create(this.roster, rng) : this.module.create(this.roster, rng, chosen);
    this.setup = chosen;
    this.phaseValue = 'playing';
    this.finalResult = null;
    this.roundNumber++;
    this.clockMs = this.now();
    for (const s of this.seats) s.lastSeq = 0;
    this.versionNumber++;
  }

  /** Restart after a finished round with whoever is still connected. */
  restart(actor: string, generation: unknown, setup?: unknown): void {
    this.checkGeneration(actor, generation);
    if (actor !== this.hostId) throw new Error('host_only');
    if (this.phaseValue !== 'finished') throw new Error('round_not_finished');
    // A choice that cannot be played leaves the finished round as it was.
    if (setup !== undefined && setup !== null && (this.module.parseSetup?.(setup) ?? null) === null) throw new Error('invalid_setup');
    this.phaseValue = 'lobby';
    this.state = null;
    this.start(actor, generation, setup);
  }

  input(actor: string, generation: unknown, sequence: unknown, raw: unknown): void {
    const seat = this.checkGeneration(actor, generation);
    this.advance();
    if (this.phaseValue !== 'playing' || !this.state) throw new Error('match_not_running');
    if (!this.roster.includes(actor)) throw new Error('not_in_round');
    if (!Number.isSafeInteger(sequence) || (sequence as number) <= seat.lastSeq) throw new Error('replayed_input');
    const now = this.now();
    // Token bucket per seat: bounded input rate regardless of client behaviour.
    const rate = this.module.maxInputsPerSecond;
    seat.tokens = Math.min(rate, seat.tokens + ((now - seat.tokenStampMs) / 1000) * rate);
    seat.tokenStampMs = now;
    if (seat.tokens < 1) throw new Error('rate_limited');
    const parsed = this.module.parseInput(raw);
    if (parsed === null) throw new Error('invalid_input');
    seat.tokens -= 1;
    seat.lastSeq = sequence as number;
    seat.lastSeenMs = now;
    seat.connected = true;
    this.module.apply(this.state, actor, parsed);
    this.versionNumber++;
    this.checkFinished();
  }

  /** Run fixed simulation steps up to the current clock and apply presence rules. */
  advance(): void {
    const now = this.now();
    for (const seat of [...this.seats]) {
      const idle = now - seat.lastSeenMs;
      if (seat.connected && idle > this.disconnectMs) { seat.connected = false; this.versionNumber++; }
      if (!seat.connected && idle > this.disconnectMs + this.graceMs) this.removeSeat(seat.id);
    }
    if (this.phaseValue !== 'playing' || !this.state) return;
    if (!this.module.realtime) { this.clockMs = now; return; }
    let steps = 0;
    while (now - this.clockMs >= this.tickMs && steps < MAX_CATCHUP_STEPS) {
      this.module.tick(this.state, this.tickMs / 1000);
      this.clockMs += this.tickMs;
      steps++;
      if (this.checkFinished()) return;
    }
    // A stalled event loop must not cause an unbounded burst of catch-up steps.
    if (now - this.clockMs >= this.tickMs) this.clockMs = now;
    if (steps > 0) this.versionNumber++;
  }

  private checkFinished(): boolean {
    if (this.phaseValue !== 'playing' || !this.state) return false;
    const result = this.module.result(this.state);
    const activeInRoster = this.roster.filter(id => this.seats.some(s => s.id === id));
    if (result.finished) {
      this.finalResult = result;
    } else if (activeInRoster.length < Math.min(this.module.minPlayers, 2) && this.roster.length >= 2) {
      // Everyone else left: the remaining player wins by forfeit.
      this.finalResult = { finished: true, winners: activeInRoster, scores: result.scores, reason: 'forfeit' };
    } else {
      return false;
    }
    this.phaseValue = 'finished';
    this.versionNumber++;
    return true;
  }

  /** What changes during a match, for one viewer. */
  publicState(viewer: string): {
    players: { id: string; connected: boolean; inRound: boolean }[]; view: unknown; result: GameResult | null;
  } {
    return {
      players: this.seats.map(s => ({ id: s.id, connected: s.connected, inRound: this.roster.includes(s.id) })),
      // Only members can observe live game state; it is filtered per viewer.
      view: this.isMember(viewer) && this.state ? this.module.view(this.state, viewer) : null,
      result: this.finalResult,
    };
  }

  /** The same for somebody who only watches: what no player has to themselves. */
  watched(): ReturnType<GameMatch<S, I>['publicState']> {
    return { ...this.publicState(''), view: this.state && !this.module.secret ? this.module.view(this.state, '') : null };
  }

  snapshot(viewer: string): unknown {
    return {
      matchId: this.id,
      game: this.module.id,
      title: this.module.title,
      phase: this.phaseValue,
      round: this.roundNumber,
      version: this.versionNumber,
      host: this.hostId,
      you: viewer,
      member: this.isMember(viewer),
      minPlayers: this.module.minPlayers,
      maxPlayers: this.module.maxPlayers,
      ...this.publicState(viewer),
    };
  }

  get empty(): boolean { return this.seats.length === 0; }
}

/** Registry of lobbies for the arcade: bounded, garbage collected. */
export class Arcade {
  private readonly modules = new Map<string, GameModule<unknown, unknown>>();
  private readonly matches = new Map<string, GameMatch<unknown, unknown>>();
  private readonly now: () => number;
  private readonly seed: () => number;
  private readonly newId: () => string;
  private readonly options: MatchOptions;
  private readonly maxMatches: number;

  constructor(modules: readonly AnyGameModule[], now: () => number, seed: () => number, newId: () => string, options: MatchOptions = {}, maxMatches = 64) {
    for (const m of modules) {
      if (this.modules.has(m.id)) throw new TypeError('duplicate_game');
      if (m.minPlayers < 1 || m.maxPlayers < m.minPlayers || m.maxPlayers > 16) throw new TypeError('invalid_capacity');
      this.modules.set(m.id, m as GameModule<unknown, unknown>);
    }
    this.now = now; this.seed = seed; this.newId = newId; this.options = options; this.maxMatches = maxMatches;
  }

  games(): { id: string; title: string; minPlayers: number; maxPlayers: number }[] {
    return [...this.modules.values()].map(m => ({ id: m.id, title: m.title, minPlayers: m.minPlayers, maxPlayers: m.maxPlayers }));
  }

  /** Public lobby list: no live state, only counts. */
  lobbies(gameId: string): { matchId: string; phase: MatchPhase; players: number; maxPlayers: number }[] {
    this.collect();
    return [...this.matches.values()].filter(m => m.module.id === gameId)
      .map(m => ({ matchId: m.id, phase: m.phase, players: m.playerIds.length, maxPlayers: m.module.maxPlayers }));
  }

  create(gameId: string, actor: string): { match: GameMatch<unknown, unknown>; generation: string } {
    this.collect();
    const module = this.modules.get(gameId);
    if (!module) throw new Error('unknown_game');
    if (this.matches.size >= this.maxMatches) throw new Error('arcade_full');
    const match = new GameMatch(module, this.newId(), this.now, this.seed, this.options);
    this.matches.set(match.id, match);
    return { match, generation: match.join(actor) };
  }

  get(matchId: unknown): GameMatch<unknown, unknown> {
    const match = typeof matchId === 'string' ? this.matches.get(matchId) : undefined;
    if (!match) throw new Error('unknown_match');
    return match;
  }

  advanceAll(): void { for (const m of this.matches.values()) m.advance(); this.collect(); }

  private collect(): void {
    for (const [id, m] of this.matches) { m.advance(); if (m.empty) this.matches.delete(id); }
  }

  get size(): number { return this.matches.size; }
}
