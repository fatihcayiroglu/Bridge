<!-- client/js/core/settings/tabs/PairScan.svelte — reads the QR code of a new device with the camera, where the browser can
     (BarcodeDetector). Nothing is recorded or sent: every picture is looked at here and forgotten; there is never sound. The
     camera is off as soon as a code is found, the scan is ended or the settings are left. -->
<script lang="ts" module>
  interface Reader { detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>> }
  type ReaderClass = new (options: { formats: string[] }) => Reader;
  const reader = (): ReaderClass | undefined => (globalThis as unknown as { BarcodeDetector?: ReaderClass }).BarcodeDetector;
  export const canScan = (): boolean => typeof reader() === 'function' && typeof navigator.mediaDevices?.getUserMedia === 'function';
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { tidyCode } from '../../pairing.ts';

  let { found, failed, stop }: { found: (code: string) => void; failed: () => void; stop: () => void } = $props();
  const EVERY_MS = 250;
  let video: HTMLVideoElement;
  let button: HTMLButtonElement;

  onMount(() => {
    let over = false, stream: MediaStream | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    const end = (): void => {
      over = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
    };
    const look = async (detector: Reader): Promise<void> => {
      let code: string | null = null;
      try { for (const one of await detector.detect(video)) code ??= tidyCode(one.rawValue ?? ''); } catch { /* one picture that could not be read */ }
      if (over) return;
      if (code) { end(); found(code); return; }
      timer = setTimeout(() => void look(detector), EVERY_MS);
    };
    void (async () => {
      try {
        const detector = new (reader()!)({ formats: ['qr_code'] });
        const got = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
        // Allowed only after the scan was left: the camera goes off again at once.
        if (over) { got.getTracks().forEach((track) => track.stop()); return; }
        stream = got;
        video.srcObject = got;
        await video.play();
        await look(detector);
      } catch { if (!over) { end(); failed(); } }
    })();
    button.focus();
    return end;
  });
</script>

<!-- svelte-ignore a11y_media_has_caption -->
<video bind:this={video} muted playsinline aria-label={t('pair_scan_view')} data-testid="sec-pair-video"></video>
<p class="ui-text" role="status">{t('pair_scan_hint')}</p>
<div class="ui-actions"><button type="button" class="ui-btn" bind:this={button} onclick={stop} data-testid="sec-pair-scan-stop">{t('pair_type_instead')}</button></div>

<style>
  video { display: block; width: min(100%, 360px); aspect-ratio: 1; object-fit: cover; border-radius: var(--radius-control); background: var(--bg-1); }
</style>
