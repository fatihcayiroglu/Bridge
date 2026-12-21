<!-- client/js/core/voice/VoiceRecorderBar.svelte -->
<!--
  P8-07 — recording bar and pending-send list for voice messages.

  Shows nothing while idle with nothing pending. While recording: elapsed time, a live
  level meter, Cancel (discards everything) and Stop & send. Afterwards each queued
  recording shows its state — sending, waiting for a connection, or failed with Retry and
  Discard — so nothing is lost or sent silently. Upload progress is shown as the
  "sending" state only: fetch cannot report upload byte progress, and a made-up
  percentage would be false.

  Screen readers: state changes are announced through a polite live region; errors use
  role="alert". The microphone is requested only when the user presses the mic button.
-->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';
  import { VoiceController, MIN_RECORDING_SECONDS, type VoiceUiError, type VoiceUiState, type PendingView } from './voice-controller.ts';
  import { formatClock } from './voice-waveform.ts';

  interface Props { controller: VoiceController }
  let { controller }: Props = $props();

  // `subscribe` delivers the current state at once, so this initial value is never rendered.
  let ui = $state<VoiceUiState>({ supported: true, phase: 'idle', elapsedMs: 0, level: 0, error: '', pending: [] });
  $effect(() => controller.subscribe((s) => { ui = s; }));

  const recording = $derived(ui.phase === 'recording' || ui.phase === 'stopping');
  const visible = $derived(recording || ui.phase === 'requesting' || ui.pending.length > 0 || ui.error !== '');

  function errorText(code: VoiceUiError | ''): string {
    switch (code) {
      case 'unsupported': return t('vm_unsupported', 'Bu tarayıcı sesli mesaj kaydını desteklemiyor.');
      case 'permission_denied': return t('vm_denied', 'Mikrofon izni verilmedi.');
      case 'no_device': return t('vm_no_mic', 'Mikrofon bulunamadı.');
      case 'busy': return t('vm_busy', 'Mikrofon başka bir uygulama tarafından kullanılıyor.');
      case 'too_short': return t('vm_too_short', 'Kayıt çok kısa. Mesaj için biraz daha uzun konuşun.');
      case 'no_channel': return t('vm_no_channel', 'Önce bir kanal seçin.');
      case 'queue_failed': return t('vm_queue_failed', 'Kayıt cihazda saklanamadı; gönderilemedi.');
      case '': return '';
      default: return t('vm_record_failed', 'Kayıt başarısız oldu.');
    }
  }

  function pendingText(p: PendingView): string {
    if (p.state === 'sending') return t('vm_sending', 'Sesli mesaj gönderiliyor…');
    if (p.state === 'queued') return p.reason === 'network' || p.reason === ''
      ? t('vm_waiting', 'Bağlantı bekleniyor; geri geldiğinde gönderilecek.')
      : t('vm_waiting_retry', 'Tekrar denenecek.');
    switch (p.reason) {
      // A DM record has no channel: the refusal there means blocking or the person's DM privacy setting.
      case 'forbidden': return p.channelId
        ? t('vm_forbidden', 'Bu kanalda sesli mesaj gönderme izniniz yok.')
        : t('vm_forbidden_dm', 'Bu kişiye sesli mesaj gönderemezsiniz.');
      case 'too_large': return t('vm_too_large', 'Sesli mesaj çok büyük.');
      case 'bad_format': return t('vm_bad_format', 'Sunucu bu kayıt biçimini kabul etmedi.');
      case 'auth': return t('vm_auth', 'Oturumunuz doğrulanamadı.');
      default: return t('vm_failed', 'Sesli mesaj gönderilemedi.');
    }
  }
</script>

{#if visible}
  <section class="vm-bar-root" aria-label={t('vm_region', 'Sesli mesaj')} data-voice-message-bar>
    <!-- Polite status for assistive tech; the visible text below carries the same state. -->
    <span class="vm-sr" role="status" aria-live="polite">
      {#if ui.phase === 'recording'}{t('vm_recording', 'Kayıt yapılıyor')}{/if}
    </span>

    {#if ui.phase === 'requesting'}
      <p class="vm-note">{t('vm_requesting', 'Mikrofon izni bekleniyor…')}</p>
      <button type="button" class="vm-cancel" onclick={() => controller.cancel()}>{t('vm_cancel', 'İptal')}</button>
    {:else if recording}
      <div class="vm-live">
        <span class="vm-dot" aria-hidden="true"></span>
        <span class="vm-clock" aria-hidden="true">{formatClock(ui.elapsedMs / 1000)}</span>
        <span class="vm-meter" aria-hidden="true"><span style:width="{Math.round(ui.level * 100)}%"></span></span>
        <button type="button" class="vm-cancel" disabled={ui.phase === 'stopping'} onclick={() => controller.cancel()}>
          {t('vm_cancel', 'İptal')}
        </button>
        <button type="button" class="vm-send" disabled={ui.phase === 'stopping' || ui.elapsedMs < MIN_RECORDING_SECONDS * 1000}
                onclick={() => void controller.stopAndSend()}>
          {t('vm_stop_send', 'Durdur ve gönder')}
        </button>
      </div>
    {/if}

    {#if ui.error}
      <p class="vm-error" role="alert">
        {errorText(ui.error)}
        <button type="button" onclick={() => controller.clearError()} aria-label={t('vm_dismiss', 'Uyarıyı kapat')}>✕</button>
      </p>
    {/if}

    {#each ui.pending as p (p.id)}
      <div class="vm-pending" data-state={p.state} data-pending-id={p.id}>
        <span class="vm-pending-text" role={p.state === 'failed' ? 'alert' : 'status'}>
          {formatClock(p.durationSec)} · {pendingText(p)}
        </span>
        {#if p.state !== 'sending'}
          <button type="button" onclick={() => void controller.retry(p.id)}>{t('retry', 'Tekrar dene')}</button>
        {/if}
        <button type="button" onclick={() => void controller.discard(p.id)}>{t('vm_discard', 'Sil')}</button>
      </div>
    {/each}
  </section>
{/if}

<style>
  .vm-bar-root { display: flex; flex-direction: column; gap: .35rem; padding: .5rem .75rem; border-radius: 10px; background: var(--surface-raised); margin: .25rem 0; }
  .vm-live, .vm-pending, .vm-error { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; margin: 0; }
  .vm-dot { width: .6rem; height: .6rem; border-radius: 50%; background: var(--danger); animation: vm-pulse 1s infinite; }
  .vm-clock { font-variant-numeric: tabular-nums; min-width: 2.5rem; }
  .vm-meter { flex: 1; min-width: 60px; height: .4rem; border-radius: 999px; background: color-mix(in srgb, currentColor 25%, transparent); overflow: hidden; }
  .vm-meter > span { display: block; height: 100%; background: var(--brand); transition: width 60ms linear; }
  .vm-error { color: var(--danger); }
  .vm-note { margin: 0; }
  .vm-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  button { cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
  @keyframes vm-pulse { 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .vm-dot { animation: none; } .vm-meter > span { transition: none; } }
</style>
