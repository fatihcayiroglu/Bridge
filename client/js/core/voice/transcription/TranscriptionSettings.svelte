<!-- client/js/core/voice/transcription/TranscriptionSettings.svelte -->
<!--
  P8-07 — the one place where on-device transcription is turned on or off (owner decision 2026-11-24).
  Off by default. Turning it on is the only thing that downloads the model (size shown before the click),
  with progress and cancel. Turning it off removes the model and this account's transcripts.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { getTranscriptionRuntime, type TranscriptionRuntime } from './runtime.ts';
  import type { EngineStatus } from './local-transcription.ts';

  interface Props { runtime?: TranscriptionRuntime; changed?: () => void }
  let { runtime = undefined, changed = undefined }: Props = $props();

  // svelte-ignore state_referenced_locally -- the runtime is fixed for the component's life
  const rt = runtime ?? getTranscriptionRuntime();
  let status = $state<EngineStatus>(rt.engine.status());
  let optedIn = $state(rt.service.isOptedIn());
  let sizeBytes = $state<number | null>(rt.engine.downloadSize());
  let loaded = $state(0);
  let total = $state(0);
  let failed = $state(false);
  let busy = $state(false);
  let download: AbortController | null = null;

  const percent = $derived(total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : 0);
  const sizeMb = $derived(sizeBytes ? Math.round(sizeBytes / 1_000_000) : 59);
  const on = $derived(optedIn && status === 'ready');

  onMount(() => {
    void rt.engine.refresh().then((s) => {
      sizeBytes = rt.engine.downloadSize();
      // A download the user started meanwhile owns the state shown here.
      if (busy) return;
      status = s;
      optedIn = rt.service.isOptedIn();
    });
    return () => download?.abort();
  });

  async function enable(): Promise<void> {
    if (busy) return;
    busy = true;
    failed = false;
    loaded = 0;
    total = sizeBytes ?? 0;
    download = new AbortController();
    status = 'downloading';
    try {
      status = await rt.service.optIn((p) => { loaded = p.loadedBytes; total = p.totalBytes ?? total; }, download.signal);
    } catch (e) {
      status = rt.engine.status();
      failed = !(e instanceof Error && e.message === 'cancelled');
    } finally {
      optedIn = rt.service.isOptedIn();
      download = null;
      busy = false;
      changed?.();
    }
  }

  function cancel(): void { download?.abort(); }

  async function disable(): Promise<void> {
    if (busy) return;
    busy = true;
    try { await rt.service.optOut(); }
    finally {
      status = rt.engine.status();
      optedIn = rt.service.isOptedIn();
      busy = false;
    }
  }
</script>

<div class="field-group tx-settings" data-testid="transcription-settings" data-status={status} data-opted-in={optedIn ? 'true' : 'false'}>
  <h3 class="field-label" id="tx-heading">{t('tx_title', 'Cihaz üzerinde yazıya dökme')}</h3>
  <p class="tx-text">{t('tx_desc', 'Kanal sesli mesajlarını bu cihazda yazıya çevirir.')}</p>
  <p class="tx-text tx-muted">{t('tx_accuracy', 'Metinler otomatiktir ve hata içerebilir.')}</p>

  {#if status === 'unsupported' || status === 'not_approved'}
    <p class="tx-text tx-muted" data-testid="transcription-unavailable">{t('tx_unavailable', 'Bu sunucuda veya cihazda kullanılamıyor.')}</p>
  {:else if status === 'downloading'}
    <div class="tx-row">
      <progress max="100" value={percent} aria-labelledby="tx-heading" aria-valuetext={t('tx_progress', 'İndiriliyor… %{percent}', { percent })}></progress>
      <span aria-live="polite">{t('tx_progress', 'İndiriliyor… %{percent}', { percent })}</span>
      <button type="button" class="btn btn--secondary" data-testid="transcription-cancel" onclick={cancel}>{t('tx_cancel', 'İndirmeyi iptal et')}</button>
    </div>
  {:else if on}
    <p class="tx-text" role="status">{t('tx_ready', 'Açık. Model bu cihazda saklanıyor.')}</p>
    <button type="button" class="btn btn--secondary" data-testid="transcription-disable" disabled={busy} onclick={() => void disable()}>{t('tx_disable', 'Kapat ve kaldır')}</button>
  {:else}
    <p class="tx-text tx-muted">{t('tx_size', 'Açmak, bu Bridge sunucusundan bir kez yaklaşık {mb} MB indirir.', { mb: sizeMb })}</p>
    <button type="button" class="btn btn--primary" data-testid="transcription-enable" disabled={busy} onclick={() => void enable()}>{t('tx_enable', 'Aç ve indir')}</button>
    {#if optedIn}
      <button type="button" class="btn btn--secondary" data-testid="transcription-disable" disabled={busy} onclick={() => void disable()}>{t('tx_disable', 'Kapat ve kaldır')}</button>
    {/if}
  {/if}
  {#if failed}<p class="field-error" role="alert">{t('tx_failed', 'İndirme başarısız oldu. Tekrar dene.')}</p>{/if}
</div>

<style>
  .tx-settings { margin-top: 24px; }
  .tx-text { margin: 4px 0 8px; font-size: calc(14px * var(--font-scale, 1)); }
  .tx-muted { opacity: .8; }
  .tx-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .tx-row progress { flex: 1; min-width: 120px; }
</style>
