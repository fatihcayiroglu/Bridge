// client/js/core/marketplace/look-watch.ts — a theme that was stopped in the marketplace is taken off. Asked once after signing in,
// and only by whoever wears one.

import { BridgeRegistry } from '../bridge-registry.ts';
import { t } from '../i18n/index.ts';
import { createLogger } from '../logger.ts';
import { activeLook, restoreLook } from './look.ts';
import type { Install } from './packages.ts';

const log = createLogger('LookWatch');

export async function checkLook(): Promise<void> {
  const worn = activeLook();
  const apiFetch = BridgeRegistry.get<(url: string) => Promise<Response>>('apiFetch');
  if (!worn || !apiFetch) return;
  try {
    const answer = await apiFetch(`${(globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin}/api/marketplace/installs`);
    if (!answer.ok) return;
    const { installs } = await answer.json() as { installs: Install[] };
    const reason = installs.find((one) => one.packageId === worn.packageId)?.blocked;
    if (!reason) return; // Also when this account never installed it: the look belongs to the browser.
    restoreLook();
    document.dispatchEvent(new CustomEvent('bridge:look-changed'));
    void BridgeRegistry.call('toast', t('mkt_look_stopped', undefined, { reason }), 'error');
  } catch (cause) { log.warn('Look could not be checked', cause); }
}
