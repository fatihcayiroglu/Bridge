<script lang="ts">
  // client/js/core/discover/ForYouInterests.svelte — the interests "For you" uses, typed by the person and kept on this
  // device (D10-14-06); Forget is the opt-out (D10-14-07).
  import { t } from '../i18n/reactive.svelte.ts';
  import { loadInterests, parseInterests, saveInterests } from './interests.ts';

  interface Props { onChange: (interests: string[]) => void }
  let { onChange }: Props = $props();

  const first = loadInterests();
  let kept = $state<string[]>(first);
  let text = $state(first.join(', '));

  function save(): void {
    kept = saveInterests(parseInterests(text));
    text = kept.join(', ');
    onChange(kept);
  }
  function forget(): void {
    kept = saveInterests([]);
    text = '';
    onChange(kept);
  }
</script>

<form class="dfy" onsubmit={(e) => { e.preventDefault(); save(); }} data-testid="discover-interests">
  <label for="dfy-input">{t('dfy_label')}</label>
  <input id="dfy-input" type="text" maxlength="300" bind:value={text} placeholder={t('dfy_placeholder')} data-testid="discover-interests-input" />
  <button type="submit" class="btn btn-secondary">{t('dfy_save')}</button>
  {#if kept.length}<button type="button" class="btn btn-secondary" onclick={forget} data-testid="discover-interests-forget">{t('dfy_forget')}</button>{/if}
  <p class="dfy-hint">{kept.length ? t('dfy_hint_kept') : t('dfy_hint_none')}</p>
</form>

<style>
  .dfy { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0 0 var(--space-3); }
  .dfy label { font-weight: 600; }
  .dfy input { flex: 1 1 14rem; min-width: 0; padding: 6px 10px; color: var(--text-primary); background: var(--bg-3); border: 1px solid var(--border); border-radius: var(--radius-control); }
  .dfy-hint { flex-basis: 100%; margin: 0; color: var(--text-muted); font-size: var(--text-sm); }
</style>
