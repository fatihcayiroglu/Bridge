<script lang="ts">
  // client/js/core/wellbeing/QuietSummary.svelte — once a quiet time ends, what came in during it (D10-23-03).
  // Counts and the names the screen already showed; never what anybody wrote.
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import type { HeldSummary } from './wellbeing-store.ts';

  interface Props { summary: HeldSummary; onClose: () => void }
  let { summary, onClose }: Props = $props();

  const lines = $derived([
    summary.messages ? t('wb_sum_messages', '{count} direkt mesaj', { count: summary.messages }) : '',
    summary.mentions ? t('wb_sum_mentions', '{count} bahsetme', { count: summary.mentions }) : '',
    summary.calls ? t('wb_sum_calls', '{count} cevapsız arama', { count: summary.calls }) : '',
  ].filter(Boolean));

  const people = $derived(summary.names.length
    ? (summary.more
      ? t('wb_sum_people_more', 'Gönderenler: {names} ve {more} kişi daha', { names: summary.names.join(', '), more: summary.more })
      : t('wb_sum_people', 'Gönderenler: {names}', { names: summary.names.join(', ') }))
    : '');

  function openInbox(): void {
    if (BridgeRegistry.has('showInbox')) BridgeRegistry.call('showInbox');
    onClose();
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') onClose(); }} />

<div class="quiet-summary" role="dialog" aria-labelledby="quiet-summary-title" data-testid="quiet-summary">
  <h3 id="quiet-summary-title">{t('wb_sum_title', 'Sessizken gelenler')}</h3>
  <ul>
    {#each lines as line (line)}<li>{line}</li>{/each}
  </ul>
  {#if people}<p class="field-note">{people}</p>{/if}
  <div class="quiet-summary-actions">
    <button type="button" class="btn btn-primary" onclick={openInbox}>{t('wb_sum_open', 'Gelen kutusunu aç')}</button>
    <button type="button" class="btn btn-secondary" onclick={onClose}>{t('wb_sum_close', 'Kapat')}</button>
  </div>
</div>

<style>
  .quiet-summary {
    position: fixed; inset-block-end: var(--space-4); inset-inline-end: var(--space-4); z-index: var(--layer-toast, 60);
    max-width: 22rem; padding: var(--space-3); border: 1px solid var(--border-subtle); border-radius: var(--r-md);
    background: var(--bg-2); color: var(--text-primary); box-shadow: var(--shadow-lg, none);
  }
  .quiet-summary h3 { margin: 0 0 var(--space-2); font-size: var(--text-md, 1rem); }
  .quiet-summary ul { margin: 0 0 var(--space-2); padding-inline-start: var(--space-4); }
  .quiet-summary-actions { display: flex; gap: var(--space-2); }
</style>
