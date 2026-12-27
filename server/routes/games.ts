// server/routes/games.ts
//
// GET /api/games/me   the caller's own games and what they have reached in them; nobody else is shown it
//
// Counted from the results the server kept. The games are part of the social world and answer 404 while it is switched off.

import express, { type NextFunction, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { GameResults } from '../db/repositories';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { achievementsOf } from '../lib/social-world/achievements';
import { socialWorldEnabled } from '../socket/handlers/social-world';

export const gamesSwitchedOn = (_req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (socialWorldEnabled()) next(); else res.status(404).json({ error: 'Not found' });
};

const router = express.Router();

/**
 * @openapi
 * /games/me:
 *   get:
 *     tags: [Activity]
 *     summary: The caller's own games and achievements
 *     responses:
 *       200: { description: Games and achievements }
 *       404: { description: The games are switched off }
 */
router.get('/me', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const games = await GameResults.recordsOf(castAuthed(req).user.id);
  res.json({ games, achievements: achievementsOf(games) });
});

export default router;
