// Settings › Notifications in the browser: Web Push on and off, its test, every reason it says, and the attention
// settings of this device. The native card has tests/p4-native-push-settings.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';

const push = vi.hoisted(() => ({
  getWebPushState: vi.fn(), enableWebPush: vi.fn(), disableWebPush: vi.fn(), sendTestWebPush: vi.fn(),
}));
vi.mock('../js/core/notifications/web-push-client.ts', () => push);
const policy = vi.hoisted(() => ({
  loadNotificationDevicePolicy: vi.fn(() => ({ dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '07:00' })),
  saveNotificationDevicePolicy: vi.fn(async () => undefined),
  syncNotificationDevicePolicy: vi.fn(async () => ({ dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '07:00' })),
  isQuietHoursActive: vi.fn(() => false),
}));
vi.mock('../js/core/notifications/notification-device-policy.ts', () => policy);

import NotificationsTab from '../js/core/settings/tabs/NotificationsTab.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

const state = (over: Record<string, unknown> = {}) => ({ supported: true, configured: true, subscribed: false, permission: 'default', ...over });
const toggle = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Web Push"]')!;
const testButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('markup_test_bildirimi_gonder_53619cf', 'Test bildirimi gönder'));
const said = () => [document.querySelector('[role="alert"]')?.textContent, document.querySelector('[role="status"]')?.textContent];

beforeEach(() => {
  for (const fn of Object.values(push)) fn.mockReset();
  push.getWebPushState.mockResolvedValue(state());
  policy.saveNotificationDevicePolicy.mockClear();
  BridgeRegistry.register('apiFetch', vi.fn());
});
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); });

const open = async (): Promise<void> => {
  render(NotificationsTab, { props: { store: {} as never } });
  await waitFor(() => expect(push.getWebPushState).toHaveBeenCalled());
  await waitFor(() => expect(testButton()).toBeTruthy());
};

describe('Web Push', () => {
  it('cannot be had without a way to ask the server', async () => {
    BridgeRegistry.unregister('apiFetch');
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(said()[0]).toBe(t('ui_bildirim_ayarlari_su_anda_kullanilamiyor', 'Bildirim ayarları şu anda kullanılamıyor.')));
    expect(toggle().disabled).toBe(true);
  });

  it('says why it cannot be turned on: no server key, or no permission', async () => {
    push.getWebPushState.mockResolvedValue(state({ configured: false }));
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(document.body.textContent).toContain(t('push_vapid_required')));
    cleanup();
    push.getWebPushState.mockResolvedValue(state({ permission: 'denied' }));
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(document.querySelector('.field-note.warning')?.textContent).toBe(t('push_permission_denied')));
  });

  it('is turned on and off, and the test is sent only while it is on', async () => {
    await open();
    expect(testButton()!.disabled).toBe(true);
    push.enableWebPush.mockResolvedValueOnce({ ok: true });
    push.getWebPushState.mockResolvedValue(state({ subscribed: true }));
    await fireEvent.click(toggle());
    await waitFor(() => expect(said()[1]).toBe(t('ui_web_push_bildirimleri_bu_cihazda_etkin', 'Web Push bildirimleri bu cihazda etkin.')));
    expect(toggle().getAttribute('aria-checked')).toBe('true');

    push.sendTestWebPush.mockResolvedValueOnce({ ok: true });
    await fireEvent.click(testButton()!);
    await waitFor(() => expect(said()[1]).toBe(t('ui_test_bildirimi_gonderildi', 'Test bildirimi gönderildi.')));
    push.sendTestWebPush.mockResolvedValueOnce({ ok: false, reason: 'server_unavailable' });
    await fireEvent.click(testButton()!);
    await waitFor(() => expect(said()[0]).toBe(t('push_server_unavailable', 'Bildirim tercihi sunucuyla eşitlenemedi.')));

    // Off on the server, but the old subscription in the browser stays for a while: said so.
    push.disableWebPush.mockResolvedValueOnce({ ok: true, reason: 'unsubscribe_failed' });
    push.getWebPushState.mockResolvedValue(state());
    await fireEvent.click(toggle());
    await waitFor(() => expect(said()[1]).toBe(t('push_unsubscribe_failed', 'Sunucu bildirimi kapattı; tarayıcıdaki eski abonelik daha sonra temizlenecek.')));
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('says every refusal in its own words, and a refusal without a reason too', async () => {
    await open();
    for (const reason of ['unsupported', 'permission_denied', 'not_configured', 'service_worker_unavailable', 'subscribe_failed']) {
      push.enableWebPush.mockResolvedValueOnce({ ok: false, reason });
      await fireEvent.click(toggle());
      await waitFor(() => expect(said()[0]).toBeTruthy());
      expect(said()[0]).not.toBe(t('ui_bildirim_ayari_degistirilemedi', 'Bildirim ayarı değiştirilemedi.'));
      await waitFor(() => expect(toggle().disabled).toBe(false));
    }
    push.enableWebPush.mockResolvedValueOnce({ ok: false });
    await fireEvent.click(toggle());
    await waitFor(() => expect(said()[0]).toBe(t('ui_bildirim_ayari_degistirilemedi', 'Bildirim ayarı değiştirilemedi.')));
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });
});

describe('the attention of this device', () => {
  it('is quiet altogether, or at hours that are chosen', async () => {
    await open();
    const dnd = document.querySelector<HTMLButtonElement>(`button[aria-label="${t('dnd_title')}"]`)!;
    await fireEvent.click(dnd);
    await waitFor(() => expect(policy.saveNotificationDevicePolicy).toHaveBeenLastCalledWith(expect.objectContaining({ dnd: true })));
    expect(document.querySelector(`button[aria-label="${t('dnd_title')}"]`)!.getAttribute('aria-checked')).toBe('true');

    const quiet = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Sessiz Saatler"]')!;
    await fireEvent.click(quiet);
    await waitFor(() => expect(document.querySelectorAll('input[type="time"]')).toHaveLength(2));
    expect(document.body.textContent).toContain(t('surface_sessiz_saatler_su_anda_etkin_degil_da4ac4'));
    const [start, end] = [...document.querySelectorAll<HTMLInputElement>('input[type="time"]')];
    await fireEvent.change(start!, { target: { value: '23:00' } });
    await fireEvent.change(end!, { target: { value: '06:30' } });
    expect(policy.saveNotificationDevicePolicy).toHaveBeenLastCalledWith(expect.objectContaining({ quietEnabled: true, quietStart: '23:00', quietEnd: '06:30' }));
    policy.isQuietHoursActive.mockReturnValue(true);
    await fireEvent.click(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Sessiz Saatler"]')!);
    await fireEvent.click(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Sessiz Saatler"]')!);
    await waitFor(() => expect(document.body.textContent).toContain(t('surface_sessiz_saatler_su_anda_etkin_115bea')));
  });
});
