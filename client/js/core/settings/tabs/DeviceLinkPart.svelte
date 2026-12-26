<!-- client/js/core/settings/tabs/DeviceLinkPart.svelte — signing in a new device from here (directive 28). The new device
     shows a QR code and ten letters; this reads one of them, shows what asks, and approves or refuses it only on an
     explicit press. The server makes the new device's session itself: nothing of this one is handed over. -->
<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { getAPI } from '../../globals.ts';
  import { formatLinkCode, linkRefusalText, parseLinkCode, takePendingLinkCode } from '../../device-link.ts';
  import { agoOf, clientIcon, clientKind, clientName } from '../session-names.ts';

  interface BarcodeDetectorLike { detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>> }
  type BarcodeDetectorCtor = new (options: { formats: string[] }) => BarcodeDetectorLike;
  interface Asking { code: string; client: string | null; createdAt: number; deadline: number }

  const API = getAPI();
  type Step = 'closed' | 'enter' | 'scan' | 'confirm' | 'approved' | 'denied';
  let step   = $state<Step>('closed');
  let typed  = $state('');
  let busy   = $state(false);
  let error  = $state<string | null>(null);
  let asking = $state<Asking | null>(null);
  let left   = $state(0);
  let part: HTMLElement;
  let video  = $state<HTMLVideoElement | null>(null);
  let stream: MediaStream | null = null;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let clock: ReturnType<typeof setInterval> | null = null;
  let scanRun = 0;

  const Detector = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  const canScan = typeof Detector === 'function' && typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  const clockText = $derived(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);

  async function focusFirst(selector: string): Promise<void> {
    await tick();
    part?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: false });
  }

  function stopClock(): void { if (clock) { clearInterval(clock); clock = null; } }

  function stopScan(): void {
    scanRun += 1;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (video) video.srcObject = null;
  }

  function reset(): void {
    stopScan();
    stopClock();
    asking = null;
    typed = '';
    error = null;
  }

  function open(): void {
    reset();
    step = 'enter';
    void focusFirst('#dl-code');
  }

  function close(): void {
    reset();
    step = 'closed';
    void focusFirst('[data-testid="dl-start"]');
  }

  async function post(path: string, code: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
    const res = await apiFetch(`${API}/api/device-link/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    });
    let body: Record<string, unknown> = {};
    try { body = await res.json() as Record<string, unknown>; } catch { /* not JSON */ }
    return { ok: res.ok, status: res.status, body };
  }

  /** Reads the code on the server; from now on it can be decided only here. */
  async function read(raw: string): Promise<void> {
    if (busy) return;
    const code = parseLinkCode(raw);
    if (!code) { error = linkRefusalText('LINK_CODE_INVALID'); await focusFirst('#dl-code'); return; }
    busy = true;
    error = null;
    try {
      const { ok, status, body } = await post('open', code);
      if (!ok) { error = linkRefusalText(body.code, status); step = 'enter'; await focusFirst('#dl-code'); return; }
      const seconds = Number(body.secondsLeft);
      asking = {
        code, client: typeof body.client === 'string' ? body.client : null,
        createdAt: Number(body.createdAt) || Date.now(),
        // How long is left counts here, not the server's clock.
        deadline: performance.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) : 120) * 1000,
      };
      left = Math.ceil((asking.deadline - performance.now()) / 1000);
      stopClock();
      clock = setInterval(() => {
        if (!asking) return;
        left = Math.max(0, Math.ceil((asking.deadline - performance.now()) / 1000));
        if (left === 0) { stopClock(); asking = null; step = 'enter'; error = linkRefusalText('LINK_EXPIRED'); }
      }, 1000);
      step = 'confirm';
      await focusFirst('[data-testid="dl-confirm-title"]');
    } catch {
      error = linkRefusalText(null);
    } finally {
      busy = false;
    }
  }

  async function decide(approve: boolean): Promise<void> {
    if (busy || !asking) return;
    busy = true;
    error = null;
    try {
      const { ok, status, body } = await post(approve ? 'approve' : 'deny', asking.code);
      if (!ok) { error = linkRefusalText(body.code, status); return; }
      stopClock();
      step = approve ? 'approved' : 'denied';
      await focusFirst('[data-testid="dl-done"]');
    } catch {
      error = linkRefusalText(null);
    } finally {
      busy = false;
    }
  }

  async function scan(): Promise<void> {
    if (!canScan || !Detector) { error = t('dl_scan_unsupported'); return; }
    stopScan();
    const mine = scanRun;
    error = null;
    step = 'scan';
    await tick();
    try {
      const detector = new Detector({ formats: ['qr_code'] });
      const got = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
      if (mine !== scanRun || step !== 'scan' || !video) { got.getTracks().forEach((track) => track.stop()); return; }
      stream = got;
      video.srcObject = got;
      await video.play();
      const frame = async (): Promise<void> => {
        if (mine !== scanRun || step !== 'scan' || !video) return;
        try {
          const found = (await detector.detect(video)).map((one) => one.rawValue ?? '').find((value) => parseLinkCode(value));
          if (found && mine === scanRun) { stopScan(); await read(found); return; }
        } catch { /* one frame that could not be read */ }
        if (mine === scanRun) scanTimer = setTimeout(() => void frame(), 250);
      };
      void frame();
    } catch {
      stopScan();
      step = 'enter';
      error = t('dl_camera_failed');
    }
  }

  function takeFromAddress(): void {
    const code = takePendingLinkCode();
    if (!code) return;
    open();
    typed = formatLinkCode(code);
    part?.scrollIntoView?.({ block: 'start' });
    void read(code);
  }

  onMount(() => {
    takeFromAddress();
    document.addEventListener('bridge:device-link-pending', takeFromAddress);
  });
  onDestroy(() => {
    document.removeEventListener('bridge:device-link-pending', takeFromAddress);
    reset();
  });
</script>

<section class="ui-card" data-testid="sec-device-link" bind:this={part} aria-labelledby="dl-title">
  <h3 id="dl-title">{t('dl_card_title')}</h3>
  {#if step === 'closed'}
    <p class="ui-text">{t('dl_card_desc')}</p>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn--primary" onclick={open} data-testid="dl-start">{t('dl_start')}</button>
    </div>
  {:else if step === 'enter' || step === 'scan'}
    <p class="ui-text">{t('dl_enter_desc')}</p>
    {#if step === 'scan'}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video class="dl-video" bind:this={video} muted playsinline aria-label={t('dl_scan_view')} data-testid="dl-video"></video>
      <p class="ui-text" role="status">{t('dl_scan_hint')}</p>
      <div class="ui-actions">
        <button type="button" class="ui-btn" onclick={() => { stopScan(); step = 'enter'; void focusFirst('#dl-code'); }} data-testid="dl-scan-stop">{t('dl_type_instead')}</button>
      </div>
    {:else}
      <label class="ui-label" for="dl-code">{t('dl_code_input')}</label>
      <div class="ui-actions">
        <input id="dl-code" class="ui-input dl-code-input" data-testid="dl-code" bind:value={typed} maxlength="24"
          autocomplete="off" autocapitalize="characters" spellcheck="false" inputmode="text" placeholder="ABCDE-12345"
          aria-invalid={error ? 'true' : undefined} aria-describedby={error ? 'dl-error' : undefined}
          onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void read(typed); } }} />
        <button type="button" class="ui-btn ui-btn--primary" onclick={() => void read(typed)} disabled={busy} aria-busy={busy} data-testid="dl-read">{t('dl_continue')}</button>
      </div>
      <div class="ui-actions">
        {#if canScan}<button type="button" class="ui-btn" onclick={() => void scan()} data-testid="dl-scan">{t('dl_scan')}</button>{/if}
        <button type="button" class="ui-btn" onclick={close} data-testid="dl-cancel">{t('sec_cancel')}</button>
      </div>
    {/if}
  {:else if step === 'confirm' && asking}
    <h4 class="dl-confirm-title" tabindex="-1" data-testid="dl-confirm-title">{t('dl_confirm_title')}</h4>
    <div class="ui-item dl-device">
      <span class="ui-item-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d={clientIcon(asking.client)} /></svg></span>
      <span class="ui-item-text">
        <strong data-testid="dl-client">{clientName(asking.client)}</strong>
        {#if clientKind(asking.client)}<small>{clientKind(asking.client)}</small>{/if}
        <small>{t('dl_asked_at', undefined, { ago: agoOf(asking.createdAt) })}</small>
      </span>
    </div>
    <p class="ui-text">{t('dl_compare')}</p>
    <p class="dl-code" aria-label={[...formatLinkCode(asking.code)].join(' ')} data-testid="dl-shown-code">{#each formatLinkCode(asking.code).split('-') as group, i (i)}<span>{group}</span>{/each}</p>
    <div class="dl-warning" role="note" data-testid="dl-warning">
      <svg class="dl-warning-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 22 20.5H2zM12 10v4.5M12 17.5h.01" /></svg>
      <div>
        <strong>{t('dl_warning_title')}</strong>
        <p>{t('dl_warning_text')}</p>
      </div>
    </div>
    <p class="ui-text dl-left" data-testid="dl-left">{t('dl_expires_in', undefined, { time: clockText })}</p>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn--primary" onclick={() => void decide(true)} disabled={busy} aria-busy={busy} data-testid="dl-approve">{t('dl_approve')}</button>
      <button type="button" class="ui-btn ui-btn--danger" onclick={() => void decide(false)} disabled={busy} data-testid="dl-deny">{t('dl_deny')}</button>
    </div>
  {:else if step === 'approved' || step === 'denied'}
    <p class="ui-note" class:ui-note--good={step === 'approved'} role="status" tabindex="-1" data-testid="dl-done">
      {step === 'approved' ? t('dl_approved') : t('dl_denied')}
    </p>
    <div class="ui-actions">
      <button type="button" class="ui-btn" onclick={open} data-testid="dl-again">{t('dl_another')}</button>
      <button type="button" class="ui-btn" onclick={close} data-testid="dl-close">{t('close')}</button>
    </div>
  {/if}
  {#if error}<p class="ui-note ui-note--bad" id="dl-error" role="alert" data-testid="dl-error">{error}</p>{/if}
</section>

<style>
  h3, h4 { overflow-wrap: anywhere; }
  .dl-confirm-title { margin: 0; font-size: 1rem; outline: none; }
  .dl-code-input { flex: 1 1 200px; width: auto; max-width: 320px; font-family: var(--font-mono, monospace); letter-spacing: .08em; text-transform: uppercase; }
  .dl-video { display: block; width: min(100%, 360px); aspect-ratio: 1; object-fit: cover; border-radius: var(--radius-control); background: var(--bg-1); }
  .dl-device { padding: 0; }
  .dl-code { margin: 0; display: flex; flex-wrap: wrap; gap: .5em; font-family: var(--font-mono, monospace); font-size: 1.375rem; font-weight: 700;
    letter-spacing: .12em; color: var(--text-primary); overflow-wrap: anywhere; }
  .dl-code span { padding: 4px 10px; border-radius: var(--radius-control); background: var(--bg-1); }
  /* The warning has to be seen in every theme: its own strong edge and ground, and text in the theme's main colour. */
  .dl-warning { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; border-radius: var(--radius-control);
    border: 2px solid var(--warning); border-inline-start-width: 6px;
    background: var(--bg-1); background-image: linear-gradient(var(--yellow-bg), var(--yellow-bg));
    color: var(--text-primary); }
  .dl-warning strong { display: block; margin-bottom: 4px; font-size: 1rem; }
  .dl-warning p { margin: 0; line-height: 1.45; overflow-wrap: anywhere; }
  .dl-warning-icon { flex: 0 0 auto; width: 24px; height: 24px; fill: none; stroke: var(--warning); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .dl-left { font-variant-numeric: tabular-nums; }
  @media (forced-colors: active) { .dl-warning { border-color: CanvasText; } .dl-warning-icon { stroke: CanvasText; } }
</style>
