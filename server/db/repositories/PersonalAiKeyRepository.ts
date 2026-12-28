// server/db/repositories/PersonalAiKeyRepository.ts — a person's own AI key (migration 139). Raw parameterized SQL only.
// The sealed key is read only by `sealedFor`, which lib/aiForPerson.ts opens for one call; `describe` never returns it.
import { pool } from '../postgres/pool';
import type { PersonalProvider } from '../../lib/personalAiKey';

export interface KeyDescription { provider: PersonalProvider; model: string; lastFour: string; createdAt: number }

export const PersonalAiKeys = {
  async describe(userId: string): Promise<KeyDescription | null> {
    const { rows } = await pool.query(
      'SELECT provider, model, "lastFour", "createdAt" FROM personal_ai_keys WHERE "userId" = $1', [userId]);
    const r = rows[0];
    return r ? { provider: r.provider, model: r.model, lastFour: r.lastFour, createdAt: Number(r.createdAt) } : null;
  },

  async sealedFor(userId: string): Promise<{ provider: string; model: string; sealed: string } | null> {
    const { rows } = await pool.query('SELECT provider, model, sealed FROM personal_ai_keys WHERE "userId" = $1', [userId]);
    return rows[0] ? { provider: String(rows[0].provider), model: String(rows[0].model), sealed: String(rows[0].sealed) } : null;
  },

  /** Keeps the key, replacing any earlier one. */
  async keep(userId: string, k: { provider: PersonalProvider; model: string; sealed: string; lastFour: string }, now = Date.now()): Promise<void> {
    await pool.query(
      `INSERT INTO personal_ai_keys ("userId", provider, model, sealed, "lastFour", "createdAt") VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ("userId") DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model, sealed = EXCLUDED.sealed,
         "lastFour" = EXCLUDED."lastFour", "createdAt" = EXCLUDED."createdAt"`,
      [userId, k.provider, k.model, k.sealed, k.lastFour, now]);
  },

  async remove(userId: string): Promise<boolean> {
    const r = await pool.query('DELETE FROM personal_ai_keys WHERE "userId" = $1', [userId]);
    return (r.rowCount ?? 0) > 0;
  },
};
