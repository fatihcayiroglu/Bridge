/**
 * @openapi
 * /account/age:
 *   get: { tags: [Account], summary: How the caller's age is known, responses: { '200': { description: 'The band (teen, adult or undeclared), how it is known, and the minimum age here' } } }
 *   post: { tags: [Account], summary: Declare the age of an account made before the age policy, responses: { '200': { description: The band }, '400': { description: Not a date of birth }, '403': { description: Under the minimum age }, '409': { description: Declared already } } }
 */
// server/routes/accountAge.ts — the age policy (lib/ageAssurance.ts) for accounts made before it.
//
// An account is declared once; nobody can make themselves older later on. What is declared is kept as a
// self-declaration and is never taken for verified age. The birth date is not kept.

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users } from '../db/repositories';
import logger from '../lib/logger';
import { ageBand, assuranceOf, declare, minimumAge, type AgeFields } from '../lib/ageAssurance';

const router = express.Router();
// Reading is not writing: the write limit (30 a minute) is for changes, and a page that reads this on every
// start would otherwise count every reload as a change, and an address that reloads often would be banned.
router.use(authMiddleware);

export function ageView(row: AgeFields | null | undefined) {
  return { band: ageBand(row), assurance: assuranceOf(row), minimumAge: minimumAge() };
}

router.get('/', async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    return res.json(ageView(await Users.findById(id) as AgeFields | null));
  } catch (err) {
    logger.error({ err, userId: id, event: 'account.age.failed' }, '[account] the age could not be read');
    return res.status(500).json({ error: 'AGE_FAILED' });
  }
});

router.post('/', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const age = declare((req.body as Record<string, unknown> | undefined)?.birthDate);
  if (!age.ok) {
    return age.code === 'AGE_TOO_YOUNG'
      ? res.status(403).json({ error: 'AGE_TOO_YOUNG', minimumAge: minimumAge() })
      : res.status(400).json({ error: 'AGE_INVALID' });
  }
  try {
    const kept = await Users.declareAge(id, { adultOn: age.adultOn, assurance: 'self_declared', teen: age.band === 'teen' });
    if (!kept) return res.status(409).json({ error: 'AGE_DECLARED', ...ageView(await Users.findById(id) as AgeFields | null) });
    return res.json(ageView(await Users.findById(id) as AgeFields | null));
  } catch (err) {
    logger.error({ err, userId: id, event: 'account.age.failed' }, '[account] the age could not be kept');
    return res.status(500).json({ error: 'AGE_FAILED' });
  }
});

export default router;
