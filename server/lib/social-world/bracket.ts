// server/lib/social-world/bracket.ts
//
// Who meets whom in a tournament with single elimination. Only rounds that were won are stored; everything else follows
// from them and from who is still in it: a free pass in the first round, and the next round for whoever's opponent left.

export interface Entrant { userId: string; seed: number; inIt: boolean }
export interface Decided { round: number; slot: number; winnerId: string }
/** `waiting`: for the rounds before it. `ready`: these two play. `empty`: nobody is left for it. */
export interface Pairing { round: number; slot: number; a: string | null; b: string | null; winner: string | null; state: 'waiting' | 'ready' | 'done' | 'empty' }

/** The seeds in the order of their places, so that the first ones meet last and get the free passes. */
function places(size: number): number[] {
  let order = [0];
  while (order.length < size) order = order.flatMap((seed) => [seed, 2 * order.length - 1 - seed]);
  return order;
}
/** How many places a tournament of `players` needs. */
export const bracketSize = (players: number): number => { let size = 2; while (size < players) size *= 2; return size; };

export function bracketOf(size: number, entrants: readonly Entrant[], decided: readonly Decided[]): Pairing[] {
  const inIt = new Set(entrants.filter((e) => e.inIt).map((e) => e.userId));
  const bySeed = new Map(entrants.map((e) => [e.seed, e.userId]));
  const won = new Map(decided.map((d) => [`${d.round}:${d.slot}`, d.winnerId]));
  const all: Pairing[] = [];
  // `undefined`: not known yet; `null`: nobody.
  let coming: (string | null | undefined)[] = places(size).map((seed) => bySeed.get(seed) ?? null);
  for (let round = 0; coming.length > 1; round++) {
    const next: (string | null | undefined)[] = [];
    for (let slot = 0; slot < coming.length / 2; slot++) {
      const [a, b] = [coming[2 * slot], coming[2 * slot + 1]];
      let winner: string | null | undefined = won.get(`${round}:${slot}`);
      if (winner === undefined && a !== undefined && b !== undefined) {
        const left = [a, b].filter((p): p is string => p !== null && inIt.has(p));
        if (left.length < 2) winner = left[0] ?? null;
      }
      const state = winner === undefined ? (a !== undefined && b !== undefined ? 'ready' : 'waiting') : winner === null ? 'empty' : 'done';
      all.push({ round, slot, a: a ?? null, b: b ?? null, winner: winner ?? null, state });
      next.push(winner);
    }
    coming = next;
  }
  return all;
}

/** The end of a tournament: who won it, `null` for nobody, `undefined` while it goes on. */
export function championOf(pairings: readonly Pairing[]): string | null | undefined {
  const last = pairings.at(-1);
  return last && (last.state === 'done' || last.state === 'empty') ? last.winner : undefined;
}
