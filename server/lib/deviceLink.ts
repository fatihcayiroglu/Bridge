// server/lib/deviceLink.ts
//
// Signing in on a new device by showing it a QR code (directive 28, D28-01-07 and D28-01-10).
//
// The new device asks for a link and shows its code as a QR code and as ten letters. A device that is
// signed in reads the code, is shown what asks (the kind of program, when it asked) and approves or
// refuses it, explicitly. Only then may the new device fetch a session of its own: the server makes it
// for that device alone, like any other sign-in. No token of the approving device leaves it.
//
//   · Short: a code lives for two minutes; once approved, the new device has one more minute to take it.
//   · Once: the code, the approval and the session are taken in one step under a lock; a second
//     claim, a second approval or a code read on a second device are refused.
//   · Bound: what the new device must show to take the session (`pollToken`) is never in the QR code.
//     Whoever only saw the code can approve or refuse it, never sign in with it.
//   · Nothing kept: only digests of the code and of the poll token are stored, for at most three minutes.
//     No address, no place, no header of the asking device besides the fixed words of `clientLabel`.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { cache } from './redisAdapter';

/** Crockford's base 32: no I, L, O or U, so nothing reads as something else. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 10;
/** How long a code can be read and approved. */
export const LINK_TTL_MS = 120_000;
/** How long an approved link waits for its device. */
export const CLAIM_TTL_MS = 60_000;
/** Records outlive their end by this, so that "expired" can be told from "never was". */
const KEEP_AFTER_END_S = 60;

export type LinkState = 'waiting' | 'seen' | 'approved' | 'denied';

export interface Approver {
  userId: string;
  sid: string;
  tokenVersion: number;
  client: string | null;
}

export interface LinkRecord {
  v: 1;
  pollHash: string;
  client: string | null;
  createdAt: number;
  expiresAt: number;
  state: LinkState;
  approver?: Approver;
}

export type LinkRefusal =
  /** No such code, or it ended long ago. */
  | 'LINK_NOT_FOUND'
  /** The code ended before it was used. */
  | 'LINK_EXPIRED'
  /** Another account or device has opened this code. */
  | 'LINK_TAKEN'
  /** It was approved or refused already. */
  | 'LINK_DECIDED'
  /** It has to be opened before it can be decided. */
  | 'LINK_NOT_OPENED'
  /** The signed-in device refused it. */
  | 'LINK_DENIED';

export class DeviceLinkError extends Error {
  constructor(readonly code: LinkRefusal) { super(code); }
}

const digest = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const keyOf = (code: string): string => `devlink:${digest(`code:${code}`)}`;

/** Ten letters from the alphabet, each as likely as the others (50 bits). */
export function newCode(): string {
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** `ABCDE-FGHJK`, as it is shown and read aloud. */
export function formatCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/**
 * What somebody typed or a camera read, as a code, or null. Takes the bare letters, the grouped form, small
 * letters, O for 0 and I or L for 1, and a link of the form `…/link-device#ABCDE-FGHJK`.
 */
export function parseCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 512) return null;
  let raw = input.trim();
  const hash = raw.lastIndexOf('#');
  if (hash >= 0) raw = raw.slice(hash + 1);
  const letters = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (letters.length !== CODE_LENGTH) return null;
  for (const ch of letters) if (!CODE_ALPHABET.includes(ch)) return null;
  return letters;
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function ttlFor(record: LinkRecord, now: number): number {
  return Math.max(1, Math.ceil((record.expiresAt - now) / 1000)) + KEEP_AFTER_END_S;
}

async function read(code: string): Promise<LinkRecord | null> {
  const record = await cache.getAuthoritative<LinkRecord>(keyOf(code));
  return record && record.v === 1 ? record : null;
}

async function write(code: string, record: LinkRecord, now: number): Promise<void> {
  await cache.setAuthoritative(keyOf(code), record, ttlFor(record, now));
}

/** One change of a link at a time, on every node. */
function locked<T>(code: string, fn: () => Promise<T>): Promise<T> {
  return cache.withKeyLock(keyOf(code), fn, { leaseSeconds: 5, waitMs: 3_000 });
}

export interface StartedLink { code: string; pollToken: string; expiresAt: number }

