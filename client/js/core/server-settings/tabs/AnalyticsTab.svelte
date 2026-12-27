<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch } from '../../api-fetch.ts';
  import { safeApiErrorMessage } from '../../api-error.ts';
  import { getAPI } from '../../globals.ts';
  import { localeTag, percent, t } from '../../i18n/reactive.svelte.ts';
  import { isStillCurrentServer, type ServerSettingsStore } from '../stores/serverSettingsStore.ts';

  let { store }: { store: ServerSettingsStore } = $props();

  interface Summary {
    memberCount: number; channelCount: number; totalMessages: number;
    activeUsers7d: number; activeUsers30d: number; isOwner: boolean;
    communityParticipationEnabled?: boolean;
    topUsers: Array<{ userId?: string; displayName: string; msgCount: number }>;
    channelBreakdown: Array<{ channelId: string; channelName: string; msgCount: number }>;
  }
  interface Growth {
    days: number;
    joinSeries: Array<{ day: string; newMembers: number }>;
    cumulativeSeries: Array<{ day: string; totalMembers: number }>;
    messageSeries: Array<{ day: string; msgCount: number }>;
  }
  interface Activity {
    hourlyDistribution: Array<{ hour: number; label: string; msgCount: number }>;
    weeklyDistribution: Array<{ dow: number; label: string; msgCount: number }>;
    /** null: nobody wrote anything, so no hour and no day is the busiest. */
    peakHour: { hour: number; msgCount: number } | null;
    peakDay: { dow: number; msgCount: number } | null;
    timeZone?: string;
  }
  interface Retention {
    dau: number; wau: number; mau: number;
    dauRate: number; wauRate: number; mauRate: number; dauMauRatio: number;
  }
  interface Participation {
    days: Array<{ day: string; minimumPeople: number | null }>;
  }

  let loading = $state(true);
  let refreshing = $state(false);
  let exporting = $state(false);
  let error = $state('');
  let summary = $state<Summary | null>(null);
  let growth = $state<Growth | null>(null);
  let activity = $state<Activity | null>(null);
  let retention = $state<Retention | null>(null);
  let participation = $state<Participation | null>(null);
  let participationError = $state(false);
  let days = $state(30);
  let generation = 0;

  // `store` bir PROP'tur. Bunu bir kez kopyalamak, ayar penceresi yeniden
  // olusturulmadan baska bir sunucuya gecerse YANLIS sunucunun analitigini
  // getirir/dışa aktarırdı. Turetme, prop degistiginde birlikte tazelenir.
  const serverId = $derived(String(store.serverId || ''));
  const nf = $derived(new Intl.NumberFormat(localeTag(), { maximumFractionDigits: 0 }));

  function bounded(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  function pct(value: number, max: number): number {
    if (max <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((value / max) * 100)));
  }
  /** What the server did not say is a dash, not a zero. */
  function shown(value: unknown): string {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? nf.format(value) : '–';
  }
  function share(value: unknown): string {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? percent(value) : '–';
  }
  const hourText = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;
  /** A calendar day as the server names it (YYYY-MM-DD). */
  function dayText(day: string): string {
    const at = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(at) ? new Intl.DateTimeFormat(localeTag(), { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(at) : day;
  }
  /** Days and hours are counted on the clock of whoever reads them. */
  function zone(): string {
    return encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  }
  /** 0 is Sunday, as the server counts (4 January 1970 was one). */
  function weekday(dow: number, width: 'short' | 'long'): string {
    return new Intl.DateTimeFormat(localeTag(), { weekday: width, timeZone: 'UTC' }).format(Date.UTC(1970, 0, 4 + dow));
  }
  function currentServer(): boolean {
    return Boolean(serverId) && isStillCurrentServer(serverId);
  }

  async function fetchJson<T>(path: string): Promise<T> {
    const res = await apiFetch(`${getAPI()}${path}`, { redirect: 'error' });
    if (!res.ok) throw res;
    return await res.json() as T;
  }

  async function load(nextDays = days): Promise<void> {
    const myGeneration = ++generation;
    error = '';
    if (!summary) loading = true; else refreshing = true;
    if (!currentServer()) {
      error = t('srv_changed', 'Sunucu değişti — ayarlar yeniden yüklenmeli.');
      loading = false; refreshing = false;
      return;
    }
    try {
      const sid = encodeURIComponent(serverId);
      const [s, g, a, r] = await Promise.all([
        fetchJson<Summary>(`/api/servers/${sid}/stats`),
        fetchJson<Growth>(`/api/servers/${sid}/stats/growth?days=${nextDays}&tz=${zone()}`),
        fetchJson<Activity>(`/api/servers/${sid}/stats/activity?tz=${zone()}`),
        fetchJson<Retention>(`/api/servers/${sid}/stats/retention`),
      ]);
      if (myGeneration !== generation || !currentServer()) return;
      summary = s; growth = g; activity = a; retention = r; days = nextDays;
      participation = null;
      participationError = false;
      if (s.communityParticipationEnabled) {
        try {
          const result = await fetchJson<Participation>(`/api/servers/${sid}/stats/participation`);
          if (myGeneration === generation && currentServer()) participation = result;
        } catch {
          if (myGeneration === generation && currentServer()) participationError = true;
        }
      }
    } catch (err) {
      if (myGeneration !== generation) return;
      error = safeApiErrorMessage(err, t('analytics_load_failed', 'Analitik verileri yüklenemedi.'), { report: true });
    } finally {
      if (myGeneration === generation) { loading = false; refreshing = false; }
    }
  }

  async function exportCsv(): Promise<void> {
    if (exporting || !summary?.isOwner || !currentServer()) return;
    exporting = true; error = '';
    try {
      const sid = encodeURIComponent(serverId);
      const res = await apiFetch(`${getAPI()}/api/servers/${sid}/stats/export.csv?days=${days}&tz=${zone()}`, { redirect: 'error' });
      if (!res.ok) throw res;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = `bridge-analytics-${serverId}.csv`;
        a.rel = 'noopener';
        a.click();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      error = safeApiErrorMessage(err, t('analytics_export_failed', 'Analitik dışa aktarılamadı.'), { report: true });
    } finally { exporting = false; }
  }

  onMount(() => { void load(); });

  let topChannelMax = $derived(Math.max(1, ...(summary?.channelBreakdown ?? []).map(x => bounded(x.msgCount))));
  let topUserMax = $derived(Math.max(1, ...(summary?.topUsers ?? []).map(x => bounded(x.msgCount))));
  let weekMax = $derived(Math.max(1, ...(activity?.weeklyDistribution ?? []).map(x => bounded(x.msgCount))));
  let growthMax = $derived(Math.max(1, ...(growth?.cumulativeSeries ?? []).map(x => bounded(x.totalMembers))));
  let hourMax = $derived(Math.max(1, ...(activity?.hourlyDistribution ?? []).map(x => bounded(x.msgCount))));
</script>

<section class="analytics" aria-labelledby="analytics-title">
  <header class="analytics-head">
    <div>
      <h3 id="analytics-title">{t('srv_tab_analytics', 'Analitik')}</h3>
      <p>{t('analytics_desc', 'Topluluk büyümesi, aktivite ve bağlılık sinyalleri.')}</p>
    </div>
    <div class="analytics-actions">
      <label>
        <span class="sr-only">{t("analytics_period")}</span>
        <select bind:value={days} onchange={() => void load(days)} disabled={loading || refreshing}>
          <option value={7}>{t("duration_7_days")}</option><option value={30}>{t("duration_30_days")}</option><option value={90}>{t("duration_90_days")}</option>
        </select>
      </label>
      <button type="button" class="btn" onclick={() => void load(days)} disabled={loading || refreshing}>
        {refreshing ? t("surface_yenileniyor_879958") : t("markup_yenile_255b90e")}
      </button>
      {#if summary?.isOwner}
        <button type="button" class="btn" onclick={exportCsv} disabled={exporting || loading}>
          {exporting ? t("surface_haz_rlan_yor_aa7fb7") : 'CSV'}
        </button>
      {/if}
    </div>
  </header>

  {#if loading}
    <div class="analytics-state" aria-live="polite">{t('sso_loading', 'Yükleniyor…')}</div>
  {:else if error && !summary}
    <div class="analytics-state analytics-error" role="alert">
      <p>{error}</p><button type="button" class="btn" onclick={() => void load(days)}>{t('retry')}</button>
    </div>
  {:else if summary}
    {#if error}<p class="inline-error" role="alert">{error}</p>{/if}
    <div class="metric-grid" aria-label={t("analytics_server_summary")}>
      <article><strong>{shown(summary.memberCount)}</strong><span>{t("analytics_members")}</span></article>
      <article><strong>{shown(summary.totalMessages)}</strong><span>{t('message')}</span></article>
      <article><strong>{shown(summary.activeUsers7d)}</strong><span>{t('markup_7g_aktif_0311ab4', "7g aktif")}</span></article>
      <article><strong>{shown(summary.activeUsers30d)}</strong><span>{t('markup_30g_aktif_361d031', "30g aktif")}</span></article>
    </div>

    <div class="analytics-grid">
      {#if participation || participationError}
        <section class="panel">
          <h4>{t('analytics_last_week_participation')}</h4>
          {#if participation}
            <p class="insight">{t('analytics_participation_threshold')}</p>
            <dl class="participation-days">
              {#each participation.days as row (row.day)}
                <div><dt><time datetime={row.day}>{dayText(row.day)}</time></dt>
                  <dd>{row.minimumPeople === null ? '–' : `${nf.format(row.minimumPeople)}+`}</dd></div>
              {/each}
            </dl>
          {:else}
            <p class="inline-error" role="alert">{t('analytics_load_failed')}</p>
          {/if}
        </section>
      {/if}
      <section class="panel">
        <h4>{t("analytics_growth")}</h4>
        <div class="trend" role="list" aria-label={t('analytics_growth_aria', undefined, { days })}>
          {#each (growth?.cumulativeSeries ?? []).slice(-30) as point (point.day)}
            {@const said = t('analytics_day_members', undefined, { day: dayText(point.day), count: shown(point.totalMembers) })}
            <span class="trend-bar" role="listitem" aria-label={said} title={said} style={`height:${pct(bounded(point.totalMembers), growthMax)}%`}></span>
          {/each}
        </div>
        <p class="insight">{t('analytics_growth_basis')}</p>
        <p class="insight">{t("ui_last_days", undefined, { days })} <strong>{nf.format((growth?.joinSeries ?? []).reduce((n, x) => n + bounded(x.newMembers), 0))}</strong> {t("analytics_new_member")}</p>
      </section>

      <section class="panel">
        <h4>{t("analytics_engagement")}</h4>
        <div class="retention-grid">
          <div><strong>{shown(retention?.dau)}</strong><span>DAU · {share(retention?.dauRate)}</span></div>
          <div><strong>{shown(retention?.wau)}</strong><span>WAU · {share(retention?.wauRate)}</span></div>
          <div><strong>{shown(retention?.mau)}</strong><span>MAU · {share(retention?.mauRate)}</span></div>
        </div>
        <p class="insight">DAU/MAU <strong>{retention?.mau ? share(retention.dauMauRatio) : '–'}</strong></p>
      </section>

      <section class="panel">
        <h4>{t("analytics_weekly_activity")}</h4>
        <div class="bar-list">
          {#each activity?.weeklyDistribution ?? [] as row (row.dow)}
            <div class="bar-row"><span>{weekday(row.dow, 'short')}</span><i><b style={`width:${pct(bounded(row.msgCount), weekMax)}%`}></b></i><em>{nf.format(bounded(row.msgCount))}</em></div>
          {/each}
        </div>
        <p class="insight">{#if activity?.peakDay}{t("analytics_most_active_day")} <strong>{weekday(activity.peakDay.dow, 'long')}</strong>{:else}{t('analytics_no_activity')}{/if}</p>
      </section>

      <section class="panel">
        <h4>{t('markup_aktif_saatler_21e372b', "Aktif saatler")}</h4>
        <div class="hour-grid" role="list" aria-label={t('attr_saatlik_mesaj_aktivitesi_b1b20cb', "Saatlik mesaj aktivitesi")}>
          {#each activity?.hourlyDistribution ?? [] as row (row.hour)}
            {@const said = t('analytics_hour_messages', undefined, { hour: hourText(row.hour), count: shown(row.msgCount) })}
            <span role="listitem" aria-label={said} title={said} style={`--much:${Math.round(pct(bounded(row.msgCount), hourMax) * 0.45)}%`}>{hourText(row.hour).slice(0, 2)}</span>
          {/each}
        </div>
        <p class="insight">{#if activity?.peakHour}{t('markup_en_aktif_saat_bd8df18', "En aktif saat")} <strong>{hourText(activity.peakHour.hour)}</strong>{:else}{t('analytics_no_activity')}{/if}</p>
      </section>

      <section class="panel">
        <h4>{t('markup_en_aktif_kanallar_bcbf189', "En aktif kanallar")}</h4>
        {#if summary.channelBreakdown.length}
          <div class="bar-list">
            {#each summary.channelBreakdown.slice(0, 8) as row (row.channelId)}
              <div class="bar-row"><span>#{row.channelName}</span><i><b style={`width:${pct(bounded(row.msgCount), topChannelMax)}%`}></b></i><em>{nf.format(bounded(row.msgCount))}</em></div>
            {/each}
          </div>
        {:else}<p class="empty">{t("analytics_no_messages")}</p>{/if}
      </section>

      <section class="panel">
        <h4>{t("analytics_most_active_members")}</h4>
        {#if summary.topUsers.length}
          <div class="bar-list">
            {#each summary.topUsers.slice(0, 8) as row, i (`${row.userId ?? row.displayName}-${i}`)}
              <div class="bar-row"><span>{row.displayName}</span><i><b style={`width:${pct(bounded(row.msgCount), topUserMax)}%`}></b></i><em>{nf.format(bounded(row.msgCount))}</em></div>
            {/each}
          </div>
        {:else}<p class="empty">{t("analytics_no_activity")}</p>{/if}
      </section>
    </div>
    <p class="insight">{t('analytics_basis', undefined, { days: 30, zone: activity?.timeZone ?? 'UTC' })}</p>
  {/if}
</section>

<style>
  .analytics { display:grid; gap:var(--space-4); min-width:0; }
  .analytics-head { display:flex; gap:var(--space-3); align-items:flex-start; justify-content:space-between; }
  h3,h4,p { margin:0; } h3{font-size:var(--type-title-md)} h4{font-size:var(--type-body);}
  .analytics-head p,.empty,.insight { color:var(--text-muted); font-size:var(--type-caption); margin-top:4px; }
  .analytics-actions { display:flex; gap:var(--space-2); flex-wrap:wrap; justify-content:flex-end; }
  select,.btn { min-height:36px; border:1px solid var(--border-subtle); border-radius:var(--radius-control); background:var(--surface-2); color:var(--text-primary); padding:0 10px; font:inherit; }
  .btn { cursor:pointer; }.btn:disabled { opacity:.55; cursor:not-allowed; }
  .metric-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:var(--space-2); }
  .metric-grid article { display:grid; gap:2px; padding:12px; background:var(--surface-2); border:1px solid var(--border-subtle); border-radius:var(--radius-surface); }
  .metric-grid strong { font-size:var(--type-title-lg); }.metric-grid span { color:var(--text-muted); font-size:var(--type-caption); }
  .analytics-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--space-3); }
  .panel { min-width:0; padding:14px; border:1px solid var(--border-subtle); border-radius:var(--radius-surface); background:var(--surface-1); display:grid; gap:10px; }
  .participation-days { display:grid; gap:var(--space-1); margin:0; }
  .participation-days div { display:flex; justify-content:space-between; }
  .participation-days dd { margin:0; font-variant-numeric:tabular-nums; }
  .trend { height:104px; display:flex; align-items:end; gap:2px; padding-top:6px; border-bottom:1px solid var(--border-subtle); overflow:hidden; }
  .trend-bar { flex:1; min-width:2px; max-width:14px; background:var(--brand); border-radius:3px 3px 0 0; opacity:.78; }
  .retention-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
  .retention-grid div { display:grid; gap:2px; padding:10px; background:var(--surface-2); border-radius:var(--radius-control); }
  .retention-grid strong { font-size:var(--type-title-sm); }.retention-grid span{color:var(--text-muted);font-size: calc(11px * var(--font-scale, 1));}
  .bar-list { display:grid; gap:7px; }.bar-row{display:grid;grid-template-columns:minmax(76px,1fr) minmax(70px,2fr) auto;gap:8px;align-items:center;font-size:var(--type-caption);min-width:0}.bar-row>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bar-row i{height:6px;background:var(--surface-3);border-radius:99px;overflow:hidden}.bar-row b{display:block;height:100%;background:var(--brand);border-radius:inherit}.bar-row em{font-style:normal;color:var(--text-muted);font-variant-numeric:tabular-nums}
  .hour-grid { display:grid; grid-template-columns:repeat(12,1fr); gap:4px; }.hour-grid span{display:grid;place-items:center;min-height:28px;border-radius:5px;background:color-mix(in srgb,var(--brand) var(--much,0%),var(--surface-3));color:var(--text-primary);font-size: calc(10px * var(--font-scale, 1));font-weight:700;}
  .analytics-state { min-height:180px; display:grid; place-content:center; gap:10px; color:var(--text-muted); text-align:center; }.analytics-error,.inline-error{color:var(--danger)}
  .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
  @media (max-width: 760px) { .analytics-head{flex-direction:column}.analytics-actions{justify-content:flex-start}.metric-grid{grid-template-columns:repeat(2,1fr)}.analytics-grid{grid-template-columns:1fr}.hour-grid{grid-template-columns:repeat(8,1fr)} }
</style>
