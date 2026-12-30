// server/lib/social-world/achievements.ts
//
// What a person has reached in the ten games. Nothing of it is stored: it is counted from the results the server kept
// (db/repositories/GameResultRepository.ts), so it cannot be given away, bought or claimed.

import type { GameRecord } from '../../db/repositories/GameResultRepository';

export interface Achievement { id: string; have: number; need: number; reached: boolean }

const sum = (records: readonly GameRecord[], of: 'played' | 'won'): number => records.reduce((n, r) => n + r[of], 0);
const GOALS: readonly { id: string; need: number; have: (records: readonly GameRecord[]) => number }[] = [
  { id: 'first_round', need: 1, have: (r) => sum(r, 'played') },
  { id: 'first_win', need: 1, have: (r) => sum(r, 'won') },
  { id: 'wins_10', need: 10, have: (r) => sum(r, 'won') },
  { id: 'wins_50', need: 50, have: (r) => sum(r, 'won') },
  { id: 'rounds_100', need: 100, have: (r) => sum(r, 'played') },
  { id: 'all_games', need: 10, have: (r) => r.filter((g) => g.played > 0).length },
  { id: 'five_games_won', need: 5, have: (r) => r.filter((g) => g.won > 0).length },
];

export function achievementsOf(records: readonly GameRecord[]): Achievement[] {
  return GOALS.map(({ id, need, have }) => {
    const had = have(records);
    return { id, need, have: Math.min(had, need), reached: had >= need };
  });
}
