<!-- client/js/core/settings/tabs/NotificationsTab.svelte -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import type { SettingsStore } from '../stores/settingsStore';
  import {
    disableWebPush, enableWebPush, getWebPushState, sendTestWebPush,
    type ApiFetch, type WebPushReason,
  } from '../../notifications/web-push-client.ts';
  import {
    loadNotificationDevicePolicy, saveNotificationDevicePolicy,
    syncNotificationDevicePolicy, isQuietHoursActive,
    type NotificationDevicePolicy,
  } from '../../notifications/notification-device-policy.ts';

  import { loadCuePrefs, saveCuePrefs, type CuePrefs } from '../../cues/cue-policy.ts';
  import { CUE_KINDS, type CueKind } from '../../cues/cue-tones.ts';
  import WellbeingPart from './WellbeingPart.svelte';
  import IncidentSubscription from '../../status/IncidentSubscription.svelte';

  let { store: _store }: { store: SettingsStore } = $props();

  // ── Sounds of this device (core/cues) ─────────────────────────────────────
  let cues = $state<CuePrefs>(loadCuePrefs());
  const canVibrate = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
  const cueNames: Record<CueKind, () => string> = {
    message: () => t('cue_kind_message', 'Direct messages'),
    mention: () => t('cue_kind_mention', 'Mentions and replies'),
    call: () => t('cue_kind_call', 'Incoming calls'),
    connectLost: () => t('cue_kind_connect_lost', 'Connection lost'),
    connectBack: () => t('cue_kind_connect_back', 'Connection back'),
    voiceJoin: () => t('cue_kind_voice_join', 'Someone joins the voice channel'),
    voiceLeave: () => t('cue_kind_voice_leave', 'Someone leaves the voice channel'),
  };
  function keepCues(next: CuePrefs): void { cues = saveCuePrefs(next); }
  function setCueSound(kind: CueKind, on: boolean): void { keepCues({ ...cues, sound: { ...cues.sound, [kind]: on } }); }
  function setCueFlag(flag: 'channelMessages' | 'show' | 'announce' | 'vibrate', on: boolean): void { keepCues({ ...cues, [flag]: on }); }
  function sampleCue(kind: CueKind): void {
    if (BridgeRegistry.has('cueSample')) BridgeRegistry.call('cueSample', kind, cues.volume);
  }

  let pushSupported = $state(false);
  let pushConfigured = $state(false);
  let pushEnabled = $state(false);
  let pushPermission = $state<NotificationPermission | 'unsupported'>('unsupported');
  let pushBusy = $state(false);
  let pushStatus = $state('');
  let pushError = $state('');
  let policy = $state<NotificationDevicePolicy>(loadNotificationDevicePolicy());

  // ── P4 — NATIVE (CAPACITOR) PUSH ──────────────────────────────────────────
  // In the Android/iOS app the WebView has no Web Push, so this tab showed "unsupported" and
  // offered NO way to turn notifications on; the only other entry point (a template banner) was
  // never shown. The native bridge exposes `window.bridgePush`; the OS permission is the source
  // of truth and is re-read when the user comes back from the phone's Settings.
  type NativePushState = 'granted' | 'denied' | 'prompt' | 'unknown' | 'unavailable';
  interface NativePushApi { status(): Promise<NativePushState>; enable(): Promise<boolean> }
  const nativePush = (globalThis as { bridgePush?: NativePushApi }).bridgePush ?? null;
  let nativeState = $state<NativePushState | null>(null);

  async function refreshNativePush(): Promise<void> {
    if (!nativePush) return;
    try { nativeState = await nativePush.status(); } catch { nativeState = 'unknown'; }
  }

  async function enableNativePush(): Promise<void> {
    if (!nativePush || pushBusy) return;
    pushBusy = true;
    pushError = '';
    pushStatus = '';
    let ok = false;
    try { ok = await nativePush.enable(); } catch { ok = false; }
    await refreshNativePush();
    if (ok) pushStatus = t('ntf_native_on', 'Bu cihazda bildirimler açık.');
    else if (nativeState === 'denied') pushError = t('ntf_native_denied', 'Bildirimlere izin verilmedi.');
    else if (nativeState === 'unavailable') pushError = t('ntf_native_unavailable', 'Bu derlemede anlık bildirim yok.');
    else pushError = t('ntf_native_failed', 'Bildirimler açılamadı. Tekrar dene.');
    pushBusy = false;
  }

  function onAppState(event: Event): void {
    if ((event as CustomEvent<{ active?: boolean }>).detail?.active) void refreshNativePush();
  }

  function api(): ApiFetch | null {
    return BridgeRegistry.get<ApiFetch>('apiFetch') ?? null;
  }

  function reasonText(reason?: WebPushReason): string {
    const messages: Record<WebPushReason, string> = {
      unsupported: t('push_unsupported', 'Bu tarayıcı Web Push bildirimlerini desteklemiyor.'),
      permission_denied: t('push_permission_denied', 'Bildirim izni reddedildi. Tarayıcı site ayarlarından izin verebilirsiniz.'),
      not_configured: t('push_not_configured', 'Bu Bridge sunucusunda Web Push henüz yapılandırılmamış.'),
      service_worker_unavailable: t('push_service_worker_unavailable', 'Bridge bildirim hizmeti başlatılamadı.'),
      server_unavailable: t('push_server_unavailable', 'Bildirim tercihi sunucuyla eşitlenemedi.'),
      subscribe_failed: t('push_subscribe_failed', 'Tarayıcı bildirim aboneliği oluşturulamadı.'),
      unsubscribe_failed: t('push_unsubscribe_failed', 'Sunucu bildirimi kapattı; tarayıcıdaki eski abonelik daha sonra temizlenecek.'),
    };
    return reason ? messages[reason] : t("ui_bildirim_ayari_degistirilemedi", "Bildirim ayarı değiştirilemedi.");
  }

  async function refreshPushState(): Promise<void> {
    const fetcher = api();
    if (!fetcher) {
      pushError = t("ui_bildirim_ayarlari_su_anda_kullanilamiyor", "Bildirim ayarları şu anda kullanılamıyor.");
      return;
    }
    const state = await getWebPushState(fetcher);
    pushSupported = state.supported;
    pushConfigured = state.configured;
    pushEnabled = state.subscribed;
    pushPermission = state.permission;
  }

  /** Kontrolün DEVRE DIŞI olduğu koşullar — işaretleme ile tek kaynaktan. */
  const pushBlocked = $derived(!pushSupported || !pushConfigured || pushPermission === 'denied');

  async function togglePush(): Promise<void> {
    const fetcher = api();
    // FAIL-CLOSED: engel koşulu yalnızca `disabled` özniteliğiyle korunuyordu.
    // Tarayıcı devre dışı bir düğmenin tıklamasını bastırır, ama işleyiciye
    // ulaşan HER yol (programatik çağrı, gelecekteki bir klavye kısayolu, ya
    // da testlerdeki doğrudan olay gönderimi) abonelik denemesi başlatabilirdi.
    // Koşul burada da uygulanır.
    if (!fetcher || pushBusy || pushBlocked) return;
    pushBusy = true;
    pushError = '';
    pushStatus = '';
    const desired = !pushEnabled;
    const result = desired ? await enableWebPush(fetcher) : await disableWebPush(fetcher);
    if (!result.ok) pushError = reasonText(result.reason);
    else {
      pushEnabled = desired;
      pushStatus = desired ? t("ui_web_push_bildirimleri_bu_cihazda_etkin", "Web Push bildirimleri bu cihazda etkin.") : t("ui_web_push_bildirimleri_bu_cihazda_kapali", "Web Push bildirimleri bu cihazda kapalı.");
      if (result.reason) pushStatus = reasonText(result.reason);
    }
    await refreshPushState();
    pushBusy = false;
  }

  async function testPush(): Promise<void> {
    const fetcher = api();
    if (!fetcher || pushBusy || !pushEnabled) return;
    pushBusy = true;
    pushError = '';
    pushStatus = '';
    const result = await sendTestWebPush(fetcher);
    if (result.ok) pushStatus = t("ui_test_bildirimi_gonderildi", "Test bildirimi gönderildi.");
    else pushError = reasonText(result.reason);
    pushBusy = false;
  }

  async function persistPolicy(next: NotificationDevicePolicy): Promise<void> {
    policy = next;
    await saveNotificationDevicePolicy(next);
  }

  function setDnd(enabled: boolean): void {
    void persistPolicy({ ...policy, dnd: enabled });
  }

  function setQuietEnabled(enabled: boolean): void {
    void persistPolicy({ ...policy, quietEnabled: enabled });
  }

  function setQuietTime(field: 'quietStart' | 'quietEnd', value: string): void {
    void persistPolicy({ ...policy, [field]: value });
  }

  onMount(() => {
    if (nativePush) void refreshNativePush();
    else void refreshPushState();
    void syncNotificationDevicePolicy().then(value => { policy = value; });
    window.addEventListener('bridge:appstate', onAppState);
    return () => window.removeEventListener('bridge:appstate', onAppState);
  });
