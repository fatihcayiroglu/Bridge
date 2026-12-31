<!-- client/js/core/status/IncidentSubscription.svelte — be told in the app when the installation has an incident (D10-39-08). -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { readIncidentSubscription, setIncidentSubscription, type ApiFetch } from './status-client.ts';

  let subscribed = $state(false);
  let known = $state(false);
  let busy = $state(false);
  let problem = $state('');
  // A failed first read is said quietly; a failed change, which the person just asked for, is an alert.
  let problemUrgent = $state(false);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch') ?? null;

  onMount(() => {
    const call = api();
    if (!call) return;
    void readIncidentSubscription(call).then((on) => { subscribed = on; known = true; })
      .catch(() => { problem = t('sts_sub_failed'); problemUrgent = false; });
  });

  async function toggle(): Promise<void> {
    const call = api();
    if (!call || busy || !known) return;
    busy = true;
    problem = '';
    try { subscribed = await setIncidentSubscription(call, !subscribed); }
    catch { problem = t('sts_sub_failed'); problemUrgent = true; }
    finally { busy = false; }
  }
</script>

<div class="settings-card" aria-labelledby="incident-sub-title" data-testid="incident-subscription">
  <div class="toggle-row">
    <div class="toggle-info">
      <span id="incident-sub-title" class="toggle-title">{t('sts_sub_title')}</span>
      <span class="toggle-desc">{t('sts_sub_desc')}</span>
    </div>
    <button class="toggle-btn" class:on={subscribed} type="button" role="switch" aria-checked={subscribed}
      aria-labelledby="incident-sub-title" disabled={busy || !known} data-testid="incident-sub-toggle"
      onclick={() => void toggle()}><span class="toggle-knob"></span></button>
  </div>
  {#if problem}<p class="field-note warning" role={problemUrgent ? 'alert' : undefined} data-testid="incident-sub-problem">{problem}</p>{/if}
</div>

<style>
  .settings-card { padding: 0 0 18px; margin-bottom: 18px; border-bottom: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); }
  .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 0; }
  .toggle-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .toggle-title { font-size: var(--text-base); font-weight: 600; color: var(--text-primary, #e4e6eb); }
  .toggle-desc { font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted, #6d6f78); }
  .toggle-btn { position: relative; width: 44px; height: 24px; border: 0; border-radius: 999px; background: var(--bg-input); cursor: pointer; transition: background 0.18s ease; flex: 0 0 auto; }
  .toggle-btn.on { background: var(--brand, #2d9cdb); }
  .toggle-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .toggle-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: var(--text-on-solid, white); transition: transform 0.18s ease; }
  .toggle-btn.on .toggle-knob { transform: translateX(20px); }
  .field-note { margin: 4px 0 0; font-size: var(--text-sm); line-height: 1.45; }
  .warning { color: var(--warning, #f0b232); }
  @media (prefers-reduced-motion: reduce) { .toggle-btn, .toggle-knob { transition: none; } }
</style>
