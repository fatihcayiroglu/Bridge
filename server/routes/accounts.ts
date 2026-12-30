// server/routes/accounts.ts — several accounts in one browser; the rules are in lib/waitingAccounts.ts. Everything here goes by
// the httpOnly cookies alone: no page ever holds what would open an account that is not in use.
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { noteWarning } from '../lib/accountSessions';
import { clearRefreshCookie, setRefreshCookie, tokenIn, waitingCookie } from '../lib/authCookies';
import { logoutPushTargets } from '../lib/installationPush';
import { clearMediaCookie, setMediaCookie } from '../lib/mediaCookie';
import { sanitizeOwnUser } from '../lib/userUtils';
import { accountInUse, endWaitingSession, letWait, MAX_ACCOUNTS, waitingAccounts } from '../lib/waitingAccounts';
import { makeToken, rotateRefreshToken, type UserLike } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';

const router = express.Router();
type Handler = (req: Request, res: Response) => Promise<unknown>;
const careful = (work: Handler) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  try { await work(req, res); } catch (err) { next(err); }
};
const named = (req: Request): string | null => {
  const account: unknown = (req.body as { account?: unknown } | undefined)?.account;
  return typeof account === 'string' && account.length > 0 && account.length <= 256 ? account : null;
};
/** Enough to recognise an account by, and no more. */
const shown = (user: UserLike, active: boolean) => {
  const { username, displayName, avatar, avatarColor } = user as unknown as Record<string, unknown>;
  return { id: user._id, username, displayName: displayName ?? null, avatar: avatar ?? null, avatarColor: avatarColor ?? null, active };
};

/**
 * @openapi
 * /refresh/accounts:
 *   post:
 *     tags: [Auth]
 *     summary: The accounts that are signed in in this browser, the one in use first
 *     security: []
 *     responses:
 *       200: { description: "{ accounts: [{ id, username, displayName, avatar, avatarColor, active }], most }" }
 */
router.post('/accounts', limits.refresh(), careful(async (req, res) => {
  const inUse = await accountInUse(req);
  const waiting = await waitingAccounts(req, res, inUse?.user._id ?? null);
  res.json({ accounts: [...(inUse ? [shown(inUse.user, true)] : []), ...waiting.map((user) => shown(user, false))], most: MAX_ACCOUNTS });
}));

/**
 * @openapi
 * /refresh/park:
 *   post:
 *     tags: [Auth]
 *     summary: The account in use waits, so that another one can sign in; `push` names the notifications of this browser that end
 *     security: []
 *     responses:
 *       200: { description: Nobody is in use now }
 *       409: { description: TOO_MANY_ACCOUNTS }
 */
router.post('/park', limits.refresh(), careful(async (req, res) => {
  const inUse = await accountInUse(req);
  if (inUse) {
    if ((await waitingAccounts(req, res, inUse.user._id)).length + 1 >= MAX_ACCOUNTS) {
      return res.status(409).json({ error: `No more than ${MAX_ACCOUNTS} accounts`, code: 'TOO_MANY_ACCOUNTS', most: MAX_ACCOUNTS });
    }
    await letWait(req, res, inUse, logoutPushTargets(req.body));
  }
  clearRefreshCookie(res);
  clearMediaCookie(res);
  return res.json({ ok: true });
}));

/**
 * @openapi
 * /refresh/switch:
 *   post:
 *     tags: [Auth]
 *     summary: Use another account that is signed in here; the one in use waits. Needs no password, and gives no proof for protected actions
 *     security: []
 *     responses:
 *       200: { description: "{ token, user }" }
 *       401: { description: "ACCOUNT_SIGN_IN_AGAIN: its session was ended; the account in use stays" }
 *       404: { description: "ACCOUNT_NOT_HERE" }
 */
router.post('/switch', limits.refresh(), careful(async (req, res) => {
  const account = named(req);
  if (!account) return res.status(400).json({ error: 'account required' });
  const inUse = await accountInUse(req);
  const already = inUse?.user._id === account;
  const place = waitingCookie(account);
  const token = already ? inUse.token : tokenIn(req, place);
  if (!token) return res.status(404).json({ error: 'This account is not signed in here', code: 'ACCOUNT_NOT_HERE' });

  const result = await rotateRefreshToken(token);
  if (!result || 'error' in result || result.user._id !== account) {
    if (result && 'error' in result && result.userId) await noteWarning(result.userId, 'token_reuse', result.client);
    if (!already) clearRefreshCookie(res, place);
    return res.status(401).json({ error: 'Sign in to this account again', code: 'ACCOUNT_SIGN_IN_AGAIN' });
  }
  if (!already) {
    if (inUse) await letWait(req, res, inUse, logoutPushTargets(req.body));
    clearRefreshCookie(res, place);
  }
  setRefreshCookie(res, result.newToken);
  setMediaCookie(res, result.user, result.sid);
  return res.json({ token: makeToken(result.user, result.sid), user: sanitizeOwnUser(result.user) });
}));

/**
 * @openapi
 * /refresh/forget:
 *   post:
 *     tags: [Auth]
 *     summary: Sign a waiting account out of this browser
 *     security: []
 *     responses:
 *       200: { description: Said also when it was not signed in here }
 */
router.post('/forget', limits.refresh(), careful(async (req, res) => {
  const account = named(req);
  if (!account) return res.status(400).json({ error: 'account required' });
  await endWaitingSession(req, res, account, logoutPushTargets(req.body));
  return res.json({ ok: true });
}));

export default router;
