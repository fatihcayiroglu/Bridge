/**
 * @openapi
 * /account/ai-key:
 *   get:
 *     tags: [Account]
 *     summary: Whether this installation lets a person keep their own AI key, and the one the caller keeps (never the key itself)
 *     responses:
 *       200: { description: '{ allowed, providers, key: { provider, model, lastFour, createdAt } | null }' }
 *       401: { description: Not signed in }
 *   put:
 *     tags: [Account]
 *     summary: Keep one's own key for an AI provider, replacing any earlier one (needs a fresh proof)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [provider, key]
 *             properties:
 *               provider: { type: string, enum: [openai, groq, openrouter, gemini] }
 *               key: { type: string, minLength: 20, maxLength: 300 }
 *               model: { type: string, maxLength: 80 }
 *     responses:
 *       200: { description: The key as it is now described }
 *       400: { description: 'INVALID_PROVIDER, INVALID_KEY or INVALID_MODEL' }
 *       401: { description: Not signed in }
 *       403: { description: 'PERSONAL_KEYS_OFF, or STEP_UP_REQUIRED' }
 *   delete:
 *     tags: [Account]
 *     summary: Forget one's own AI key; the installation's provider answers again
 *     responses:
 *       200: { description: '{ key: null }' }
 *       401: { description: Not signed in }
 */
// server/routes/accountAiKey.ts — a person's own key for an AI provider (D10-13-03, lib/personalAiKey.ts).
import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { requireStepUp } from '../lib/stepUp';
import { PersonalAiKeys } from '../db/repositories/PersonalAiKeyRepository';
import {
  PERSONAL_PROVIDERS, PersonalKeyError, isPersonalProvider, keyOf, lastFour, modelOf, personalKeysAllowed, sealPersonalKey,
} from '../lib/personalAiKey';
import logger from '../lib/logger';

const router = express.Router();
const providers = Object.entries(PERSONAL_PROVIDERS).map(([id, p]) => ({ id, defaultModel: p.model }));

router.get('/', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ allowed: personalKeysAllowed(), providers, key: await PersonalAiKeys.describe(userId) });
});

router.put('/', authMiddleware, limits.write(), requireStepUp('ai.key'), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  if (!personalKeysAllowed()) return res.status(403).json({ error: 'PERSONAL_KEYS_OFF', code: 'PERSONAL_KEYS_OFF' });
  const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
  try {
    if (!isPersonalProvider(body.provider)) throw new PersonalKeyError('INVALID_PROVIDER');
    const provider = body.provider;
    const key = keyOf(body.key);
    const model = modelOf(provider, body.model);
    await PersonalAiKeys.keep(userId, { provider, model, sealed: sealPersonalKey(key, userId, provider), lastFour: lastFour(key) });
  } catch (err) {
    if (err instanceof PersonalKeyError) return res.status(err.code === 'PERSONAL_KEYS_OFF' ? 403 : 400).json({ error: err.code, code: err.code });
    throw err;
  }
  logger.info({ event: 'ai.personal.key_kept', provider: body.provider }, 'A person keeps their own AI key.');
  res.json({ allowed: true, providers, key: await PersonalAiKeys.describe(userId) });
});

router.delete('/', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  await PersonalAiKeys.remove(castAuthed(req).user.id);
  res.json({ allowed: personalKeysAllowed(), providers, key: null });
});

export default router;
