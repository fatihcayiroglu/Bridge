// server/routes/e2ee.ts — delivery of end-to-end encrypted conversations (lib/e2eeDelivery.ts).
import { randomBytes } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import type { Server as IoServer } from 'socket.io';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { E2ee } from '../db/repositories';
import type { E2eeAppend } from '../db/repositories/E2eeRepository';
import { authMiddleware } from '../middleware/auth';
import { parseNonNegativeSafeIntQuery } from '../lib/queryNumbers';
import { limits } from '../middleware/rateLimit';
import { clientLabel } from '../lib/accountSessions';
import { announce, e2eeRoom, mayWrite, type E2eeRoom } from '../lib/e2eeDelivery';

const router = express.Router();
router.use(authMiddleware);

export const MAX_PACKAGES = 100;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HEX = /^[0-9a-f]{32}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** What the client puts before every sealed file (rust/bridge-e2ee/src/files.rs). Anything else was not sealed. */
const SEAL = Buffer.from('bridge-sealed-1\n');
/** Of one file, with what sealing adds, and of all files of one person. */
export const MAX_SEALED_FILE = 12 * 1024 * 1024;
export const SEALED_FILES_QUOTA = 512 * 1024 * 1024;
const rawBytes = express.raw({ type: 'application/octet-stream', limit: MAX_SEALED_FILE });

const matches = (value: unknown, shape: RegExp): value is string => typeof value === 'string' && shape.test(value);
/** Base64 of at most `kib` KiB. */
const isSealed = (value: unknown, kib: number): value is string =>
  typeof value === 'string' && value.length >= 4 && value.length <= Math.ceil(kib * 1024 / 3) * 4 && BASE64.test(value);
const isDevices = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 200 && value.every((one) => matches(one, HEX));
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function parseRegistration(body: unknown): { packages: string[]; lastResort: string | null } | null {
  const { packages, lastResort = null } = fields(body);
  if (!Array.isArray(packages) || packages.length > MAX_PACKAGES) return null;
  if (!packages.every((one): one is string => isSealed(one, 2))) return null;
  return lastResort === null || isSealed(lastResort, 2) ? { packages, lastResort } : null;
}

type Append = Pick<E2eeAppend, 'group' | 'epoch' | 'messageId' | 'bytes' | 'change'>;
function parseAppend(body: unknown): Append | null {
  const { group, epoch, id: messageId, bytes, change } = fields(body);
  if (!matches(group, HEX) || !isCount(epoch) || !matches(messageId, ID) || !isSealed(bytes, 256)) return null;
  // `null` says that it is a message; a change that is misshapen must not pass for one.
  if (change === null) return { group, epoch, messageId, bytes, change };
  const { welcome, devices, replaces = null } = fields(change);
  if (!isDevices(devices) || (welcome !== null && !isSealed(welcome, 512))) return null;
  if (replaces !== null && !matches(replaces, HEX)) return null;
  // An invitation goes to somebody, and nobody is added without one.
  if ((devices.length > 0) !== Boolean(welcome)) return null;
  return { group, epoch, messageId, bytes, change: { welcome, devices, replaces } };
}

const refuse = (res: Response, status: number, code: string, error: string, more: object = {}) =>
  void res.status(status).json({ error, code, ...more });

/** The device that asks. It has to be registered for the very session of the request. */
async function askingDevice(req: Request, res: Response): Promise<string | null> {
  const { id: userId, sid } = castAuthed(req).user as { id: string; sid?: string };
  const device = req.get('x-bridge-device');
  if (matches(device, HEX) && sid && await E2ee.isDeviceOf(device, userId, sid)) return device;
  refuse(res, 403, 'UNKNOWN_DEVICE', 'This device is not registered for encrypted conversations');
  return null;
}

async function askedRoom(req: Request, res: Response): Promise<{ conversationId: string; room: E2eeRoom } | null> {
  const conversationId = String(req.params.id ?? '');
  const room = ID.test(conversationId) ? await e2eeRoom(conversationId, castAuthed(req).user.id) : null;
  if (room) return { conversationId, room };
  refuse(res, 404, 'NOT_FOUND', 'Conversation not found');
  return null;
}

/**
 * @openapi
 * /e2ee/devices/{id}:
 *   put:
 *     tags: [E2EE]
 *     summary: Register this device for encrypted conversations and hand in key packages
 *     responses:
 *       200: { description: Registered }
 */
router.put('/devices/:id', limits.write(), async (req, res) => {
  const user = castAuthed(req).user as { id: string; sid?: string };
  const device = req.params.id;
  const body = parseRegistration(req.body);
  if (!matches(device, HEX) || !body) return refuse(res, 400, 'INVALID', 'Invalid device or key packages');
  if (!user.sid) return refuse(res, 403, 'SIGN_IN_AGAIN', 'Sign in again to use encrypted conversations');
  const registered = await E2ee.registerDevice({
    id: device, userId: user.id, sessionId: user.sid, client: clientLabel(req.headers['user-agent']),
    ...body, maxPackages: MAX_PACKAGES,
  });
  if (!registered) return refuse(res, 409, 'DEVICE_TAKEN', 'This device id is in use');
  res.json({ packages: await E2ee.countPackages(device) });
});

router.get('/invitations', async (req, res) => {
  const device = await askingDevice(req, res);
  if (device) res.json({ invitations: await E2ee.listInvitations(device) });
});

router.delete('/invitations/:id', async (req, res) => {
  const device = await askingDevice(req, res);
  if (!device) return;
  await E2ee.removeInvitation(device, String(req.params.id ?? ''));
  res.json({ ok: true });
});

