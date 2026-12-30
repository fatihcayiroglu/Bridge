// server/lib/waitingAccounts.ts
//
// Several accounts in one browser. One is in use; each of the others waits with its own session in a cookie of its own that no
// script can read. Nothing is shared between them: changing the account means another refresh token, another access token and
// another media cookie, and proofs for protected actions do not come along. This is no second way to sign in: an account gets
// here only from a finished sign-in, and its session is renewed, ended and seen in the lists like every other.
import type { Request, Response } from 'express';
import { refreshSessionOf, revokeRefreshSession } from '../middleware/auth';
import { clearRefreshCookie, setRefreshCookie, tokenIn, waitingCookie, waitingCookies } from './authCookies';
import { endPushForInstallation } from './installationPush';

/** The one in use included. */
export const MAX_ACCOUNTS = 5;
type Targets = Parameters<typeof endPushForInstallation>[1];
type Session = NonNullable<Awaited<ReturnType<typeof refreshSessionOf>>>;

/** The account in use, if its session is still open. */
export async function accountInUse(req: Request): Promise<(Session & { token: string }) | null> {
  const token = tokenIn(req);
  const session = token && await refreshSessionOf(token);
  return token && session ? { ...session, token } : null;
}

/** The accounts that wait. Sessions that were ended elsewhere, and a second one of the account in use, are cleared away. */
export async function waitingAccounts(req: Request, res: Response, inUse: string | null): Promise<Session['user'][]> {
  const found: Session['user'][] = [];
  for (const name of waitingCookies(req)) {
    const token = tokenIn(req, name)!;
    const session = await refreshSessionOf(token);
    if (session && session.user._id !== inUse && waitingCookie(session.user._id) === name) { found.push(session.user); continue; }
    if (session) await revokeRefreshSession(token);
    clearRefreshCookie(res, name);
  }
  return found;
}

/** The account in use goes to its place. Notifications of it end here: they would be read by whoever uses the next one. */
export async function letWait(req: Request, res: Response, account: NonNullable<Awaited<ReturnType<typeof accountInUse>>>, push: Targets): Promise<void> {
  const name = waitingCookie(account.user._id);
  const before = tokenIn(req, name);
  if (before && before !== account.token) await revokeRefreshSession(before);
  setRefreshCookie(res, account.token, name);
  await endPushForInstallation(account.user._id, push);
}

/** Signs a waiting account out of this browser. */
export async function endWaitingSession(req: Request, res: Response, userId: string, push: Targets): Promise<void> {
  const name = waitingCookie(userId);
  const token = tokenIn(req, name);
  if (!token) return;
  const owner = await revokeRefreshSession(token);
  if (owner) await endPushForInstallation(owner, push);
  clearRefreshCookie(res, name);
}
