import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { applyTranslations, initI18nDom, stopI18nDom } from '../js/core/i18n-dom.ts';

afterEach(() => {
  stopI18nDom();
  vi.restoreAllMocks();
  vi.resetModules();
  document.body.innerHTML = '';
});

describe('admin-launcher lazy owner and error recovery', () => {
  it('closes safely when never opened, opens lazily on demand, and recovers from load failures', async () => {
    const openMock = vi.fn();
    const closeMock = vi.fn();
    const toastMock = vi.fn();
    BridgeRegistry.register('toast', toastMock);

    vi.doMock('../js/admin/admin-svelte.ts', () => ({
      openAdminDashboard: openMock,
      closeAdminDashboard: closeMock,
    }));

    const launcher = await import('../js/admin/admin-launcher.ts');
    await launcher.closeAdminDashboard();
    expect(closeMock).not.toHaveBeenCalled();

    await launcher.openAdminDashboard();
    expect(openMock).toHaveBeenCalledTimes(1);

    await launcher.closeAdminDashboard();
    expect(closeMock).toHaveBeenCalledTimes(1);

    vi.resetModules();
    const freshRegistry = (await import('../js/core/bridge-registry.ts')).BridgeRegistry;
    freshRegistry.register('toast', toastMock);
    vi.doMock('../js/admin/admin-svelte.ts', () => {
      throw new Error('chunk-load-failed');
    });
    const failingLauncher = await import('../js/admin/admin-launcher.ts');
    await failingLauncher.openAdminDashboard();
    expect(toastMock).toHaveBeenCalledWith(expect.any(String), 'error');
  });
});

describe('i18n-dom missing and empty key guards', () => {
  it('translates known keys and preserves original text/attributes for empty or untranslated keys', () => {
    const div = document.createElement('div');
    div.innerHTML = `
      <span data-i18n="">Keep Empty</span>
      <span data-i18n="definitely_nonexistent_i18n_key_xyz">Keep Missing</span>
      <span data-i18n="adm_infra_tab">Fallback</span>
      <input data-i18n-placeholder="" placeholder="Keep Empty Placeholder" />
      <input data-i18n-placeholder="definitely_nonexistent_i18n_key_xyz" placeholder="Keep Missing Placeholder" />
      <input data-i18n-placeholder="adm_infra_tab" placeholder="Fallback Placeholder" />
    `;
    document.body.appendChild(div);

    const count = applyTranslations(div);
    expect(count).toBeGreaterThanOrEqual(6);
    expect(div.querySelector('span[data-i18n=""]')?.textContent).toBe('Keep Empty');
    expect(div.querySelector('span[data-i18n="definitely_nonexistent_i18n_key_xyz"]')?.textContent).toBe('Keep Missing');
    expect(div.querySelector('span[data-i18n="adm_infra_tab"]')?.textContent).not.toBe('Fallback');
    expect(div.querySelector('input[data-i18n-placeholder=""]')?.getAttribute('placeholder')).toBe('Keep Empty Placeholder');
    expect(div.querySelector('input[data-i18n-placeholder="definitely_nonexistent_i18n_key_xyz"]')?.getAttribute('placeholder')).toBe('Keep Missing Placeholder');
    expect(div.querySelector('input[data-i18n-placeholder="adm_infra_tab"]')?.getAttribute('placeholder')).not.toBe('Fallback Placeholder');

    initI18nDom();
    initI18nDom();
    stopI18nDom();
  });
});