</script>

<section aria-labelledby="notifications-heading">
  <h2 id="notifications-heading" class="section-title">{t('notifications')}</h2>

  {#if nativePush}
  <div class="settings-card" aria-labelledby="native-push-title" data-testid="native-push-card">
    <div class="toggle-row">
      <div class="toggle-info">
        <span id="native-push-title" class="toggle-title">{t('ntf_native_title', 'Anlık bildirimler (bu cihaz)')}</span>
        <span class="toggle-desc">{t('ntf_native_desc', 'Bridge kapalıyken veya arka plandayken bu telefona bildirim gönder')}</span>
      </div>
      {#if nativeState === 'prompt' || nativeState === 'unknown'}
        <button class="secondary-btn" type="button" disabled={pushBusy} onclick={() => void enableNativePush()} data-testid="native-push-enable">
          {t('ntf_native_enable', 'Bildirimleri aç')}
        </button>
      {/if}
    </div>
    {#if nativeState === 'granted'}
      <p class="field-note" data-testid="native-push-state">{t('ntf_native_on', 'Bu cihazda bildirimler açık.')}</p>
    {:else if nativeState === 'denied'}
      <p class="field-note warning" data-testid="native-push-state">{t('ntf_native_denied', 'Bildirimlere izin verilmedi.')}</p>
    {:else if nativeState === 'unavailable'}
      <p class="field-note warning" data-testid="native-push-state">{t('ntf_native_unavailable', 'Bu derlemede anlık bildirim yok.')}</p>
    {/if}
  </div>
  {:else}
  <div class="settings-card" aria-labelledby="web-push-title">
    <div class="toggle-row">
      <div class="toggle-info">
        <span id="web-push-title" class="toggle-title">{t('markup_web_push_bildirimleri_cfce4a0', "Web Push Bildirimleri")}</span>
        <span class="toggle-desc">{t('ntf_offline_browser', 'Bridge kapalıyken veya arka plandayken tarayıcı bildirimi al')}</span>
      </div>
      <button
        class="toggle-btn"
        class:on={pushEnabled}
        type="button"
        role="switch" aria-checked={pushEnabled}
        aria-label={t('markup_web_push_bildirimleri_cfce4a0', "Web Push Bildirimleri")}
        disabled={pushBusy || pushBlocked}
        onclick={() => void togglePush()}
      >
        <span class="toggle-knob"></span>
      </button>
    </div>

    {#if !pushSupported}
      <p class="field-note">{t("push_unsupported")}</p>
    {:else if !pushConfigured}
      <p class="field-note">{t("push_vapid_required")}</p>
    {:else if pushPermission === 'denied'}
      <p class="field-note warning">{t("push_permission_denied")}</p>
    {:else}
      <div class="row-actions">
        <button class="secondary-btn" type="button" disabled={pushBusy || !pushEnabled} onclick={() => void testPush()}>
          {t('markup_test_bildirimi_gonder_53619cf', "Test bildirimi gönder")}
        </button>
      </div>
    {/if}
  </div>
  {/if}

  <div class="settings-card" aria-labelledby="device-attention-title">
    <h3 id="device-attention-title">{t("attention_management_device")}</h3>

    <div class="toggle-row">
      <div class="toggle-info">
        <span class="toggle-title">{t("dnd_title")}</span>
        <span class="toggle-desc">{t('markup_bu_cihazdaki_mesaj_ve_arama_bildirimlerini_tamam_0529799', "Bu cihazdaki mesaj ve arama bildirimlerini tamamen sustur")}</span>
      </div>
      <button
        class="toggle-btn" class:on={policy.dnd} type="button"
        role="switch" aria-checked={policy.dnd} aria-label={t("dnd_title")}
        onclick={() => setDnd(!policy.dnd)}
      ><span class="toggle-knob"></span></button>
    </div>

    <div class="toggle-row">
      <div class="toggle-info">
        <span class="toggle-title">{t('markup_sessiz_saatler_333396e', "Sessiz Saatler")}</span>
        <span class="toggle-desc">{t("dnd_schedule_hint")}</span>
      </div>
      <button
        class="toggle-btn" class:on={policy.quietEnabled} type="button"
        role="switch" aria-checked={policy.quietEnabled} aria-label={t('markup_sessiz_saatler_333396e', "Sessiz Saatler")}
        onclick={() => setQuietEnabled(!policy.quietEnabled)}
      ><span class="toggle-knob"></span></button>
    </div>

    {#if policy.quietEnabled}
      <div class="quiet-grid" aria-label={t("quiet_hours_range")}>
        <label>
          <span>{t("audit_start")}</span>
          <input type="time" value={policy.quietStart} onchange={(e) => setQuietTime('quietStart', e.currentTarget.value)} />
        </label>
        <label>
          <span>{t("audit_end")}</span>
          <input type="time" value={policy.quietEnd} onchange={(e) => setQuietTime('quietEnd', e.currentTarget.value)} />
        </label>
      </div>
      <p class="field-note" aria-live="polite">
        {isQuietHoursActive(policy) ? t("surface_sessiz_saatler_su_anda_etkin_115bea") : t("surface_sessiz_saatler_su_anda_etkin_degil_da4ac4")}
        {t("ui_quiet_hours_overnight")}
      </p>
    {/if}
  </div>

  <div class="settings-card" aria-labelledby="cue-sounds-title" data-testid="cue-sounds-card">
    <h3 id="cue-sounds-title">{t('cue_title', 'Sounds')}</h3>
    <p class="field-note">{t('cue_desc', 'Only on this device. Do not disturb and quiet hours silence them; what you are looking at makes no sound.')}</p>

    <label class="cue-volume">
      <span class="toggle-title">{t('cue_volume', 'Volume')}</span>
      <input type="range" min="0" max="100" step="5" value={cues.volume}
        aria-valuetext={`${cues.volume} %`}
        oninput={(e) => { cues = { ...cues, volume: Number(e.currentTarget.value) }; }}
        onchange={(e) => keepCues({ ...cues, volume: Number(e.currentTarget.value) })} />
      <span class="cue-volume-value" aria-hidden="true">{cues.volume} %</span>
    </label>

    {#each CUE_KINDS as kind (kind)}
      <div class="toggle-row" data-testid={`cue-row-${kind}`}>
        <div class="toggle-info"><span class="toggle-title">{cueNames[kind]()}</span></div>
        <div class="cue-actions">
          <button class="secondary-btn" type="button" onclick={() => sampleCue(kind)}
            aria-label={t('cue_play', 'Play {name}', { name: cueNames[kind]() })}>{t('cue_play_short', 'Play')}</button>
          <button class="toggle-btn" class:on={cues.sound[kind]} type="button"
            role="switch" aria-checked={cues.sound[kind]} aria-label={cueNames[kind]()}
            onclick={() => setCueSound(kind, !cues.sound[kind])}><span class="toggle-knob"></span></button>
        </div>
      </div>
    {/each}

    <div class="toggle-row">
      <div class="toggle-info">
        <span class="toggle-title">{t('cue_channel_messages', 'Every message in channels')}</span>
        <span class="toggle-desc">{t('cue_channel_messages_desc', 'Not only direct messages and mentions. Muted channels stay silent.')}</span>
      </div>
      <button class="toggle-btn" class:on={cues.channelMessages} type="button" role="switch" aria-checked={cues.channelMessages}
        aria-label={t('cue_channel_messages', 'Every message in channels')}
        onclick={() => setCueFlag('channelMessages', !cues.channelMessages)}><span class="toggle-knob"></span></button>
    </div>

    <h4 class="cue-sub">{t('cue_alternatives', 'Without sound')}</h4>
    <div class="toggle-row">
      <div class="toggle-info">
        <span class="toggle-title">{t('cue_show', 'Show a line on the screen')}</span>
        <span class="toggle-desc">{t('cue_show_desc', 'Who and where, for every cue, also when its sound is off.')}</span>
      </div>
      <button class="toggle-btn" class:on={cues.show} type="button" role="switch" aria-checked={cues.show}
        aria-label={t('cue_show', 'Show a line on the screen')}
        onclick={() => setCueFlag('show', !cues.show)}><span class="toggle-knob"></span></button>
    </div>
    <div class="toggle-row">
      <div class="toggle-info">
        <span class="toggle-title">{t('cue_announce', 'Tell the screen reader')}</span>
        <span class="toggle-desc">{t('cue_announce_desc', 'The same line is read out; calls at once, the rest when it is quiet.')}</span>
      </div>
      <button class="toggle-btn" class:on={cues.announce} type="button" role="switch" aria-checked={cues.announce}
        aria-label={t('cue_announce', 'Tell the screen reader')}
        onclick={() => setCueFlag('announce', !cues.announce)}><span class="toggle-knob"></span></button>
    </div>
    {#if canVibrate}
      <div class="toggle-row">
        <div class="toggle-info">
          <span class="toggle-title">{t('cue_vibrate', 'Vibrate')}</span>
          <span class="toggle-desc">{t('cue_vibrate_desc', 'For direct messages, mentions and calls.')}</span>
        </div>
        <button class="toggle-btn" class:on={cues.vibrate} type="button" role="switch" aria-checked={cues.vibrate}
          aria-label={t('cue_vibrate', 'Vibrate')}
          onclick={() => setCueFlag('vibrate', !cues.vibrate)}><span class="toggle-knob"></span></button>
      </div>
    {/if}
  </div>

  <WellbeingPart />

  <IncidentSubscription />

  {#if pushError}<p class="status error" role="alert">{pushError}</p>{/if}
  {#if pushStatus}<p class="status" role="status" aria-live="polite">{pushStatus}</p>{/if}
</section>

<style>
  .section-title { font-size: var(--text-xl); font-weight: 700; margin: 0 0 24px; color: var(--text-primary, #e4e6eb); }
  .settings-card { padding: 0 0 18px; margin-bottom: 18px; border-bottom: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); }
  .settings-card h3 { margin: 0 0 8px; font-size: var(--text-md); color: var(--text-primary, #e4e6eb); }
  .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 0; }
  .toggle-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .toggle-title { font-size: var(--text-base); font-weight: 600; color: var(--text-primary, #e4e6eb); overflow-wrap: anywhere; hyphens: auto; }
  .toggle-desc { font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted, #6d6f78); }
  .toggle-btn { position: relative; width: 44px; height: 24px; border: 0; border-radius: 999px; background: var(--bg-input); cursor: pointer; transition: background 0.18s ease; flex: 0 0 auto; }
  .toggle-btn.on { background: var(--brand, #2d9cdb); }
  .toggle-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .toggle-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: var(--text-on-solid, white); transition: transform 0.18s ease; }
  .toggle-btn.on .toggle-knob { transform: translateX(20px); }
  .field-note { margin: 4px 0 0; font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted, #6d6f78); }
  .warning { color: var(--warning, #f0b232); }
  .row-actions { display: flex; gap: 8px; margin-top: 8px; }
  .secondary-btn { min-height: 34px; padding: 0 12px; border: 1px solid var(--border-strong, rgba(255,255,255,0.14)); border-radius: var(--radius-sm, 6px); background: var(--bg-3); color: var(--text-primary); cursor: pointer; }
  .secondary-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .quiet-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 4px; }
  .quiet-grid label { display: grid; gap: 6px; font-size: var(--text-sm); color: var(--text-secondary); }
  .quiet-grid input { min-height: 36px; padding: 0 10px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm, 6px); background: var(--bg-input); color: var(--text-primary); color-scheme: dark; }
  .status { margin: 8px 0 0; padding: 9px 11px; border-radius: var(--radius-sm, 6px); background: var(--bg-3); font-size: var(--text-sm); color: var(--text-secondary); }
  .status.error { color: var(--danger-text, #ff8f8f); }
  .cue-volume { display: grid; grid-template-columns: auto 1fr 4ch; align-items: center; gap: 12px; padding: 12px 0; }
  .cue-volume input { width: 100%; accent-color: var(--brand); }
  .cue-volume-value { font-size: var(--text-sm); color: var(--text-secondary); text-align: right; }
  .cue-actions { display: flex; align-items: center; gap: 10px; }
  .cue-sub { margin: 14px 0 0; font-size: var(--text-sm-p); color: var(--text-secondary); }
  @media (max-width: 520px) { .quiet-grid { grid-template-columns: 1fr; } }
</style>
