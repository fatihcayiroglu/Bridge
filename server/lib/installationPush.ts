// server/lib/installationPush.ts
//
// ════════════════════════════════════════════════════════════════════════════
// P4 — PUSH DELIVERY ENDS WITH THE SESSION
// ════════════════════════════════════════════════════════════════════════════
// Push targets (native device tokens, Web Push subscriptions) are not tied to a
// session. Before P4 nothing removed them on logout, logout-all or a password
// change: a signed-out phone — or one that was lost and "logged out
// everywhere" — kept showing the account's DM and mention previews.
//
// Logout: the client names the installation it is leaving (`push.nativeToken`,
// `push.webEndpoint`). Removal is scoped to the refresh session's OWN user, so
// a request cannot delete another account's targets. Logout-all and password
// change remove every target of the account; devices that stay signed in
// re-register on their next start.
import { Notifications } from '../db/repositories';
import logger from './logger';

const PUSH_ID_MAX = 4096;

export function logoutPushTargets(body: unknown): { nativeToken?: string; webEndpoint?: string } {
  const push = (body as { push?: unknown } | undefined)?.push;
  if (!push || typeof push !== 'object') return {};
  const { nativeToken, webEndpoint } = push as { nativeToken?: unknown; webEndpoint?: unknown };
  return {
    ...(typeof nativeToken === 'string' && nativeToken && nativeToken.length <= PUSH_ID_MAX ? { nativeToken } : {}),
    ...(typeof webEndpoint === 'string' && webEndpoint && webEndpoint.length <= PUSH_ID_MAX ? { webEndpoint } : {}),
  };
}

export async function endPushForInstallation(userId: string, targets: { nativeToken?: string; webEndpoint?: string }): Promise<void> {
  try {
    if (targets.nativeToken) await Notifications.removeNativeTokenForUser(userId, targets.nativeToken);
    if (targets.webEndpoint) await Notifications.removePushSubscriptionWhere({ userId, endpoint: targets.webEndpoint });
  } catch (err) {
    logger.error({ err, userId, event: 'auth.logout.push_cleanup_failed' }, 'Logout could not remove this installation\'s push target');
  }
}
