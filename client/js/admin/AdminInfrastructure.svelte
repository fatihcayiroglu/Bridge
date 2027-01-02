<!-- client/js/admin/AdminInfrastructure.svelte -->
<!--
  Admin Center — Infrastructure, Health, Storage, Regions & Release overview (D10-35-20 / Roadmap G5).
  Aggregates existing operator endpoints (/health/stats, /health/regions, /health/mediasoup, /api/status)
  under the existing `infrastructure.read` capability with no surveillance data or secrets.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../core/i18n/reactive.svelte.ts';

  interface HealthStats {
    status: string;
    version: string;
    uptime: number;
    db: string;
    memory?: { rss: string; heapUsed: string; heapTotal: string };
    socket?: { connectedSockets?: number };
    storage?: { freeMB: number; totalMB: number; low: boolean } | null;
  }

  interface RegionTopology {
    mode: string;
    region: string | null;
    primary?: string | null;
    standbys?: Array<{ region: string; lagMs?: number | null; state?: string }>;
  }

  interface MediasoupHealth {
    status: string;
    workers: { workers?: number; healthy?: number } | null;
    note?: string;
  }

  interface ServiceStatusItem {
    id?: string;
    key?: string;
    name?: string;
    state?: string;
    status?: string;
  }

  interface PublicStatus {
    status?: string;
    overall?: string;
    parts?: ServiceStatusItem[];
    components?: ServiceStatusItem[];
  }

  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    guard: (run: () => Promise<void>) => Promise<void>;
  }

  const { request, guard }: Props = $props();

  let stats = $state<HealthStats | null>(null);
  let regions = $state<RegionTopology | null>(null);
  let mediasoup = $state<MediasoupHealth | null>(null);
  let status = $state<PublicStatus | null>(null);
  let ready = $state(false);
  let busy = $state(false);

  async function readJson<T>(path: string): Promise<T | null> {
    const res = await request(path);
    if (!res.ok) return null;
    return await res.json() as T;
  }

  async function load(): Promise<void> {
    busy = true;
    try {
      await guard(async () => {
        const [s, r, m, st] = await Promise.all([
          readJson<HealthStats>('/health/stats'),
          readJson<RegionTopology>('/health/regions'),
          readJson<MediasoupHealth>('/health/mediasoup'),
          readJson<PublicStatus>('/api/status'),
        ]);
        if (!s) throw new Error('health_stats_unavailable');
        stats = s;
        regions = r;
        mediasoup = m;
        status = st;
        ready = true;
      });
    } finally {
      busy = false;
    }
  }

  onMount(() => { void load(); });

  const formatUptime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const hrs = Math.floor(mins / 60);
    return hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m ${seconds % 60}s`;
  };

  const parts = $derived(status?.parts ?? status?.components ?? []);
</script>

<div class="infra-wrap">
  <div class="infra-toolbar">
    <p class="muted">{t('adm_infra_intro', 'Sağlık, depolama, bölgeler, medya işçileri ve sürüm durumu.')}</p>
    <button type="button" class="btn-secondary" disabled={busy} onclick={() => { void load(); }}>
      {t('adm_infra_refresh', 'Yenile')}
    </button>
  </div>

  {#if !ready || !stats}
    <p class="muted">{t('adm_infra_loading', 'Altyapı durumu yükleniyor…')}</p>
  {:else}
    <div class="infra-grid">
      <section class="infra-card" aria-label={t('adm_infra_health', 'Sağlık ve kaynaklar')}>
        <h3>{t('adm_infra_health', 'Sağlık ve kaynaklar')}</h3>
        <dl class="infra-dl">
          <div><dt>{t('adm_infra_status', 'Durum')}</dt><dd data-testid="infra-status">{stats.status}</dd></div>
          <div><dt>{t('adm_infra_db', 'Veritabanı')}</dt><dd>{stats.db}</dd></div>
          <div><dt>{t('adm_infra_uptime', 'Çalışma süresi')}</dt><dd>{formatUptime(stats.uptime)}</dd></div>
          {#if stats.memory}
            <div><dt>{t('adm_infra_memory', 'Bellek')}</dt><dd>{stats.memory.rss} ({stats.memory.heapUsed} / {stats.memory.heapTotal})</dd></div>
          {/if}
          {#if stats.socket && stats.socket.connectedSockets !== undefined}
            <div><dt>{t('adm_infra_sockets', 'Etkin bağlantılar')}</dt><dd>{stats.socket.connectedSockets}</dd></div>
          {/if}
        </dl>
      </section>

      <section class="infra-card" aria-label={t('adm_infra_storage', 'Depolama')}>
        <h3>{t('adm_infra_storage', 'Depolama')}</h3>
        {#if stats.storage}
          <dl class="infra-dl">
            <div><dt>{t('adm_infra_disk_free', 'Boş alan')}</dt><dd data-testid="infra-storage-free">{stats.storage.freeMB} MB / {stats.storage.totalMB} MB</dd></div>
            <div><dt>{t('adm_infra_disk_state', 'Alan durumu')}</dt><dd>{stats.storage.low ? t('adm_infra_disk_low', 'Düşük') : t('adm_infra_ok', 'Normal')}</dd></div>
          </dl>
        {:else}
          <p class="muted">{t('adm_infra_unknown', 'Bilinmiyor')}</p>
        {/if}
      </section>

      <section class="infra-card" aria-label={t('adm_infra_regions', 'Bölgeler')}>
        <h3>{t('adm_infra_regions', 'Bölgeler')}</h3>
        {#if regions}
          <dl class="infra-dl">
            <div><dt>{t('adm_infra_mode', 'Mod')}</dt><dd data-testid="infra-region-mode">{regions.mode}</dd></div>
            <div><dt>{t('adm_infra_region', 'Bölge')}</dt><dd>{regions.region ?? t('adm_infra_default', 'Varsayılan')}</dd></div>
            {#if regions.primary}
              <div><dt>{t('adm_infra_primary', 'Yazma birincili')}</dt><dd>{regions.primary}</dd></div>
            {/if}
            {#if regions.standbys && regions.standbys.length > 0}
              <div><dt>{t('adm_infra_standbys', 'Yedekler')}</dt><dd>{regions.standbys.map((s) => s.region).join(', ')}</dd></div>
            {/if}
          </dl>
        {:else}
          <p class="muted">{t('adm_infra_unknown', 'Bilinmiyor')}</p>
        {/if}
      </section>

      <section class="infra-card" aria-label={t('adm_infra_release', 'Sürüm ve medya')}>
        <h3>{t('adm_infra_release', 'Sürüm ve medya')}</h3>
        <dl class="infra-dl">
          <div><dt>{t('adm_infra_version', 'Sürüm')}</dt><dd data-testid="infra-version">{stats.version}</dd></div>
          {#if mediasoup}
            <div>
              <dt>{t('adm_infra_sfu', 'Medya işçileri')}</dt>
              <dd data-testid="infra-sfu">
                {#if mediasoup.workers}
                  {mediasoup.workers.healthy ?? 0} / {mediasoup.workers.workers ?? 0}
                {:else}
                  {mediasoup.note ?? mediasoup.status}
                {/if}
              </dd>
            </div>
          {/if}
        </dl>
      </section>
    </div>

    {#if parts.length > 0}
      <section class="infra-card infra-parts" aria-label={t('adm_infra_components', 'Hizmet bileşenleri')}>
        <h3>{t('adm_infra_components', 'Hizmet bileşenleri')}</h3>
        <ul class="infra-list">
          {#each parts as part}
            <li>
              <span>{part.name ?? part.id ?? part.key}</span>
              <span class="infra-state">{part.state ?? part.status ?? 'ok'}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  {/if}
</div>

<style>
  .infra-wrap { display: flex; flex-direction: column; gap: 14px; }
  .infra-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .infra-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .infra-card { padding: 14px; border-radius: var(--radius-md, 8px); background: var(--bg-secondary); border: 1px solid var(--border-subtle); }
  .infra-card h3 { margin: 0 0 10px; font-size: var(--text-md, 14px); color: var(--text-primary); }
  .infra-dl { margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .infra-dl > div { display: flex; justify-content: space-between; gap: 8px; font-size: var(--text-sm, 13px); }
  .infra-dl dt { color: var(--text-muted); }
  .infra-dl dd { margin: 0; color: var(--text-primary); font-weight: 500; }
  .infra-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .infra-list li { display: flex; justify-content: space-between; font-size: var(--text-sm, 13px); }
  .infra-state { color: var(--text-muted); }
</style>