/** A new device asks to be linked. */
export async function startLink(client: string | null, now = Date.now()): Promise<StartedLink> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = newCode();
    const pollToken = randomBytes(32).toString('base64url');
    const record: LinkRecord = {
      v: 1, pollHash: digest(`poll:${pollToken}`), client, createdAt: now, expiresAt: now + LINK_TTL_MS, state: 'waiting',
    };
    if (await cache.setIfAbsentAuthoritative(keyOf(code), record, ttlFor(record, now))) {
      return { code, pollToken, expiresAt: record.expiresAt };
    }
  }
  // Fifty bits do not collide five times; something else is wrong.
  throw new Error('device link: no free code');
}

export interface SeenLink { client: string | null; createdAt: number; expiresAt: number }

/**
 * A signed-in device has read the code. From now on only this session can decide it: a code that is
 * read by a second device (somebody looking over a shoulder) is refused there.
 */
export async function openLink(code: string, approver: Approver, now = Date.now()): Promise<SeenLink> {
  return locked(code, async () => {
    const record = await read(code);
    if (!record) throw new DeviceLinkError('LINK_NOT_FOUND');
    if (record.expiresAt <= now) throw new DeviceLinkError('LINK_EXPIRED');
    if (record.state === 'approved' || record.state === 'denied') throw new DeviceLinkError('LINK_DECIDED');
    if (record.state === 'seen') {
      const by = record.approver;
      if (!by || by.userId !== approver.userId || by.sid !== approver.sid) throw new DeviceLinkError('LINK_TAKEN');
    } else {
      await write(code, { ...record, state: 'seen', approver }, now);
    }
    return { client: record.client, createdAt: record.createdAt, expiresAt: record.expiresAt };
  });
}

/** The session that opened the code approves or refuses it. */
export async function decideLink(code: string, approver: Approver, approve: boolean, now = Date.now()): Promise<LinkRecord> {
  return locked(code, async () => {
    const record = await read(code);
    if (!record) throw new DeviceLinkError('LINK_NOT_FOUND');
    if (record.expiresAt <= now) throw new DeviceLinkError('LINK_EXPIRED');
    if (record.state === 'approved' || record.state === 'denied') throw new DeviceLinkError('LINK_DECIDED');
    if (record.state !== 'seen') throw new DeviceLinkError('LINK_NOT_OPENED');
    const by = record.approver;
    if (!by || by.userId !== approver.userId || by.sid !== approver.sid) throw new DeviceLinkError('LINK_TAKEN');
    // The approving session as it is now: a password changed since opening ends what it approves.
    const decided: LinkRecord = approve
      ? { ...record, state: 'approved', approver, expiresAt: now + CLAIM_TTL_MS }
      : { ...record, state: 'denied' };
    await write(code, decided, now);
    return decided;
  });
}

export type Claim =
  | { state: 'waiting' | 'seen'; expiresAt: number }
  | { state: 'approved'; approver: Approver; client: string | null };

/**
 * The new device asks whether it may come in. An approved link is taken away in the same step, so the
 * session it gives can be had once. A wrong poll token is answered like a code that does not exist.
 */
export async function claimLink(code: string, pollToken: string, now = Date.now()): Promise<Claim> {
  if (typeof pollToken !== 'string' || pollToken.length < 16 || pollToken.length > 128) throw new DeviceLinkError('LINK_NOT_FOUND');
  return locked(code, async () => {
    const record = await read(code);
    if (!record || !sameDigest(record.pollHash, digest(`poll:${pollToken}`))) throw new DeviceLinkError('LINK_NOT_FOUND');
    if (record.state === 'denied') {
      await cache.delAuthoritative(keyOf(code));
      throw new DeviceLinkError('LINK_DENIED');
    }
    if (record.expiresAt <= now) {
      await cache.delAuthoritative(keyOf(code));
      throw new DeviceLinkError('LINK_EXPIRED');
    }
    if (record.state === 'approved' && record.approver) {
      await cache.delAuthoritative(keyOf(code));
      return { state: 'approved', approver: record.approver, client: record.client };
    }
    return { state: record.state === 'seen' ? 'seen' : 'waiting', expiresAt: record.expiresAt };
  });
}

/** The new device gives up its code (a new one is asked for, or the screen is left). */
export async function cancelLink(code: string, pollToken: string): Promise<boolean> {
  if (typeof pollToken !== 'string' || pollToken.length < 16 || pollToken.length > 128) return false;
  return locked(code, async () => {
    const record = await read(code);
    if (!record || !sameDigest(record.pollHash, digest(`poll:${pollToken}`))) return false;
    await cache.delAuthoritative(keyOf(code));
    return true;
  });
}
