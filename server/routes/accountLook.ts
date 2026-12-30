/**
 * @openapi
 * /account/look:
 *   get: { tags: [Account], summary: The look of the interface kept in the caller's account, responses: { '200': { description: 'Its revision (0 without one) and the look' } } }
 *   put: { tags: [Account], summary: Keep a look in the caller's account, responses: { '200': { description: The new revision }, '400': { description: Not a look }, '409': { description: 'Another device was faster; its revision is in the answer' }, '413': { description: Larger than 64 KiB } } }
 *   delete: { tags: [Account], summary: Remove the look from the caller's account, responses: { '200': { description: Removed } } }
 */
// server/routes/accountLook.ts — a look follows a person from device to device, when they ask for it.
//
// The server does not read what is in it: a client takes only what it understands (Look::read in the desktop client).
// It sees to it that it is an object of the known kind, not too large, and that of two devices at once none is lost
// without being told.

import express from 'express';
import type { Request, Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users } from '../db/repositories';
import logger from '../lib/logger';

const FORMAT = 'bridge-appearance';
export const LARGEST_LOOK = 64 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What is kept, or nothing when there is none or it makes no sense. */
export function parseSavedLook(value: unknown): { revision: number; look: Record<string, unknown> } | null {
  if (!isObject(value) || !isObject(value.look)) return null;
  const revision = value.revision;
  return Number.isSafeInteger(revision) && (revision as number) > 0 ? { revision: revision as number, look: value.look } : null;
}

const router = express.Router();
// Reading is not writing: the write limit (30 a minute) is for changes, and a page that reads this on every
// start would otherwise count every reload as a change, and an address that reloads often would be banned.
router.use(authMiddleware);

const failed = (res: Response, err: unknown, userId: string, what: string) => {
  logger.error({ err, userId, event: 'account.look.failed' }, `[account] the look could not be ${what}`);
  return res.status(500).json({ error: 'LOOK_FAILED' });
};
/** Tell the person's other devices that there is something to read; the one that did it knows its revision. */
const tell = (req: Request, userId: string, revision: number) =>
  (req.app.get('io') as IoServer | undefined)?.to(`user:${userId}`).emit('account:look', { revision });

router.get('/', async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    return res.json(parseSavedLook((await Users.findById(id))?.savedLook) ?? { revision: 0, look: null });
  } catch (err) {
    return failed(res, err, id, 'read');
  }
});

router.put('/', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const { look, revision } = (req.body ?? {}) as { look?: unknown; revision?: unknown };
  if (!isObject(look) || look.format !== FORMAT || !Number.isSafeInteger(revision) || (revision as number) < 0) {
    return res.status(400).json({ error: 'INVALID_LOOK' });
  }
  if (Buffer.byteLength(JSON.stringify(look)) > LARGEST_LOOK) return res.status(413).json({ error: 'LOOK_TOO_LARGE' });
  try {
    const next = (revision as number) + 1;
    if (!await Users.keepLook(id, revision as number, { revision: next, look })) {
      const kept = parseSavedLook((await Users.findById(id))?.savedLook);
      return res.status(409).json({ error: 'LOOK_CHANGED', revision: kept?.revision ?? 0 });
    }
    tell(req, id, next);
    return res.json({ revision: next });
  } catch (err) {
    return failed(res, err, id, 'kept');
  }
});

router.delete('/', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    await Users.update(id, { savedLook: null });
    return res.json({ ok: true });
  } catch (err) {
    return failed(res, err, id, 'removed');
  }
});

export default router;
