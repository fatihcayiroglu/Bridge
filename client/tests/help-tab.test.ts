// client/tests/help-tab.test.ts — help inside the app (directive 44).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync } from 'svelte';
import HelpTab from '../js/core/settings/tabs/HelpTab.svelte';
import { SETTINGS_PAGES } from '../js/core/settings/stores/settingsStore';

let instance: ReturnType<typeof mount> | null = null;
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

describe('HelpTab', () => {
  it('is a settings page with questions, account recovery steps and troubleshooting', () => {
    expect(SETTINGS_PAGES).toContain('help');
    const store = { setTab: vi.fn() };
    instance = mount(HelpTab, { target: document.body, props: { store: store as never } });
    flushSync();
    expect(document.querySelectorAll('.help-item').length).toBeGreaterThanOrEqual(7);
    expect(document.querySelectorAll('.help-steps li')).toHaveLength(5);
    expect(document.querySelectorAll('.help-troubles dt').length).toBeGreaterThanOrEqual(6);
    // Recovery never asks for a password or a code.
    expect(document.body.textContent).toMatch(/şifrenizi ya da bir giriş kodunu asla istemez/);
  });

  it('sends the person to the feedback form when they are still stuck', () => {
    const store = { setTab: vi.fn() };
    instance = mount(HelpTab, { target: document.body, props: { store: store as never } });
    flushSync();
    document.querySelector<HTMLButtonElement>('.help-tab .btn-primary')!.click();
    expect(store.setTab).toHaveBeenCalledWith('privacy');
  });
});
