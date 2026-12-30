<script lang="ts">
  // client/js/core/ai/AiSendPreview.svelte — the text an AI request would send, shown before it leaves (D10-13-07), with
  // the one button that sends exactly that (D10-13-05). Nothing here sends by itself.
  import { t } from '../i18n/reactive.svelte.ts';
  import { partLabel, serviceName, type AiPreview } from './ai-preview.ts';

  interface Props { preview: AiPreview; busy?: boolean; changed?: boolean; onSend: (digest: string) => void; onCancel: () => void }
  let { preview, busy = false, changed = false, onSend, onCancel }: Props = $props();
</script>

<section class="aip" aria-label={t('aip_title')} data-testid="ai-preview">
  <p class="aip-head">{t('aip_lead', undefined, { service: serviceName(preview.provider), n: preview.chars })}</p>
  {#if changed}<p class="aip-changed" role="status">{t('aip_changed')}</p>{/if}
  <details>
    <summary>{t('aip_show')}</summary>
    {#each preview.parts as part, i (i)}
      <h5>{partLabel(part.label)}</h5>
      <pre class="aip-text" data-testid="ai-preview-part">{part.text}</pre>
    {/each}
  </details>
  <p class="aip-note">{t('aip_note')}</p>
  <div class="aip-actions">
    <button type="button" class="main" disabled={busy} onclick={() => onSend(preview.digest)} data-testid="ai-preview-send">{t('aip_send')}</button>
    <button type="button" disabled={busy} onclick={onCancel} data-testid="ai-preview-cancel">{t('aip_cancel')}</button>
  </div>
</section>

<style>
  .aip { display: grid; gap: 0.4rem; padding: 0.6rem; border: 1px solid var(--border); border-radius: var(--radius-surface); background: var(--bg-2); }
  .aip-head, .aip-note, .aip-changed { margin: 0; }
  .aip-note { color: var(--text-muted); font-size: var(--text-sm); }
  .aip-changed { color: var(--warning); font-size: var(--text-sm); }
  h5 { margin: 0.4rem 0 0.2rem; font-size: var(--text-sm); }
  .aip-text { margin: 0; max-height: 14rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--text-sm); background: var(--bg-1); padding: 0.4rem; border-radius: var(--radius-control); }
  .aip-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
</style>
