// The places where an account is signed in, one by one, and what recently happened to its security.
//
// A session is a refresh-token family (one sign-in). Access and media tokens carry its id (`sid`), and it is
// open only while the family has an unused refresh token: whatever removes the family (signing out, replay of a
// used token, a password change, ending it here) also ends every token made for it, at once and on every node.
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { Auth, Notifications } from '../db/repositories';
import logger from './logger';
import { disconnectLiveSession } from './sessionRevocation';

export interface NewSession { sid: string; client: string | null }

const APPS: ReadonlyArray<[RegExp, string]> = [
  [/BridgeDesktop/i, 'desktop'], [/Electron/i, 'desktop'], [/Edg\//, 'edge'], [/OPR\//, 'opera'],
  [/Firefox\/|FxiOS/, 'firefox'], [/Chrome\/|CriOS/, 'chrome'], [/Safari\//, 'safari'],
];
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/Android/i, 'android'], [/iPhone|iPad|\bios\b/i, 'ios'], [/Windows/i, 'windows'],
  [/Mac OS X|macos/i, 'macos'], [/Linux|X11/i, 'linux'],
];

/**
 * What the owner recognises a session by, such as `firefox/linux`. Only these fixed words are kept: no
 * version, no address and nothing of the header itself.
 */
export function clientLabel(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string' || userAgent.length > 1024) return null;
  const app = APPS.find(([seen]) => seen.test(userAgent))?.[1];
  const system = SYSTEMS.find(([seen]) => seen.test(userAgent))?.[1];
  return app || system ? `${app ?? 'other'}/${system ?? 'other'}` : null;
}

export function newSession(req: Pick<Request, 'headers'> | null | undefined): NewSession {
  return { sid: randomUUID(), client: clientLabel(req?.headers?.['user-agent']) };
}

export type ActivityKind = 'sign_in' | 'session_ended' | 'other_sessions_ended' | 'signed_out_everywhere'
  | 'password_changed' | 'two_factor_on' | 'two_factor_off' | 'backup_codes_new' | 'passkey_added' | 'passkey_removed';

/** The change itself has succeeded by now, so a log that cannot be written must not undo it. */
export async function noteActivity(userId: string, kind: ActivityKind, client: string | null = null): Promise<void> {
  try {
    await Auth.insertActivity(userId, kind, client);
  } catch (err) {
    logger.error({ err, userId, kind, event: 'account.activity_not_noted' }, 'Security activity could not be noted');
  }
}

/** End one session of this account. False when there is none (any more). */
export async function endSession(userId: string, sid: string, reason: string): Promise<boolean> {
  if (!await Auth.endSession(userId, sid)) return false;
  try {
    await Notifications.removePushTargetsOfSession(userId, sid);
  } catch (err) {
    logger.error({ err, userId, event: 'auth.session.push_cleanup_failed' }, 'An ended session may still receive pushes');
  }
  await disconnectLiveSession(sid, reason);
  return true;
}
