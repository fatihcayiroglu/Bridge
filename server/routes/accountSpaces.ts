/**
 * @openapi
 * /account/spaces:
 *   get: { tags: [Account], summary: The spaces kept in the caller's account, responses: { '200': { description: 'Its revision (0 without any), the spaces and the spaces removed lately' } } }
 *   put: { tags: [Account], summary: Keep the caller's spaces in their account, responses: { '200': { description: The new revision }, '400': { description: Not a list of spaces }, '409': { description: 'Another device was faster; its revision is in the answer' }, '413': { description: Larger than 64 KiB } } }
 *   delete: { tags: [Account], summary: Remove the spaces from the caller's account, responses: { '200': { description: Removed } } }
 */
// server/routes/accountSpaces.ts — Bridge Spaces (D10-16) follow a person from device to device, when they ask for it.
//
// Like the look (accountLook.ts), the server does not use what a space holds: every client reads a space through
// normalizeSpace (client/js/core/spaces/space-model.ts) and keeps only what it understands. The server sees to it
// that it is a short list of named spaces, not too large, and that of two devices at once none is lost unseen.

import express from 'express';
import type { Request, Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users } from '../db/repositories';
import logger from '../lib/logger';

export const LARGEST_SPACES = 64 * 1024;
export const MOST_SPACES = 12;
export const MOST_REMOVED = 50;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const ID = /^[A-Za-z0-9_-]{3,64}$/;

/** What is kept, or nothing when there is none or it makes no sense. */
export function parseSavedSpaces(value: unknown): { revision: number; spaces: unknown[]; removed: unknown[] } | null {
  if (!isObject(value) || !Array.isArray(value.spaces)) return null;
  const revision = value.revision;
  if (!Number.isSafeInteger(revision) || (revision as number) <= 0) return null;
  return { revision: revision as number, spaces: value.spaces, removed: Array.isArray(value.removed) ? value.removed : [] };
}

/** A list a client may keep: each space named and with its own id, each removal an id and a time. */
export function validSpaces(spaces: unknown, removed: unknown): boolean {
  if (!Array.isArray(spaces) || spaces.length > MOST_SPACES) return false;
  const ids = new Set<string>();
  for (const s of spaces) {
    if (!isObject(s) || typeof s.id !== 'string' || !ID.test(s.id) || ids.has(s.id)) return false;
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 40) return false;
    ids.add(s.id);
  }
  if (!Array.isArray(removed) || removed.length > MOST_REMOVED) return false;
  return removed.every((r) => isObject(r) && typeof r.id === 'string' && ID.test(r.id) && Number.isSafeInteger(r.at) && (r.at as number) > 0);
}

const router = express.Router();
// Reading is not writing: only the changes below count against the write limit (see accountLook.ts).
router.use(authMiddleware);

const failed = (res: Response, err: unknown, userId: string, what: string) => {
  logger.error({ err, userId, event: 'account.spaces.failed' }, `[account] the spaces could not be ${what}`);
  return res.status(500).json({ error: 'SPACES_FAILED' });
};
/** Tell the person's other devices that there is something to read. */
const tell = (req: Request, userId: string, revision: number) =>
  (req.app.get('io') as IoServer | undefined)?.to(`user:${userId}`).emit('account:spaces', { revision });

router.get('/', async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    const kept = parseSavedSpaces((await Users.findById(id))?.savedSpaces);
    return res.json(kept ? { version: kept.revision, spaces: kept.spaces, removed: kept.removed } : { version: 0, spaces: [], removed: [] });
  } catch (err) {
    return failed(res, err, id, 'read');
  }
});

router.put('/', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const { spaces, removed = [], version } = (req.body ?? {}) as { spaces?: unknown; removed?: unknown; version?: unknown };
  if (!Number.isSafeInteger(version) || (version as number) < 0 || !validSpaces(spaces, removed)) {
    return res.status(400).json({ error: 'INVALID_SPACES' });
  }
  if (Buffer.byteLength(JSON.stringify({ spaces, removed })) > LARGEST_SPACES) return res.status(413).json({ error: 'SPACES_TOO_LARGE' });
  try {
    const next = (version as number) + 1;
    if (!await Users.keepSpaces(id, version as number, { revision: next, spaces: spaces as unknown[], removed: removed as unknown[] })) {
      const kept = parseSavedSpaces((await Users.findById(id))?.savedSpaces);
      return res.status(409).json({ error: 'SPACES_CHANGED', version: kept?.revision ?? 0 });
    }
    tell(req, id, next);
    return res.json({ version: next });
  } catch (err) {
    return failed(res, err, id, 'kept');
  }
});

router.delete('/', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    await Users.update(id, { savedSpaces: null });
    return res.json({ ok: true });
  } catch (err) {
    return failed(res, err, id, 'removed');
  }
});

export default router;
