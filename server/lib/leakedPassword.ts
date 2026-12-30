// server/lib/leakedPassword.ts — is this password in a published list of leaked ones?
//
// The password never leaves this server, nor does its whole digest. A list is asked by "range": the first five signs of the
// SHA-1 are sent, some hundreds of endings come back, and the comparison happens here (k-anonymity, the protocol of Pwned
// Passwords). `Add-Padding` hides from somebody who watches the line how many there were. The digest only names the entry in
// that list; what Bridge stores is still bcrypt.
//
// Off unless whoever runs the server names a list in `LEAKED_PASSWORD_RANGE_URL`, for example a copy of their own or
// https://api.pwnedpasswords.com/range/ : asking a stranger is their decision. When the list does not answer, the password is
// judged by `passwordPolicy.ts` alone. Nobody is kept from their account because another service is down.

import { createHash } from 'node:crypto';
import { Auth } from '../db/repositories';
import { noteWarning } from './accountSessions';
import { guardedFetch } from './outboundBreaker';
import logger from './logger';

/** An answer has some 40 kB; anything far beyond is not such a list. */
const MOST = 512 * 1024;
const PATIENCE_MS = 2_500;

export const LEAKED_TEXT = 'This password appears in published lists of leaked passwords. Please choose another.';

/** The address to ask, or null when it is off. Anything but https is refused: the start of a digest is not for everyone. */
export function rangeUrl(env: NodeJS.ProcessEnv = process.env): URL | null {
  const given = env.LEAKED_PASSWORD_RANGE_URL?.trim();
  if (!given) return null;
  try {
    const url = new URL(given.endsWith('/') ? given : `${given}/`);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}

export async function isLeaked(password: string): Promise<boolean> {
  const base = rangeUrl();
  if (!base) {
    if (process.env.LEAKED_PASSWORD_RANGE_URL?.trim()) logger.warn({ event: 'password.leaked.misconfigured' }, 'LEAKED_PASSWORD_RANGE_URL must be a plain https address; the check is off.');
    return false;
  }
  const digest = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  const ending = digest.slice(5);
  try {
    const answer = await guardedFetch('leaked-passwords', new URL(digest.slice(0, 5), base), {
      headers: { 'Add-Padding': 'true', Accept: 'text/plain' }, timeoutMs: PATIENCE_MS, redirect: 'error',
    });
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    if (Number(answer.headers.get('content-length') ?? 0) > MOST) throw new Error('too long');
    const list = await answer.text();
    if (list.length > MOST) throw new Error('too long');
    // `ENDING:COUNT`; padding has the count 0 and is no leak.
    return list.split('\n').some((line) => {
      const [found, count] = line.trim().split(':');
      return found?.toUpperCase() === ending && Number(count) > 0;
    });
  } catch (error) {
    // Neither the password nor any part of its digest.
    logger.warn({ event: 'password.leaked.unavailable', why: (error as Error).message.slice(0, 120).replace(/[0-9a-f]{5,}/gi, '…') }, 'The list of leaked passwords did not answer.');
    return false;
  }
}

/**
 * Somebody signed in with a password that is in the list by now. They get in, for it is their password; the owner is told, in
 * the history and on open sessions, once until it is changed.
 */
export async function warnIfLeaked(userId: string, password: string): Promise<void> {
  try {
    if (!await isLeaked(password)) return;
    const [told, changed] = await Promise.all([Auth.lastActivityAt(userId, 'password_leaked'), Auth.lastActivityAt(userId, 'password_changed')]);
    if (told > changed) return;
    await noteWarning(userId, 'password_leaked');
  } catch (err) {
    logger.error({ err, userId, event: 'password.leaked.not_told' }, 'The owner could not be told of a leaked password');
  }
}
