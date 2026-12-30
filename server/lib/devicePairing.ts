// server/lib/devicePairing.ts — signing in on a new device with the help of one that is signed in.
//
// The new device asks and gets two things: a secret it keeps, and a short code it shows (as a QR code and in letters). A signed
// in device looks the code up, sees who asks, and allows it after a fresh proof of who is there (lib/stepUp.ts). Only then the
// new device, with its secret, gets a session: its own one, made like after a password. No token of the other device travels,
// and whoever photographs the code can only ask to be allowed, never collect anything. (The shape of RFC 8628.)
// The first session that looks a code up is the only one that can answer it: a second reader of the same screen is turned away.
//
// Everything lives for two minutes in the shared store and is taken out as it is used: a code is answered once, an answer is
// collected once. Only digests are keys, so the store holds neither codes nor secrets. The record of the new device (`pair:wait`)
// outlives the code by as long, so that an answer in the last second still arrives; once it is gone, nothing can be collected.

import crypto from 'node:crypto';
import { isIPv6 } from 'node:net';
import { Users } from '../db/repositories';
import { sessionStillOpen } from '../middleware/auth';
import { cache } from './redisAdapter';
import { parseTokenVersion } from './tokenVersion';

export const PAIRING_SECONDS = 120;
/** So long an answer waits for its device, which asks every two seconds. */
export const ANSWER_SECONDS = 60;
/** No vowels, so no words, and nothing that is mistaken for something else. 20^8 codes for two minutes. */
const SIGNS = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE = new RegExp(`^[${SIGNS}]{8}$`);
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export interface Asking { secretKey: string; client: string | null; askedAt: number; network: string }
interface Waiting { askKey: string; until: number }
type Answer = { allowed: false } | { allowed: true; userId: string; tokenVersion: number; sid: string };
/** The session that answers. */
export interface Reader { userId: string; sid: string }

const digest = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');
const waitKey = (secretKey: string): string => `pair:wait:${secretKey}`;
const answerKey = (secretKey: string): string => `pair:answer:${secretKey}`;
const readKey = (secretKey: string): string => `pair:read:${secretKey}`;
/** What names one pairing to the device that answers it; it opens nothing. */
export const requestOf = (asking: Asking): string => asking.secretKey.slice(0, 16);
const askKey = (code: string): string => `pair:ask:${digest(code)}`;

/** What somebody typed or scanned, or null when it cannot be a code. */
export function tidyCode(given: unknown): string | null {
  if (typeof given !== 'string' || given.length > 32) return null;
  const code = given.toUpperCase().replace(/[\s-]/g, '');
  return CODE.test(code) ? code : null;
}

/** The first half of an address of the newer kind: one line of a home or an office has all of the rest. */
function prefixOf(ip: string): string {
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const [left, right] = [head, tail].map((part) => (part ? part.split(':') : []));
  const gap = tail === undefined ? [] : Array<string>(Math.max(0, 8 - left!.length - right!.length)).fill('0');
  return [...left!, ...gap, ...right!].slice(0, 4).map((part) => parseInt(part, 16)).join(':');
}

/** Where a request comes from, only to be compared with another one: no address is stored, and it is forgotten with the code. */
export function networkOf(ip: string): string {
  const net = isIPv6(ip) ? prefixOf(ip) : ip;
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'unset').update(`pair-network:${net}`).digest('base64url').slice(0, 22);
}

export async function beginPairing(client: string | null, network: string): Promise<{ secret: string; code: string }> {
  const secret = crypto.randomBytes(32).toString('base64url');
  const code = Array.from({ length: 8 }, () => SIGNS[crypto.randomInt(SIGNS.length)]).join('');
  const secretKey = digest(secret), askedAt = Date.now();
  await cache.setAuthoritative(waitKey(secretKey), { askKey: askKey(code), until: askedAt + PAIRING_SECONDS * 1000 } satisfies Waiting, 2 * PAIRING_SECONDS);
  await cache.setAuthoritative(askKey(code), { secretKey, client, askedAt, network } satisfies Asking, PAIRING_SECONDS);
  return { secret, code };
}

/** The new device gives up, or wants a new code: the old one is worth nothing from now on, also when it was just allowed. */
export async function cancelPairing(secret: unknown): Promise<void> {
  if (typeof secret !== 'string' || !SECRET.test(secret)) return;
  const secretKey = digest(secret);
  const waiting = await cache.takeAuthoritative<Waiting>(waitKey(secretKey));
  if (waiting) await cache.delAuthoritative(waiting.askKey);
  await cache.delAuthoritative(answerKey(secretKey));
}

/** Who asks with this code. The first session that looks keeps it; every other one is told that it is taken. */
export async function lookAtPairing(code: string, reader: Reader): Promise<Asking | 'taken' | null> {
  const asking = await cache.getAuthoritative<Asking>(askKey(code));
  if (!asking) return null;
  const key = readKey(asking.secretKey), me = digest(`${reader.userId}:${reader.sid}`);
  if (await cache.setIfAbsentAuthoritative(key, me, PAIRING_SECONDS)) return asking;
  return await cache.getAuthoritative<string>(key) === me ? asking : 'taken';
}

/**
 * Allow or refuse. Of several answers to one code only the first counts; null when there is nothing (any more) to answer.
 * Allowing names the request that was looked at, so nobody lets in what they were not shown.
 */
export async function answerPairing(code: string, reader: Reader, answer: Answer, request?: unknown): Promise<Asking | 'taken' | null> {
  const seen = await lookAtPairing(code, reader);
  if (seen === 'taken') return seen;
  if (!seen || (answer.allowed && request !== requestOf(seen))) return null;
  const asking = await cache.takeAuthoritative<Asking>(askKey(code));
  if (!asking || asking.secretKey !== seen.secretKey) return null;
  await cache.setAuthoritative(answerKey(asking.secretKey), answer, ANSWER_SECONDS);
  return asking;
}

export type Collected = { state: 'waiting'; seconds: number; read: boolean } | { state: 'refused' | 'over' } | { state: 'allowed'; user: NonNullable<Awaited<ReturnType<typeof Users.findById>>> };

/** What became of it, asked by the new device. Allowed is said once; the second time it is over. */
export async function collectPairing(secret: unknown): Promise<Collected> {
  if (typeof secret !== 'string' || !SECRET.test(secret)) return { state: 'over' };
  const key = digest(secret);
  const waiting = await cache.getAuthoritative<Waiting>(waitKey(key));
  if (!waiting) return { state: 'over' };
  const answer = await cache.takeAuthoritative<Answer>(answerKey(key));
  if (!answer) {
    const seconds = Math.ceil((waiting.until - Date.now()) / 1000);
    if (seconds <= 0) return { state: 'over' };
    return { state: 'waiting', seconds, read: await cache.getAuthoritative(readKey(key)) !== null };
  }
  // Whoever takes this last record away is the one who gets in; a device that gave up meanwhile has taken it before.
  if (!await cache.takeAuthoritative(waitKey(key))) return { state: 'over' };
  if (!answer.allowed) return { state: 'refused' };
  const user = await Users.findById(answer.userId);
  // Whoever allowed it may have been signed out since, or the password changed: then the permission is gone as well.
  if (!user || parseTokenVersion(user.tokenVersion) !== answer.tokenVersion || !await sessionStillOpen({ id: answer.userId, sid: answer.sid })) return { state: 'over' };
  return { state: 'allowed', user };
}