/** The state of a conversation, and the devices its people could take part with. */
router.get('/conversations/:id', async (req, res) => {
  const asked = await askedRoom(req, res);
  if (!asked) return;
  const me = castAuthed(req).user.id;
  const [state, devices] = await Promise.all([
    E2ee.findState(asked.conversationId), E2ee.listDevices(asked.room.participants),
  ]);
  res.json({
    state,
    participants: asked.room.participants,
    // Of other people only what is needed to encrypt for them.
    devices: devices.map((device) => (device.userId === me ? device : { id: device.id, userId: device.userId })),
  });
});

router.post('/conversations/:id/packages', limits.write(), async (req, res) => {
  const wanted = fields(req.body).devices;
  if (!isDevices(wanted) || !wanted.length) return refuse(res, 400, 'INVALID', 'Invalid devices');
  if (!await askingDevice(req, res)) return;
  const asked = await askedRoom(req, res);
  if (!asked) return;
  if (!await mayWrite(asked.room, castAuthed(req).user.id)) return refuse(res, 403, 'BLOCKED', 'Not possible with this person');
  const present = new Set((await E2ee.listDevices(asked.room.participants)).map((device) => device.id));
  if (!wanted.every((device) => present.has(device))) {
    return refuse(res, 409, 'DEVICE_GONE', 'One of the devices is no longer signed in');
  }
  res.json({ packages: await E2ee.takePackages([...new Set(wanted)]) });
});

router.get('/conversations/:id/log', async (req, res) => {
  const after = parseNonNegativeSafeIntQuery(req.query.after, 0);
  if (after === null) return refuse(res, 400, 'INVALID', 'Invalid position');
  if (!await askingDevice(req, res)) return;
  const asked = await askedRoom(req, res);
  if (!asked) return;
  // The state first: what is added between the two is then in the lines, never missing from them.
  const state = await E2ee.findState(asked.conversationId);
  const lines = await E2ee.listLog(asked.conversationId, after, 100);
  const first = lines[0]?.position;
  // What is older than the log is kept is gone; the device has to be let in anew.
  const gone = first === undefined ? after < (state?.head ?? 0) : first > after + 1;
  if (gone) return refuse(res, 410, 'TOO_FAR_BEHIND', 'Messages this device needs are no longer kept');
  res.json({ lines, state });
});

router.post('/conversations/:id/log', limits.e2ee(), async (req, res) => {
  const body = parseAppend(req.body);
  if (!body) return refuse(res, 400, 'INVALID', 'Invalid message');
  const device = await askingDevice(req, res);
  if (!device) return;
  const asked = await askedRoom(req, res);
  if (!asked) return;
  const { conversationId, room } = asked;
  const user = castAuthed(req).user;
  if (!await mayWrite(room, user.id)) return refuse(res, 403, 'BLOCKED', 'Not possible with this person');
  const { change } = body;
  if (change) {
    const present = new Set((await E2ee.listDevices(room.participants)).map((known) => known.id));
    if (!change.devices.every((known) => present.has(known))) {
      return refuse(res, 409, 'DEVICE_GONE', 'One of the devices is no longer signed in');
    }
  }
  const appended = await E2ee.append({
    ...body, conversationId, senderUser: user.id, senderDevice: device,
  });
  if (appended.status === 'stale') {
    return refuse(res, 409, 'STALE', 'The conversation has moved on', { state: appended.state });
  }
  if (!appended.duplicate) {
    await announce(req.app.get('io') as IoServer | undefined, conversationId, room, user.id, appended.position, !change);
  }
  res.json({ position: appended.position });
});

const readBytes: express.RequestHandler = (req, res, next) => rawBytes(req, res, (err?: unknown) => {
  if (!err) return next();
  if (fields(err).status === 413) return refuse(res, 413, 'TOO_LARGE', 'The file is too large');
  refuse(res, 400, 'INVALID', 'The file did not arrive whole');
});

/** Whoever asks for a file, or brings one, is known before a byte of it is read. */
const fileRoom: express.RequestHandler = async (req, res, next) => {
  if (!await askingDevice(req, res)) return;
  const asked = await askedRoom(req, res);
  if (!asked) return;
  if (req.method === 'POST' && !await mayWrite(asked.room, castAuthed(req).user.id)) {
    return refuse(res, 403, 'BLOCKED', 'Not possible with this person');
  }
  next();
};

router.post('/conversations/:id/files', limits.upload(), fileRoom, readBytes, async (req, res) => {
  const bytes: unknown = req.body;
  if (!Buffer.isBuffer(bytes) || bytes.length <= SEAL.length || !bytes.subarray(0, SEAL.length).equals(SEAL)) {
    return refuse(res, 400, 'NOT_SEALED', 'Only encrypted files are taken here');
  }
  const id = randomBytes(16).toString('hex');
  const kept = await E2ee.keepFile({
    id, conversationId: String(req.params.id), userId: castAuthed(req).user.id, bytes, quota: SEALED_FILES_QUOTA,
  });
  if (kept === 'plain') return refuse(res, 409, 'NOT_ENCRYPTED', 'This conversation is not encrypted');
  if (kept === 'full') return refuse(res, 413, 'QUOTA', 'Your encrypted files take all the space there is for them');
  res.json({ id });
});

router.get('/conversations/:id/files/:file', fileRoom, async (req, res) => {
  const file = req.params.file;
  const bytes = matches(file, HEX) ? await E2ee.findFile(file, String(req.params.id)) : null;
  if (!bytes) return refuse(res, 404, 'FILE_GONE', 'This file is no longer kept');
  res.set({
    'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
  }).send(bytes);
});

router.delete('/conversations/:id/files/:file', fileRoom, async (req, res) => {
  const file = req.params.file;
  if (matches(file, HEX)) await E2ee.removeFile(file, String(req.params.id), castAuthed(req).user.id);
  res.json({ ok: true });
});

export default router;
