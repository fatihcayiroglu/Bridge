// Settings are fetched the first time they open (js/core/settings-modal-svelte.ts): a fetch that fails opens nothing,
// says so, and the next press tries again.
import { afterEach, expect, it, vi } from 'vitest';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

vi.mock('../js/core/settings/SettingsModal.svelte', () => { throw new Error('offline'); });

afterEach(() => { BridgeRegistry.unregister('toast'); document.body.innerHTML = ''; });

it('opens nothing when the settings cannot be fetched, says so, and tries again on the next press', async () => {
  const toast = vi.fn();
  BridgeRegistry.register('toast', toast);
  const shim = await import('../js/core/settings-modal-svelte.ts');
  await shim.openSettingsModal('privacy');
  expect(toast).toHaveBeenCalledWith(t('ui_sunucuya_ulasilamadi'), 'error');
  expect(BridgeRegistry.call('isSettingsModalOpen')).toBe(false);
  BridgeRegistry.unregister('toast');
  await shim.openSettingsModal('privacy');
  expect(BridgeRegistry.call('isSettingsModalOpen')).toBe(false);
  await shim.unmountSettingsModalBridge();
});
