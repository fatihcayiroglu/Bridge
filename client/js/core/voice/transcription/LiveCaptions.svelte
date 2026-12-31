<!-- client/js/core/voice/transcription/LiveCaptions.svelte -->
<!--
  D10-34-12 — live captions of a voice channel (live-captions.ts). Off until asked for, on each visit to a channel:
  it needs the model of on-device transcription, and that is turned on here when it is not there yet.
-->
<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { t, localeTag } from '../../i18n/reactive.svelte.ts';
  import { getTranscriptionRuntime, transcriptionReady, type TranscriptionRuntime } from './runtime.ts';
  import { LiveCaptions, type Caption, type Listen } from './live-captions.ts';
  import TranscriptionSettings from './TranscriptionSettings.svelte';

  interface Props {
    streams: Map<string, MediaStream>;
    userIdFor: (streamKey: string) => string | undefined;
    nameFor: (userId: string) => string;
    runtime?: TranscriptionRuntime;
    listen?: Listen;
  }
  let { streams, userIdFor, nameFor, runtime = undefined, listen = undefined }: Props = $props();

  const LANGUAGES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'];
  const rt = untrack(() => runtime ?? getTranscriptionRuntime());
  const own = untrack(() => localeTag().slice(0, 2));
  let spoken = $state(LANGUAGES.includes(own) ? own : 'en');
  let asked = $state(false);
  let running = $state.raw<LiveCaptions | null>(null);
  let captions = $state<Caption[]>([]);
  let behind = $state(false);
  let deaf = $state(false);
  let turn = 0;

  const languageName = (code: string): string => {
    try { return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code; } catch { return code; }
  };

  async function begin(): Promise<void> {
    asked = true;
    const mine = ++turn;
    const ready = await transcriptionReady(rt);
    if (mine !== turn || !ready || running) return;
    running = new LiveCaptions({
      service: rt.service,
      language: () => spoken,
      changed: (next, slow) => { captions = next; behind = slow; },
      ...(listen ? { listen } : {}),
    });
  }

  function end(): void {
    turn += 1;
    asked = false;
    running?.stop();
    running = null;
    captions = [];
    behind = false;
    deaf = false;
  }

  $effect(() => {
    if (!running) return;
    const people = [...streams].map(([key, stream]) => {
      const userId = userIdFor(key) ?? key;
      return { key, userId, name: nameFor(userId), stream };
    });
    deaf = !running.follow(people);
  });

  onDestroy(end);
</script>

<section class="captions" data-testid="live-captions" aria-label={t('cap_title')}>
  <div class="cap-row">
    <button type="button" class="btn btn--secondary" aria-pressed={asked} data-testid="live-captions-toggle"
      onclick={() => (asked ? end() : void begin())}>{t('cap_title')}</button>
    {#if running}
      <label>{t('cap_language')}
        <select bind:value={spoken} data-testid="live-captions-language">
          {#each LANGUAGES as code (code)}<option value={code}>{languageName(code)}</option>{/each}
        </select>
      </label>
    {/if}
  </div>
  {#if running}
    <div class="cap-lines" role="log" aria-label={t('cap_title')}><div>
      {#each captions as line (line.id)}
        <p dir="auto"><strong>{line.name}</strong> {line.text}</p>
      {:else}
        <p class="cap-note">{t('cap_waiting')}</p>
      {/each}
    </div></div>
    {#if deaf}<p class="cap-note" role="alert">{t('tx_unavailable')}</p>{/if}
    {#if behind}<p class="cap-note" role="status">{t('cap_behind')}</p>{/if}
  {:else if asked}
    <TranscriptionSettings runtime={rt} changed={() => void begin()} />
  {/if}
</section>

<style>
  .captions { flex: none; min-width: 0; padding: 6px 16px; }
  .cap-row { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; }
  .cap-row label { display: inline-flex; align-items: center; gap: 8px; min-width: 0; color: var(--text-secondary); font-size: var(--text-sm); }
  .cap-row select { min-width: 0; min-height: 32px; padding: 0 8px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--bg-3); color: var(--text-primary); font: inherit; }
  .cap-row select:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  /* Turned round, so that it stays at the newest line whatever its size becomes. */
  .cap-lines { display: flex; flex-direction: column-reverse; margin-top: 6px; max-height: min(24vh, 9rem); overflow-y: auto; padding: 8px 12px; border-radius: var(--radius-control); background: var(--surface-video); color: var(--text-on-video); font-size: calc(17px * var(--font-scale, 1)); line-height: 1.4; }
  .cap-lines p { margin: 2px 0; overflow-wrap: anywhere; }
  .cap-lines .cap-note { color: var(--text-on-video-muted); }
  .cap-note { margin: 4px 0; font-size: var(--text-base); }
  @media (max-width: 720px) { .captions { padding: 4px 8px; } .cap-row select { min-height: 40px; } }
  /* A phone on its side has room for the people or for old lines, not for both. */
  /* Low as it is, the controls stand beside the lines and not above them, so that the people keep their room. */
  @media (max-height: 480px) {
    .captions { display: grid; grid-template-columns: minmax(0, max-content) minmax(12rem, 1fr); align-items: start; gap: 2px 10px; padding: 2px 8px; }
    .cap-lines { margin-top: 0; max-height: 3.4rem; padding: 4px 10px; font-size: var(--text-md); }
    .captions > .cap-note { grid-column: 1 / -1; margin: 0; }
  }
</style>
