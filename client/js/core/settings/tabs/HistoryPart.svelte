<!-- client/js/core/settings/tabs/HistoryPart.svelte — what happened to the security of this account, a page at a time. -->
<script lang="ts">
  import { t } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { getAPI } from '../../globals.ts';
  import { activityIcon, activityName, agoOf, clientName, needsALook, timeOf } from '../session-names.ts';

  export interface Activity { kind: string; client: string | null; createdAt: number }
  let { first }: { first: Activity[] } = $props();
  const PAGE = 10, FROM_SERVER = 30;

  let older  = $state<Activity[]>([]);
  let shown  = $state(PAGE);
  /** Whether the server may have more; a full first page is all it says at the start. */
  let more   = $state<boolean | null>(null);
  let busy   = $state(false);
  let failed = $state(false);
  const all   = $derived([...first, ...older]);
  const known = $derived(all.filter((happened) => activityName(happened.kind)));
  const hasMore = $derived(shown < known.length || (more ?? first.length >= FROM_SERVER));

  async function showMore(): Promise<void> {
    if (busy) return;
    failed = false;
    if (shown + PAGE > known.length && (more ?? first.length >= FROM_SERVER)) {
      busy = true;
      try {
        const res = await apiFetch(`${getAPI()}/api/me/activity?before=${all[all.length - 1]!.createdAt}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as { activity?: unknown; more?: unknown };
        const next = Array.isArray(body.activity) ? body.activity as Activity[] : [];
        older = [...older, ...next];
        more = body.more === true && next.length > 0;
      } catch { failed = true; return; }
      finally { busy = false; }
    }
    shown += PAGE;
  }
</script>

{#if known.length}
  <section class="ui-card" data-testid="sec-activity">
    <h3>{t('sec_activity_title', 'Son güvenlik olayları')}</h3>
    <ul class="events">
      {#each known.slice(0, shown) as happened, i (i)}
        <li>
          <span class="ui-line-icon" class:look={needsALook(happened.kind)} aria-hidden="true"><svg viewBox="0 0 24 24"><path d={activityIcon(happened.kind)} /></svg></span>
          <span class="what">{activityName(happened.kind)}{#if happened.client}<small>{clientName(happened.client)}</small>{/if}</span>
          <time datetime={new Date(happened.createdAt).toISOString()} title={timeOf(happened.createdAt)}>{agoOf(happened.createdAt)}</time>
        </li>
      {/each}
    </ul>
    {#if failed}<p class="ui-note ui-note--bad" role="alert">{t('ui_sunucuya_ulasilamadi')}</p>{/if}
    {#if hasMore}
      <div class="ui-actions"><button type="button" class="ui-btn" onclick={() => void showMore()} disabled={busy} aria-busy={busy} data-testid="sec-activity-more">{t('sec_activity_more')}</button></div>
    {/if}
  </section>
{/if}

<style>
  .look { color: var(--danger-text); }
  .events { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid var(--border); color: var(--text-primary); font-size: calc(14px * var(--font-scale, 1)); }
  li:first-child { border-top: 0; padding-top: 0; }
  .what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .what small { display: block; color: var(--text-2); font-size: calc(12.5px * var(--font-scale, 1)); }
  time { flex: none; max-width: 45%; color: var(--text-2); font-size: calc(13px * var(--font-scale, 1)); text-align: right; font-variant-numeric: tabular-nums; }
</style>
