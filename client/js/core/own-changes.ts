// One's own name and choice of presence as the server has them: sent to every device of the person when one of them changes
// something, and to each new connection, so that a device that was away catches up.

import { getCurrentUser } from './state';
import { updateUserPanel } from './auth-compat.ts';

const TEXTS = ['displayName', 'status', 'statusText', 'statusEmoji'] as const;
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

export function applyOwnChange(payload: unknown): void {
  const user = getCurrentUser() as Record<string, unknown> | null;
  if (!user || !payload || typeof payload !== 'object') return;
  const sent = payload as Record<string, unknown>;
  for (const key of TEXTS) if (typeof sent[key] === 'string') user[key] = sent[key];
  if (STATUSES.includes(sent.presenceStatus as string)) user.presenceStatus = sent.presenceStatus;
  if (sent.presenceVisibility === 'visible' || sent.presenceVisibility === 'hidden') user.presenceVisibility = sent.presenceVisibility;
  // D10-22-15/16: what one is open to, and when the status goes (null keeps it).
  if (typeof sent.intent === 'string') user.intent = sent.intent;
  if (sent.statusExpiresAt === null || typeof sent.statusExpiresAt === 'number') user.statusExpiresAt = sent.statusExpiresAt;
  updateUserPanel(user as Parameters<typeof updateUserPanel>[0]);
  document.dispatchEvent(new CustomEvent('bridge:me-changed'));
}
