// server/lib/accountEmail.ts — the recovery address of an account and the links sent to it.
//
// A new address waits in `emailPending` until the link sent there is opened; the verified one keeps working till then.
// Of a link only a digest is kept, so that reading the database opens no account. `v.` links verify, `r.` links reset;
// neither can be used for the other. Nobody is told that an address belongs to somebody else: its owner is.
import { createHash, randomBytes } from 'node:crypto';
import { Users } from '../db/repositories';
import { sendPasswordResetEmail, sendSecurityNotice, sendVerificationEmail } from './mailer';
import { cache } from './redisAdapter';
import logger from './logger';

export const VERIFY = 'v.';
export const RESET = 'r.';
const VERIFY_MS = 24 * 60 * 60 * 1000;
const RESET_MS = 60 * 60 * 1000;
/** One mail a minute to an address, whoever asks and from wherever. */
export const PAUSE_SEC = 60;
const RESEND_SEC = 30 * 60;

export interface Account { _id: string; username: string; email?: string | null; emailPending?: string | null; emailVerified?: unknown; locale?: unknown }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
/** How a link is kept: its purpose, and a digest of it. */
export const kept = (token: string): string => token.slice(0, 2) + digest(token);
const newToken = (purpose: string): string => purpose + randomBytes(32).toString('hex');

export const isVerified = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 't';

/** A tidy address, or null when it cannot be one. */
export function tidyEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** The address that waits for its link; accounts of before `emailPending` have it in `email`. */
export const waitingEmail = (user: Account): string | null =>
  user.emailPending || (!isVerified(user.emailVerified) && user.email ? user.email : null);

async function tooSoon(purpose: string, email: string): Promise<boolean> {
  try { return !await cache.setIfAbsentAuthoritative(`email:pause:${purpose}${digest(email)}`, 1, PAUSE_SEC); } catch { return true; }
}

/** Works after the answer was given; what goes wrong is logged without the address. */
export function later(event: string, work: () => Promise<unknown>): void {
  void Promise.resolve().then(work).catch((err: unknown) => {
    logger.error({ err, event }, 'A mail about an account could not be sent');
  });
}

/**
 * Tells the owner, at the verified address, about a change that weakens or opens the account. Never waited for: the
 * change has been made, and a mail server that is away must not undo or delay it.
 */
export function noticeToOwner(user: unknown, kind: Parameters<typeof sendSecurityNotice>[0]): void {
  const { email, emailVerified, username, locale } = user as Account;
  if (email && isVerified(emailVerified)) later(`account.${kind}_notice_failed`, () => sendSecurityNotice(kind, email, username, locale));
}

/**
 * Take a new address and send its link. False when a link went there within the last minute: that one keeps working.
 * The answer is the same when the address is verified on another account.
 */
export async function beginVerification(user: Account, email: string): Promise<boolean> {
  if (await tooSoon(VERIFY, email)) return false;
  const token = newToken(VERIFY);
  await Users.update(user._id, { emailPending: email, emailToken: kept(token), emailTokenExp: Date.now() + VERIFY_MS });
  later('email.verification.send_failed', async () => {
    const owner = await Users.findByVerifiedEmail(email);
    if (owner && owner._id !== user._id) await sendSecurityNotice('address_taken', email, owner.username, owner.locale);
    else await sendVerificationEmail(email, token, user.username, user.locale);
  });
  return true;
}

/** Everything about a forgotten password happens after the answer, so its time says nothing about the address. */
export function beginReset(email: string): void {
  later('auth.password_reset_email_failed', async () => {
    const user = await Users.findByVerifiedEmail(email);
    if (!user || await tooSoon(RESET, email)) return;
    const token = newToken(RESET);
    await Users.update(user._id, { emailToken: kept(token), emailTokenExp: Date.now() + RESET_MS });
    await sendPasswordResetEmail(email, token, user.username, user.locale);
  });
}

/** For somebody who gave the right password and may not come in before the address is verified: lets them ask for the link again. */
export async function resendTicket(userId: string): Promise<string> {
  const ticket = randomBytes(32).toString('base64url');
  await cache.setAuthoritative(`email:resend:${digest(ticket)}`, userId, RESEND_SEC);
  return ticket;
}

export async function holderOf(ticket: unknown): Promise<string | null> {
  if (typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket)) return null;
  const userId = await cache.getAuthoritative<unknown>(`email:resend:${digest(ticket)}`);
  return typeof userId === 'string' ? userId : null;
}
