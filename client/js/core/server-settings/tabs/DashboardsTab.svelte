<!-- client/js/core/server-settings/tabs/DashboardsTab.svelte — dashboards of a community (D10-20-07).
     Who may see the figures of a community puts dashboards together from tiles (server/routes/dashboards.ts). A tile
     only names what it shows: the figures are read when the dashboard is looked at, from the same places as the
     Analytics tab and with the rights of whoever looks; a channel's tasks come from the channel itself. Each change keeps
     the dashboard as it was (D10-20-10); an earlier version is brought back into the editor and kept only when saved. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch } from '../../api-fetch.ts';
  import { getAPI } from '../../globals.ts';
  import { BridgeRegistry } from '../../bridge-registry.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { localeTag, percent, t } from '../../i18n/reactive.svelte.ts';
  import { isStillCurrentServer, type ServerSettingsStore } from '../stores/serverSettingsStore.ts';
  import { editHistory, undoKeys } from '../../undo/edit-history.svelte.ts';

  let { store }: { store: ServerSettingsStore } = $props();

  type Kind = 'members' | 'active' | 'messages' | 'channels' | 'growth' | 'activity' | 'retention' | 'tasks' | 'note';
  interface Tile { id: string; kind: Kind; days?: 7 | 30 | 90; top?: number; channelId?: string; text?: string }
  interface Dashboard { id: string; name: string; tiles: Tile[]; version: number; updatedAt: number }
  interface Channel { _id: string; name?: string; type?: string }
  type Answer = { status: number; body: Record<string, unknown> };

  const KINDS: Kind[] = ['members', 'active', 'messages', 'channels', 'growth', 'activity', 'retention', 'tasks', 'note'];
  const TILES_MAX = 24;
  const NOTE_MAX = 500;
  const kindName = (kind: Kind): string => ({
    members: t('dash_kind_members'), active: t('dash_kind_active'), messages: t('dash_kind_messages'), channels: t('dash_kind_channels'),
    growth: t('dash_kind_growth'), activity: t('dash_kind_activity'), retention: t('dash_kind_retention'), tasks: t('dash_kind_tasks'), note: t('dash_kind_note'),
  })[kind];

  const serverId = $derived(String(store.serverId || ''));
  const nf = $derived(new Intl.NumberFormat(localeTag(), { maximumFractionDigits: 0 }));
  let dashboards = $state<Dashboard[]>([]);
  let openId = $state<string | null>(null);
  let editing = $state<{ id: string | null; name: string; tiles: Tile[]; version: number } | null>(null);
  let adding = $state<Kind>('members');
  let channels = $state<Channel[]>([]);
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  /** What the tiles of the open dashboard show, read when it is opened. */
  let figures = $state<Record<string, unknown>>({});
  let reading = $state(false);
  let reads = 0;
  type Earlier = { version: number; name: string; tiles: number; savedAt: number };
  /** The earlier versions of the dashboard being changed, when they are shown. */
  let versions = $state<Earlier[] | null>(null);
  // Every change of the dashboard being put together can be undone and redone (D10-20-09); its version is the server's.
  const history = editHistory(
    () => (editing ? { name: editing.name, tiles: editing.tiles } : null),
    (was) => { if (editing && was) { editing.name = was.name; editing.tiles = was.tiles; } },
  );
  const onKeydown = undoKeys(history);

  const open = $derived(dashboards.find((d) => d.id === openId) ?? null);
  const zone = (): string => encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const shown = (value: unknown): string => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? nf.format(value) : '–');
  const share = (value: unknown): string => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? percent(value) : '–');
  const newId = (): string => Math.random().toString(36).slice(2, 10) || 'tile';

  async function ask(method: string, path: string, body?: object): Promise<Answer> {
    try {
      const res = await apiFetch(`${getAPI()}/api${path}`, body
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error' } : { method, redirect: 'error' });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
  const base = (): string => `/servers/${encodeURIComponent(serverId)}/dashboards`;
  function why(a: Answer): string {
    if (a.status === 403) return t('dash_no_right');
    if (a.body.code === 'FULL') return t('dash_full');
    if (a.body.code === 'NAME_TAKEN') return t('dash_name_taken');
    if (a.body.code === 'CHANGED') return t('dash_changed');
    if (a.status === 400) return t('dash_invalid');
    return t('dash_failed');
  }

  async function load(): Promise<void> {
    if (!serverId || !isStillCurrentServer(serverId)) { loading = false; return; }
    const rows = BridgeRegistry.has('getCurrentServerChannels') ? BridgeRegistry.call<Channel[]>('getCurrentServerChannels') : [];
    channels = Array.isArray(rows) ? rows.filter((c) => ['text', 'announcement', undefined].includes(c.type)) : [];
    const a = await ask('GET', base());
    loading = false;
    if (!ok(a)) { error = why(a); return; }
    dashboards = (a.body.dashboards as Dashboard[]) ?? [];
    if (openId && !dashboards.some((d) => d.id === openId)) openId = null;
    if (open) void readFigures(open);
  }

  /** What the tiles show, each from where it lives. What cannot be read says so on its tile. */
  async function readFigures(board: Dashboard): Promise<void> {
    const mine = ++reads;
    reading = true;
    const sid = encodeURIComponent(serverId);
    const wants = new Set(board.tiles.map((tile) => tile.kind));
    const next: Record<string, unknown> = {};
    const get = async (key: string, path: string) => { const a = await ask('GET', path); next[key] = ok(a) ? a.body : null; };
    const jobs: Array<Promise<void>> = [];
    if (['members', 'active', 'messages', 'channels'].some((k) => wants.has(k as Kind))) jobs.push(get('summary', `/servers/${sid}/stats`));
    if (wants.has('activity')) jobs.push(get('activity', `/servers/${sid}/stats/activity?tz=${zone()}`));
    if (wants.has('retention')) jobs.push(get('retention', `/servers/${sid}/stats/retention`));
    for (const days of new Set(board.tiles.filter((tile) => tile.kind === 'growth').map((tile) => tile.days ?? 30))) {
      jobs.push(get(`growth:${days}`, `/servers/${sid}/stats/growth?days=${days}&tz=${zone()}`));
    }
    for (const channelId of new Set(board.tiles.flatMap((tile) => (tile.kind === 'tasks' && tile.channelId ? [tile.channelId] : [])))) {
      jobs.push(get(`tasks:${channelId}`, `/channels/${encodeURIComponent(channelId)}/tasks`));
    }
    await Promise.all(jobs);
    if (mine !== reads) return;
    figures = next;
    reading = false;
  }

  function show(board: Dashboard): void { openId = board.id; editing = null; error = ''; notice = ''; figures = {}; void readFigures(board); }
  function startNew(): void { openId = null; editing = { id: null, name: '', tiles: [], version: 0 }; versions = null; error = ''; notice = ''; history.reset(); }
  function edit(board: Dashboard): void { editing = { id: board.id, name: board.name, tiles: structuredClone($state.snapshot(board.tiles)) as Tile[], version: board.version }; versions = null; error = ''; notice = ''; history.reset(); }

  async function showVersions(): Promise<void> {
    if (!editing?.id) return;
    if (versions) { versions = null; return; }
    const a = await ask('GET', `${base()}/${encodeURIComponent(editing.id)}/versions`);
    if (!ok(a)) { error = why(a); return; }
    versions = Array.isArray(a.body.versions) ? a.body.versions as Earlier[] : [];
  }
  /** That version in the editor, as a step that can be undone; kept only when saved, as any change, from the version it was opened at. */
  async function bringBack(version: number): Promise<void> {
    if (!editing?.id) return;
    const a = await ask('GET', `${base()}/${encodeURIComponent(editing.id)}/versions/${version}`);
    if (!ok(a) || !editing) { error = why(a); return; }
    editing.name = String(a.body.name ?? '');
    editing.tiles = (Array.isArray(a.body.tiles) ? a.body.tiles : []) as Tile[];
    versions = null; error = '';
    notice = t('dash_version_back');
  }
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);

  function addTile(): void {
    if (!editing || editing.tiles.length >= TILES_MAX) return;
    const tile: Tile = { id: newId(), kind: adding };
    if (adding === 'growth') tile.days = 30;
    if (adding === 'channels') tile.top = 5;
    if (adding === 'tasks') tile.channelId = channels[0]?._id ?? '';
    if (adding === 'note') tile.text = '';
    editing.tiles.push(tile);
  }
  function move(at: number, by: -1 | 1): void {
    if (!editing) return;
    const to = at + by;
    if (to < 0 || to >= editing.tiles.length) return;
    const [tile] = editing.tiles.splice(at, 1);
    editing.tiles.splice(to, 0, tile!);
  }

  async function save(): Promise<void> {
    if (!editing || busy) return;
    if (!editing.name.trim()) { error = t('dash_needs_name'); return; }
    if (editing.tiles.some((tile) => tile.kind === 'tasks' && !tile.channelId)) { error = t('dash_needs_channel'); return; }
    busy = true; error = '';
    const words = { name: editing.name, tiles: $state.snapshot(editing.tiles) };
    const a = editing.id ? await ask('PUT', `${base()}/${encodeURIComponent(editing.id)}`, { ...words, version: editing.version }) : await ask('POST', base(), words);
    busy = false;
    if (!ok(a)) {
      error = why(a);
      // Changed meanwhile by somebody else: what is there now is shown, and what one was making stays to be made again.
      if (a.body.code === 'CHANGED' && editing) editing.version = Number((a.body.current as Dashboard | undefined)?.version ?? editing.version);
      return;
    }
    const saved = a.body as unknown as Dashboard;
    editing = null; notice = t('dash_saved');
    await load();
    const now = dashboards.find((d) => d.id === saved.id);
    if (now) show(now);
  }

  async function remove(board: Dashboard): Promise<void> {
    if (busy || !await confirmProductAction({ title: t('dash_delete'), message: board.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    busy = true;
    const a = await ask('DELETE', `${base()}/${encodeURIComponent(board.id)}`);
    busy = false;
    if (!ok(a) && a.status !== 404) { error = why(a); return; }
    openId = null; editing = null; notice = t('dash_deleted');
    await load();
  }

  type Summary = { memberCount?: number; activeUsers7d?: number; activeUsers30d?: number; totalMessages?: number; channelBreakdown?: Array<{ channelId: string; channelName: string; msgCount: number }> };
  type Growth = { joinSeries?: Array<{ day: string; newMembers: number }>; cumulativeSeries?: Array<{ day: string; totalMembers: number }> };
  type Activity = { peakHour?: { hour: number } | null; peakDay?: { dow: number } | null };
  type Retention = { dau?: number; wau?: number; mau?: number; dauMauRatio?: number };
  type Task = { status?: string; done?: boolean };
  const summary = $derived(figures.summary as Summary | null | undefined);
  const weekday = (dow: number): string => new Intl.DateTimeFormat(localeTag(), { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(1970, 0, 4 + dow));
  const channelName = (id: string | undefined): string => `#${channels.find((c) => c._id === id)?.name ?? id ?? ''}`;
  function tasksOf(id: string | undefined): { todo: number; doing: number; done: number } | null {
    const read = figures[`tasks:${id}`] as { tasks?: Task[] } | null | undefined;
    if (!read?.tasks) return null;
    const count = { todo: 0, doing: 0, done: 0 };
    for (const task of read.tasks) { const s = task.status ?? (task.done ? 'done' : 'todo'); if (s === 'doing' || s === 'done' || s === 'todo') count[s]++; }
    return count;
  }
  const growthOf = (days: number | undefined): Growth | null | undefined => figures[`growth:${days ?? 30}`] as Growth | null | undefined;

  onMount(() => { void load(); });
</script>

<svelte:window onkeydown={(e) => { if (editing) onKeydown(e); }} />

<section class="dash" aria-labelledby="dash-title">
  <header class="dash-head">
    <h3 id="dash-title">{t('dash_title')}</h3>
    <button type="button" class="primary" disabled={dashboards.length >= 10 || busy} onclick={startNew}>{t('dash_new')}</button>
  </header>
  <p class="dash-muted">{t('dash_about')}</p>
  {#if error}<p class="dash-error" role="alert">{error}</p>{/if}
  {#if notice}<p class="dash-notice" role="status">{notice}</p>{/if}
  {#if loading}
    <p class="dash-muted">{t('loading')}</p>
  {:else if editing}
    <form class="dash-edit" onsubmit={(e) => { e.preventDefault(); void save(); }}>
      <label>{t('dash_name')}<input maxlength="60" bind:value={editing.name} /></label>
      <ol class="dash-tiles">
        {#each editing.tiles as tile, at (tile.id)}
          <li>
            <strong>{kindName(tile.kind)}</strong>
            {#if tile.kind === 'growth'}
              <label>{t('dash_days')}<select bind:value={tile.days}>{#each [7, 30, 90] as days (days)}<option value={days}>{days}</option>{/each}</select></label>
            {:else if tile.kind === 'channels'}
              <label>{t('dash_top')}<input type="number" min="1" max="10" bind:value={tile.top} /></label>
            {:else if tile.kind === 'tasks'}
              <label>{t('channel')}<select bind:value={tile.channelId}>{#each channels as ch (ch._id)}<option value={ch._id}>#{ch.name ?? ch._id}</option>{/each}</select></label>
            {:else if tile.kind === 'note'}
              <label>{t('dash_kind_note')}<textarea rows="3" maxlength={NOTE_MAX} bind:value={tile.text}></textarea></label>
            {/if}
            <span class="dash-row">
              <button type="button" disabled={at === 0} aria-label={t('dash_up', undefined, { what: kindName(tile.kind) })} onclick={() => move(at, -1)}>↑</button>
              <button type="button" disabled={at === editing.tiles.length - 1} aria-label={t('dash_down', undefined, { what: kindName(tile.kind) })} onclick={() => move(at, 1)}>↓</button>
              <button type="button" aria-label={t('dash_remove_tile', undefined, { what: kindName(tile.kind) })} onclick={() => editing?.tiles.splice(at, 1)}>✕</button>
            </span>
          </li>
        {:else}
          <li class="dash-muted">{t('dash_no_tiles')}</li>
        {/each}
      </ol>
      <div class="dash-row">
        <label>{t('dash_add_what')}<select bind:value={adding}>{#each KINDS as kind (kind)}<option value={kind} disabled={kind === 'tasks' && !channels.length}>{kindName(kind)}</option>{/each}</select></label>
        <button type="button" disabled={editing.tiles.length >= TILES_MAX} onclick={addTile}>{t('dash_add')}</button>
      </div>
      {#if versions}
        <section class="dash-versions" aria-label={t('pg_versions')} data-testid="dashboard-versions">
          {#if !versions.length}<p class="dash-muted">{t('gc_no_versions')}</p>{/if}
          <ul>
            {#each versions as one (one.version)}
              <li>
                <span>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}
                  <small>{t('dash_version_row', undefined, { name: one.name, n: one.tiles })}</small></span>
                <button type="button" onclick={() => void bringBack(one.version)}>{t('pg_bring_back')}</button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      <div class="dash-row dash-foot">
        <button type="button" onclick={() => { editing = null; versions = null; error = ''; }}>{t('cancel')}</button>
        {#if editing.id}<button type="button" aria-expanded={!!versions} onclick={() => void showVersions()}>{t('pg_versions')}</button>{/if}
        <button type="button" disabled={!history.canUndo} aria-keyshortcuts="Control+Z Meta+Z" onclick={() => history.undo()}>{t('wr_undo')}</button>
        <button type="button" disabled={!history.canRedo} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onclick={() => history.redo()}>{t('wr_redo')}</button>
        <button type="submit" class="primary" disabled={busy}>{busy ? t('ui_saving') : t('save')}</button>
      </div>
    </form>
  {:else if open}
    <article class="dash-view" aria-labelledby="dash-open">
      <div class="dash-row">
        <button type="button" onclick={() => { openId = null; }}>← {t('dash_title')}</button>
        <h4 id="dash-open">{open.name}</h4>
        <button type="button" onclick={() => readFigures(open)} disabled={reading}>{t('dash_refresh')}</button>
        <button type="button" onclick={() => edit(open)}>{t('dash_edit')}</button>
        <button type="button" class="danger" onclick={() => remove(open)}>{t('msg_action_delete')}</button>
      </div>
      <div class="dash-grid" aria-busy={reading}>
        {#each open.tiles as tile (tile.id)}
          <section class="dash-tile" data-kind={tile.kind} aria-label={kindName(tile.kind)}>
            <h5>{tile.kind === 'tasks' ? `${kindName(tile.kind)} · ${channelName(tile.channelId)}` : kindName(tile.kind)}</h5>
            {#if tile.kind === 'note'}
              <p class="dash-note">{tile.text}</p>
            {:else if reading && !Object.keys(figures).length}
              <p class="dash-muted">…</p>
            {:else if tile.kind === 'members'}
              {#if summary}<p class="dash-big">{shown(summary.memberCount)}</p>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'active'}
              {#if summary}<p class="dash-big">{shown(summary.activeUsers7d)}</p><p class="dash-muted">{t('dash_active_30', undefined, { n: shown(summary.activeUsers30d) })}</p>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'messages'}
              {#if summary}<p class="dash-big">{shown(summary.totalMessages)}</p>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'channels'}
              {#if summary?.channelBreakdown}<ol>{#each summary.channelBreakdown.slice(0, tile.top ?? 5) as row (row.channelId)}<li>#{row.channelName} <span>{shown(row.msgCount)}</span></li>{/each}</ol>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'growth'}
              {@const g = growthOf(tile.days)}
              {#if g?.joinSeries}
                <p class="dash-big">+{shown(g.joinSeries.reduce((sum, d) => sum + (Number(d.newMembers) || 0), 0))}</p>
                <p class="dash-muted">{t('dash_growth_days', undefined, { days: tile.days ?? 30 })}</p>
              {:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'activity'}
              {@const a = figures.activity as Activity | null | undefined}
              {#if a}<p>{a.peakHour ? t('dash_peak_hour', undefined, { hour: `${String(a.peakHour.hour).padStart(2, '0')}:00` }) : t('dash_nobody_wrote')}</p>{#if a.peakDay}<p class="dash-muted">{t('dash_peak_day', undefined, { day: weekday(a.peakDay.dow) })}</p>{/if}{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'retention'}
              {@const r = figures.retention as Retention | null | undefined}
              {#if r}<p class="dash-big">{share(r.dauMauRatio)}</p><p class="dash-muted">{t('dash_retention_line', undefined, { dau: shown(r.dau), wau: shown(r.wau), mau: shown(r.mau) })}</p>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {:else if tile.kind === 'tasks'}
              {@const c = tasksOf(tile.channelId)}
              {#if c}<p>{t('ws_todo', 'Yapılacak')}: {shown(c.todo)} · {t('ws_doing', 'Sürüyor')}: {shown(c.doing)} · {t('ws_done', 'Bitti')}: {shown(c.done)}</p>{:else}<p class="dash-muted">{t('dash_unread')}</p>{/if}
            {/if}
          </section>
        {:else}
          <p class="dash-muted">{t('dash_no_tiles')}</p>
        {/each}
      </div>
    </article>
  {:else}
    <ul class="dash-list">
      {#each dashboards as board (board.id)}
        <li><button type="button" class="dash-open" onclick={() => show(board)}>{board.name}</button><span class="dash-muted">{t('dash_tiles_n', undefined, { n: board.tiles.length })}</span></li>
      {:else}
        <li class="dash-muted">{t('dash_none')}</li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .dash { display: flex; flex-direction: column; gap: 12px; }
  .dash-head, .dash-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .dash-head h3, .dash-row h4 { margin: 0; flex: 1; }
  .dash-muted { color: var(--text-muted); margin: 0; }
  .dash-versions ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .dash-versions li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
  .dash-versions small { display: block; color: var(--text-muted); }
  .dash-error { color: var(--danger, #e5484d); margin: 0; }
  .dash-notice { color: var(--success, #30a46c); margin: 0; }
  .dash-list, .dash-tiles { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .dash-list li, .dash-tiles li { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 6px 8px; border: 1px solid var(--border-subtle, rgba(127,127,127,.25)); border-radius: 8px; }
  /* Buttons and fields as large as the rest of the settings, so that each can be hit (WCAG 2.5.8). */
  .dash button, .dash input, .dash select, .dash textarea { min-height: 32px; font: inherit; color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--bg-input); }
  .dash input, .dash select, .dash textarea { padding: 5px 8px; min-width: 0; max-width: 100%; }
  .dash button { padding: 5px 12px; background: var(--bg-3); cursor: pointer; }
  .dash button:disabled { opacity: .55; cursor: not-allowed; }
  .dash button.primary { color: var(--text-on-solid); background: var(--brand-ink); border-color: transparent; font-weight: 700; }
  .dash button.danger { color: var(--danger-text); background: var(--danger-bg); }
  .dash .dash-open { background: none; border: 0; color: var(--text-link, inherit); cursor: pointer; font: inherit; padding: 0 2px; text-align: start; overflow-wrap: anywhere; }
  .dash-edit { display: flex; flex-direction: column; gap: 10px; }
  .dash-edit label { display: flex; flex-direction: column; gap: 4px; }
  .dash-foot { justify-content: flex-end; }
  .dash-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; }
  .dash-tile { border: 1px solid var(--border-subtle, rgba(127,127,127,.25)); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 4px; min-height: 84px; }
  .dash-tile h5 { margin: 0; font-size: var(--text-sm); text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted); }
  .dash-tile ol { margin: 0; padding-left: 18px; }
  .dash-tile ol span { color: var(--text-muted); }
  .dash-big { font-size: calc(26px * var(--font-scale, 1)); font-weight: 700; margin: 0; }
  .dash-note { white-space: pre-wrap; margin: 0; }
</style>
