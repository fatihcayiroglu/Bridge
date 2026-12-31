<!-- client/js/core/voice/VoiceMessagePlayer.svelte -->
<!--
  P8-07 — voice-message player: play/pause, a waveform that is also the seek bar,
  elapsed/total time, and playback speed.

  Accessibility: the waveform is a `role="slider"` with value text ("0:12 of 0:40"),
  operable with ←/→ (5 s), Home/End and PageUp/PageDown (15 s); the play button
  announces its state. When the server returned no waveform the bars are a flat,
  uniform placeholder — it must never look like a measured waveform.

  Only one voice message plays at a time: starting one pauses the others.
  The media element is the renderer's: `src` is already the resolved (possibly
  credentialed) address, and `onMediaError` is the renderer's recovery hook.
-->
<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { localeTag, t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { loadVoiceMeta, type VoiceMeta } from './voice-meta.ts';
  import { barHeightPercent, formatClock, fromBase64, placeholderBars, playedBarCount } from './voice-waveform.ts';
  import { crossOriginVoiceUpload, fetchProtectedVoice } from './voice-media.ts';
  import { currentAccountId, getTranscriptionRuntime, transcribeVoiceBlob, transcriptionReady } from './transcription/runtime.ts';

  interface Props {
    src: string;
    messageId?: string;
    label?: string;
    onMediaError?: () => void;
    /** Test seam; production reads the registry's apiFetch. */
    loadMeta?: (messageId: string) => Promise<VoiceMeta | null>;
    /** DM voice notes carry their metadata in the message itself: no lookup is made when given. */
    waveform?: string | null;
    duration?: number | null;
    /** P8-07: channel voice messages only. DM players never set this (DM transcription is not approved). */
    transcribable?: boolean;
  }
  let { src, messageId = '', label = '', onMediaError, loadMeta, waveform = undefined, duration = undefined, transcribable = false }: Props = $props();

  const SPEEDS = [1, 1.5, 2] as const;
  const PLAY_EVENT = 'bridge:voice-message-play';
  const instanceId = Math.random().toString(36).slice(2);

  let audio: HTMLAudioElement | null = $state(null);
  let playing = $state(false);
  let current = $state(0);
  let mediaDuration = $state(0);
  let metaDuration = $state(0);
  let bars = $state<number[] | null>(null);
  let speedIndex = $state(0);
  let failed = $state(false);
  let loading = $state(false);
  let blobUrl = $state<string | null>(null);
  let request: AbortController | null = null;
  const remoteUpload = $derived(crossOriginVoiceUpload(src));

  // ── P8-07 on-device transcription (opt-in) ──────────────────────────────
  let canTranscribe = $state(false);
  let transcript = $state<string | null>(null);
  let transcribing = $state(false);
  let transcribeFailed = $state(false);
  let transcribeJob: AbortController | null = null;

  async function prepareTranscription(): Promise<void> {
    if (!transcribable || !messageId) return;
    try {
      const rt = getTranscriptionRuntime();
      if (!(await transcriptionReady(rt))) return;
      canTranscribe = true;
      const account = currentAccountId();
      const saved = account ? await rt.store.get(account, messageId) : null;
      if (saved) transcript = saved.text;
    } catch { canTranscribe = false; }
  }

  async function transcribe(): Promise<void> {
    if (transcribing || !canTranscribe) return;
    const apiFetch = BridgeRegistry.get<(u: string, o: RequestInit) => Promise<Response>>('apiFetch');
    if (!apiFetch) { transcribeFailed = true; return; }
    transcribing = true;
    transcribeFailed = false;
    const job = new AbortController();
    transcribeJob = job;
    try {
      const url = remoteUpload ?? new URL(src, location.href).href;
      const blob = await fetchProtectedVoice(url, apiFetch, job.signal);
      const row = await transcribeVoiceBlob(messageId, blob, localeTag());
      if (!job.signal.aborted) transcript = row.text;
    } catch {
      if (!job.signal.aborted) transcribeFailed = true;
    } finally {
      if (transcribeJob === job) transcribeJob = null;
      transcribing = false;
    }
  }

  function dropTranscript(): void {
    transcribeJob?.abort();
    transcribeJob = null;
    transcript = null;
    canTranscribe = false;
  }

  function releaseProtectedAudio(): void {
    request?.abort();
    request = null;
    loading = false;
    if (blobUrl) {
      audio?.pause();
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
      current = 0;
      mediaDuration = 0;
    }
  }

  $effect(() => {
    if (remoteUpload) return releaseProtectedAudio;
  });

  const total = $derived(Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : metaDuration);
  const fraction = $derived(total > 0 ? Math.min(1, current / total) : 0);
  const shownBars = $derived(bars ?? placeholderBars());
  const played = $derived(playedBarCount(shownBars.length, fraction));
  const valueText = $derived(t('vm_position', '{current} / {total}', { current: formatClock(current), total: formatClock(total) }));

  onMount(() => {
    document.addEventListener(PLAY_EVENT, onOtherPlay);
    document.addEventListener('bridge:auth-transition', releaseProtectedAudio);
    document.addEventListener('bridge:auth-logout', releaseProtectedAudio);
    document.addEventListener('bridge:auth-logout', dropTranscript);
    void prepareTranscription();
    if (waveform !== undefined || duration !== undefined) {
      bars = fromBase64(waveform);
      metaDuration = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0;
    } else if (messageId) {
      const load = loadMeta ?? ((id: string) => {
        const apiFetch = BridgeRegistry.get<(u: string, o?: RequestInit) => Promise<Response>>('apiFetch');
        return apiFetch ? loadVoiceMeta(id, apiFetch) : Promise.resolve(null);
      });
      void load(messageId).then((meta) => {
        if (!meta) return;
        bars = meta.bars;
        metaDuration = meta.duration;
      });
    }
  });
  onDestroy(() => {
    document.removeEventListener(PLAY_EVENT, onOtherPlay);
    document.removeEventListener('bridge:auth-transition', releaseProtectedAudio);
    document.removeEventListener('bridge:auth-logout', releaseProtectedAudio);
    document.removeEventListener('bridge:auth-logout', dropTranscript);
    transcribeJob?.abort();
    releaseProtectedAudio();
    if (!remoteUpload) audio?.pause();
  });

  function onOtherPlay(event: Event): void {
    if ((event as CustomEvent<string>).detail === instanceId) return;
    if (remoteUpload) releaseProtectedAudio();
    else audio?.pause();
  }

  async function toggle(): Promise<void> {
    if (!audio || loading) return;
    if (!audio.paused) { audio.pause(); return; }
    document.dispatchEvent(new CustomEvent(PLAY_EVENT, { detail: instanceId }));
    failed = false;
    if (remoteUpload && !blobUrl) {
      const apiFetch = BridgeRegistry.get<(u: string, o: RequestInit) => Promise<Response>>('apiFetch');
      if (!apiFetch) { failed = true; return; }
      const load = new AbortController();
      request = load;
      loading = true;
      try {
        const blob = await fetchProtectedVoice(remoteUpload, apiFetch, load.signal);
        if (load.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        await tick();
        if (load.signal.aborted) return;
      } catch {
        if (!load.signal.aborted) failed = true;
        return;
      } finally {
        if (request === load) {
          request = null;
          loading = false;
        }
      }
    }
    try { await audio.play(); }
    catch { failed = true; playing = false; }
  }

  function seekTo(seconds: number): void {
    if (!audio || total <= 0) return;
    const next = Math.max(0, Math.min(total, seconds));
    audio.currentTime = next;
    current = next;
  }

  function onKey(event: KeyboardEvent): void {
    const step: Record<string, () => void> = {
      ArrowRight: () => seekTo(current + 5), ArrowUp: () => seekTo(current + 5),
      ArrowLeft: () => seekTo(current - 5), ArrowDown: () => seekTo(current - 5),
      PageUp: () => seekTo(current + 15), PageDown: () => seekTo(current - 15),
      Home: () => seekTo(0), End: () => seekTo(total),
    };
    const fn = step[event.key];
    if (!fn) return;
    event.preventDefault();
    fn();
  }

  function onPointer(event: MouseEvent): void {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    seekTo(((event.clientX - rect.left) / rect.width) * total);
  }

  function cycleSpeed(): void {
    speedIndex = (speedIndex + 1) % SPEEDS.length;
    if (audio) audio.playbackRate = SPEEDS[speedIndex];
  }

  function onError(): void {
    playing = false;
    failed = true;
    if (remoteUpload) releaseProtectedAudio();
    else onMediaError?.();
  }
</script>

<div class="vm-player" data-voice-message-player data-playing={playing ? 'true' : 'false'}>
  <audio
    bind:this={audio}
    src={remoteUpload ? blobUrl ?? undefined : src}
    preload="metadata"
    onplay={() => { playing = true; }}
    onpause={() => { playing = false; }}
    onended={() => { playing = false; current = 0; }}
    ontimeupdate={() => { current = audio?.currentTime ?? 0; }}
    onloadedmetadata={() => { mediaDuration = audio?.duration ?? 0; }}
    ondurationchange={() => { mediaDuration = audio?.duration ?? 0; }}
    onerror={onError}
  ></audio>

  <button
    type="button" class="vm-play"
    aria-label={playing ? t('vm_pause', 'Sesli mesajı duraklat') : t('vm_play', 'Sesli mesajı oynat')}
    aria-pressed={playing}
    aria-busy={loading}
    disabled={loading}
    onclick={() => void toggle()}
  >
    <svg aria-hidden="true" viewBox="0 0 20 20">
      {#if playing}<path d="M6 4h3v12H6zM11 4h3v12h-3z" />{:else}<path d="M6 4l10 6-10 6z" />{/if}
    </svg>
  </button>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions -- a slider is the correct interactive role -->
  <div
    class="vm-wave" role="slider" tabindex="0"
    aria-label={label || t('vm_seek', 'Sesli mesajda ilerle')}
    aria-valuemin={0} aria-valuemax={Math.max(0, Math.round(total))} aria-valuenow={Math.round(current)}
    aria-valuetext={valueText}
    aria-disabled={total <= 0}
    data-has-waveform={bars ? 'true' : 'false'}
    onkeydown={onKey} onclick={onPointer}
  >
    {#each shownBars as bar, i (i)}
      <span class="vm-bar" class:vm-bar-played={i < played} style:height="{barHeightPercent(bar)}%"></span>
    {/each}
  </div>

  <span class="vm-time" aria-hidden="true">{formatClock(playing || current > 0 ? current : total)}</span>
  <button type="button" class="vm-speed" onclick={cycleSpeed} aria-label={t('vm_speed', 'Oynatma hızı {speed}x', { speed: SPEEDS[speedIndex] })}>
    {SPEEDS[speedIndex]}×
  </button>
  {#if canTranscribe && transcript === null}
    <button type="button" class="vm-speed vm-transcribe" data-testid="voice-transcribe" disabled={transcribing} aria-busy={transcribing} onclick={() => void transcribe()}>
      {transcribing ? t('tx_transcribing', 'Yazıya dökülüyor…') : t('tx_transcribe', 'Yazıya dök')}
    </button>
  {/if}
  {#if failed}<span class="vm-error" role="alert">{t('vm_playback_failed', 'Sesli mesaj oynatılamadı.')}</span>{/if}
  {#if transcribeFailed}<span class="vm-error" role="alert">{t('tx_transcribe_failed', 'Bu sesli mesaj yazıya dökülemedi.')}</span>{/if}
</div>
{#if transcript !== null}
  <p class="vm-transcript" data-testid="voice-transcript" lang={localeTag()}>
    <span class="vm-transcript-label">{t('tx_transcript_label', 'Otomatik metin (hata içerebilir)')}</span>
    {transcript}
  </p>
{/if}

<style>
  .vm-player { display: flex; align-items: center; gap: .5rem; width: min(360px, 100%); padding: .35rem .5rem; border-radius: 999px; background: var(--surface-raised); }
  .vm-play, .vm-speed { flex: none; border: 0; cursor: pointer; color: inherit; background: transparent; }
  .vm-play { width: 2rem; height: 2rem; border-radius: 50%; background: var(--brand-ink); color: var(--text-on-solid); display: grid; place-items: center; }
  .vm-play svg { width: 1rem; height: 1rem; fill: currentColor; }
  .vm-wave { flex: 1; min-width: 0; height: 2rem; display: flex; align-items: center; gap: 2px; cursor: pointer; border-radius: 6px; }
  .vm-wave:focus-visible, .vm-play:focus-visible, .vm-speed:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
  .vm-bar { flex: 1; min-width: 2px; border-radius: 2px; background: currentColor; opacity: .35; }
  .vm-bar-played { background: var(--brand); opacity: 1; }
  .vm-time { flex: none; font-variant-numeric: tabular-nums; font-size: calc(12.8px * var(--font-scale, 1)); opacity: .8; }
  .vm-speed { font-size: var(--text-sm); padding: .15rem .35rem; border-radius: 6px; }
  .vm-error { color: var(--danger); font-size: var(--text-sm); }
  .vm-transcript { margin: .25rem 0 0; max-width: min(360px, 100%); font-size: calc(13.6px * var(--font-scale, 1)); white-space: pre-wrap; }
  .vm-transcript-label { display: block; font-size: calc(11.2px * var(--font-scale, 1)); opacity: .75; }
</style>
