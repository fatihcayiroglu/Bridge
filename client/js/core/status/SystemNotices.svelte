<!-- client/js/core/status/SystemNotices.svelte — announcements of staff and news of incidents, at the top of the app. -->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';
  import type { Notice } from './status-client.ts';
  import { stageName } from './status-names.ts';

  let { notices, dismiss }: { notices: Notice[]; dismiss: (id: string) => void } = $props();

  function label(n: Notice): string {
    if (n.stage) {
      const stage = stageName(n.stage);
      return n.tone === 'maintenance' ? t('sts_maintenance_label', undefined, { stage }) : t('sts_incident_label', undefined, { stage });
    }
    if (n.tone === 'maintenance') return t('sts_announce_maintenance');
    if (n.tone === 'warning') return t('sts_announce_warning');
    return t('sts_announce_info');
  }
</script>

{#if notices.length}
  <div class="system-notices" data-testid="system-notices">
    {#each notices as n (n.id)}
      <div class="notice tone-{n.tone}" role={n.tone === 'incident' ? 'alert' : 'status'} data-testid="system-notice">
        <p>
          <strong>{label(n)}</strong>
          <span>{n.text}</span>
          {#if n.from}<span class="from">· {n.from}</span>{/if}
        </p>
        <button type="button" class="close" aria-label={t('sts_dismiss')} onclick={() => dismiss(n.id)}>×</button>
      </div>
    {/each}
  </div>
{/if}

<style>
  .system-notices { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); z-index: var(--z-system-notice); display: grid; gap: 6px; width: min(640px, calc(100vw - 16px)); }
  .notice { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: var(--radius-md, 8px); border: 1px solid var(--border-strong, rgba(255,255,255,0.14)); border-left-width: 4px; background: var(--bg-2, #2b2d31); color: var(--text-primary); box-shadow: 0 6px 20px rgba(0,0,0,.35); }
  .notice p { margin: 0; flex: 1 1 auto; min-width: 0; font-size: var(--text-sm, 13px); line-height: 1.45; overflow-wrap: anywhere; }
  .notice strong { margin-right: 6px; }
  .from { color: var(--text-muted); margin-left: 4px; }
  .tone-info { border-left-color: var(--brand, #2d9cdb); }
  .tone-warning, .tone-maintenance { border-left-color: var(--warning, #f0b232); }
  .tone-incident { border-left-color: var(--danger, #f23f43); }
  .tone-resolved { border-left-color: var(--success, #23a55a); }
  .close { flex: 0 0 auto; min-width: 28px; min-height: 28px; border: 0; border-radius: var(--radius-sm, 6px); background: transparent; color: var(--text-secondary); font-size: var(--text-lg-p); line-height: 1; cursor: pointer; }
  .close:hover, .close:focus-visible { background: var(--bg-3); color: var(--text-primary); }
</style>
