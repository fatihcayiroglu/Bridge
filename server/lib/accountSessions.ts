// The places where an account is signed in, one by one, and what recently happened to its security.
//
// A session is a refresh-token family (one sign-in). Access and media tokens carry its id (`sid`), and it is
// open only while the family has an unused refresh token: whatever removes the family (signing out, replay of a
// used token, a password change, ending it here) also ends every token made for it, at once and on every node.
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { Auth, Notifications } from '../db/repositories';
import logger from './logger';
import { disconnectLiveSession, tellLiveSessions } from './sessionRevocation';
import { TrustedSessions } from '../db/repositories/TrustedSessionRepository';
import * as captcha from './captcha';

export interface NewSession { sid: string; client: string | null }

const APPS: ReadonlyArray<[RegExp, string]> = [
  [/BridgeMobile|^Bridge\/\S+ CFNetwork\//, 'mobile'], [/BridgeDesktop/i, 'desktop'], [/Electron/i, 'desktop'], [/Edg\//, 'edge'], [/OPR\//, 'opera'], [/SamsungBrowser\//, 'samsung'],
  [/Firefox\/|FxiOS/, 'firefox'], [/Chrome\/|CriOS/, 'chrome'], [/Safari\//, 'safari'],
];
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/Android/i, 'android'], [/iPhone|iPad|\bios\b|^Bridge\/\S+ CFNetwork\//i, 'ios'], [/Windows/i, 'windows'],
  [/Mac OS X|macos/i, 'macos'], [/Linux|X11/i, 'linux'],
];

/**
 * What the owner recognises a session by, such as `firefox/linux` or `safari/ios/tablet`. Only these fixed words are kept: no
 * version, no address and nothing of the header itself.
 */
export function clientLabel(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string' || userAgent.length > 1024) return null;
  const app = APPS.find(([seen]) => seen.test(userAgent))?.[1];
  const system = SYSTEMS.find(([seen]) => seen.test(userAgent))?.[1];
  // An iPad that asks for desktop pages calls itself a Mac, and is then named one.
  const tablet = /iPad/.test(userAgent) || (system === 'android' && /Mozilla/.test(userAgent) && !/Mobile/.test(userAgent));
  return app || system ? `${app ?? 'other'}/${system ?? 'other'}${tablet ? '/tablet' : ''}` : null;
}

export function newSession(req: Pick<Request, 'headers'> | null | undefined): NewSession {
  return { sid: randomUUID(), client: clientLabel(req?.headers?.['user-agent']) };
}

export type ActivityKind = 'sign_in' | 'session_ended' | 'other_sessions_ended' | 'signed_out_everywhere'
  | 'password_changed' | 'password_removed' | 'two_factor_on' | 'two_factor_off' | 'backup_codes_new' | 'passkey_added' | 'passkey_removed'
  | 'recovery_email_changed' | 'sign_in_new' | 'token_reuse' | 'many_failed_sign_ins' | 'password_leaked' | 'device_paired'
  | 'session_trusted' | 'session_untrusted';

/** The change itself has succeeded by now, so a log that cannot be written must not undo it. */
export async function noteActivity(userId: string, kind: ActivityKind, client: string | null = null): Promise<void> {
  try {
    await Auth.insertActivity(userId, kind, client);
  } catch (err) {
    logger.error({ err, userId, kind, event: 'account.activity_not_noted' }, 'Security activity could not be noted');
  }
}

type SignedInRequest = Parameters<typeof captcha.checkSuspiciousLogin>[0];
type SignedInUser = NonNullable<Parameters<typeof captcha.checkSuspiciousLogin>[1]> & { _id: string };

/**
 * A finished sign-in, by whatever means. From a device or network this account was not used from lately it is noted as
 * such, told to the sessions that are open, and mailed to the verified address; the mail is not waited for. What is
 * recognised is a digest that expires (lib/captcha.ts), never kept with the event.
 */
export async function noteSignIn(req: SignedInRequest, user: SignedInUser, client: string | null): Promise<void> {
  let noted: Promise<void> | null = null;
  const note = (isNew: boolean): Promise<void> => noted ??= (async () => {
    await noteActivity(user._id, isNew ? 'sign_in_new' : 'sign_in', client);
    if (isNew) await tellLiveSessions(user._id, 'sign_in_new', client);
  })();
  await new Promise<void>((done) => {
    void (async () => captcha.checkSuspiciousLogin(req, user, async (isNew) => { await note(isNew); done(); }))()
      .catch(() => {
        // The advisory is non-blocking; its raw error may contain identity data.
        logger.warn({ event: 'auth.suspicious_login_check_failed' }, 'Suspicious-login advisory check failed');
      })
      .finally(() => { void note(false).catch(() => undefined).then(done); });
  });
}

/** The very first session of an account: this place is known from now on, and there is nobody to warn. */
export async function noteFirstSignIn(req: SignedInRequest, userId: string, client: string | null): Promise<void> {
  void (async () => captcha.checkSuspiciousLogin(req, { _id: userId }))().catch(() => undefined);
  await noteActivity(userId, 'sign_in', client);
}

/** Something the owner should look at. Not mailed: anybody could then fill their mailbox. */
export async function noteWarning(userId: string, kind: 'token_reuse' | 'many_failed_sign_ins' | 'password_leaked' | 'device_paired' | 'session_trusted', client: string | null = null): Promise<void> {
  await noteActivity(userId, kind, client);
  await tellLiveSessions(userId, kind, client);
}

/** End one session of this account. False when there is none (any more). */
export async function endSession(userId: string, sid: string, reason: string): Promise<boolean> {
  if (!await Auth.endSession(userId, sid)) return false;
  // A device marked as the owner's goes with its session (migration 145).
  await TrustedSessions.forget(userId, sid).catch((err: unknown) => {
    logger.error({ err, userId, event: 'auth.session.trust_cleanup_failed' }, 'The mark of an ended session was left; it is shown nowhere');
  });
  try {
    await Notifications.removePushTargetsOfSession(userId, sid);
  } catch (err) {
    logger.error({ err, userId, event: 'auth.session.push_cleanup_failed' }, 'An ended session may still receive pushes');
  }
  await disconnectLiveSession(sid, reason);
  return true;
}

/** Every session but the one that asks. How many there were. */
export async function endOtherSessions(userId: string, keep: string | undefined, reason: string): Promise<number> {
  let ended = 0;
  for (const other of await Auth.listSessions(userId)) {
    if (other.id !== keep && await endSession(userId, other.id, reason)) ended += 1;
  }
  return ended;
}
