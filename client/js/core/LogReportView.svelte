<!-- What the server found when it read a sealed log again (server/lib/logSeal.ts), and what it cannot know. -->
<script lang="ts">
  import { t } from './i18n/reactive.svelte.ts';
  import type { LogReport } from './log-report.ts';
  let { report }: { report: LogReport } = $props();
</script>

<div class="log-report" class:broken={!report.intact} role={report.intact ? 'status' : 'alert'}>
  <p>{report.intact
    ? t('adm_log_intact', '{count} mühürlü satırda değişiklik görülmedi.', { count: report.sealed })
    : t('adm_log_broken', 'Kayıt yazıldığı gibi değil. Bulunan sorun: {count}', { count: report.problemCount })}</p>
  {#if report.beforeSeals}
    <p>{t('adm_log_before', 'Mühürlemeden önceki {count} satır doğrulanamaz.', { count: report.beforeSeals })}</p>
  {/if}
  {#if report.letGo}
    <p>{t('adm_log_let_go', undefined, { count: report.letGo })}</p>
  {/if}
  {#if report.headsCompared}
    <p>{t('adm_log_compared', undefined, { count: report.headsCompared })}</p>
  {:else if report.head}
    <p>{t('adm_log_head', 'Son satırların silinip silinmediği buradan görülmez. Karşılaştırmak için saklayın: {seq} · {seal}', { ...report.head })}</p>
  {/if}
</div>

<style>
  .log-report { display: grid; gap: 6px; padding: 12px 14px; background: var(--bg-3); border: 1px solid var(--border-strong); border-radius: var(--radius-surface); color: var(--text-secondary); font-size: var(--type-body-sm); }
  .log-report.broken { color: var(--danger-text, var(--red)); background: var(--danger-bg, var(--bg-3)); border-color: var(--danger, var(--red)); }
  .log-report p { margin: 0; overflow-wrap: anywhere; }
</style>
