<script lang="ts">
  // client/js/core/settings/tabs/MediaTab.svelte — Settings > Media (D10-21-04/05/06/08): the person's own playlists
  // and albums, and the play history they may keep. Bridge keeps links only: each opens with its own provider, and only
  // a picture that is a file of Bridge is shown here, so that no other site learns who looks at an album.
  import { onMount } from 'svelte';
  import { t, localeTag } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { ask, ok, refusalOf, openable, isPicture, hostOf, historyLink, type Collection, type HistoryLine, type Item, type Kind } from '../../media/media-library.ts';

  let collections = $state<Collection[] | null>(null);
  let open = $state<Collection | null>(null);
  let draft = $state<{ name: string; items: Item[] } | null>(null);
  let newName = $state('');
  let newKind = $state<Kind>('playlist');
  let addUrl = $state('');
  let addTitle = $state('');
  let history = $state<{ on: boolean; lines: HistoryLine[] } | null>(null);
  let busy = $state(false);
  let problem = $state('');
  let said = $state('');

  const when = (at: number): string => new Date(at).toLocaleString(localeTag(), { dateStyle: 'medium', timeStyle: 'short' });
  const kindName = (k: Kind): string => (k === 'album' ? t('ml_album') : t('ml_playlist'));
  const tell = (words: string): void => { problem = ''; said = words; };
  const fail = (r: Parameters<typeof refusalOf>[0]): void => { said = ''; problem = refusalOf(r); };

  async function load(): Promise<void> {
    const [c, h] = await Promise.all([ask('GET', '/account/media/collections'), ask('GET', '/account/media/history')]);
    if (ok(c)) collections = (c.body.collections as Collection[]) ?? []; else { collections = collections ?? []; fail(c); }
    if (ok(h)) history = { on: Boolean(h.body.on), lines: (h.body.lines as HistoryLine[]) ?? [] }; else if (ok(c)) fail(h);
  }
  onMount(() => { void load(); });

  async function make(): Promise<void> {
    const name = newName.trim();
    if (!name || busy) return;
    busy = true;
    const r = await ask('POST', '/account/media/collections', { kind: newKind, name, items: [] });
    busy = false;
    if (!ok(r)) return fail(r);
    newName = '';
    collections = [r.body as unknown as Collection, ...(collections ?? [])];
    show(r.body as unknown as Collection);
    tell(t('ml_made'));
  }

  function show(c: Collection): void {
    open = c; draft = { name: c.name, items: c.items.map((i) => ({ ...i })) }; addUrl = ''; addTitle = '';
  }

  function addItem(): void {
    if (!draft || !addUrl.trim()) return;
    if (!openable(addUrl.trim())) { said = ''; problem = t('ml_item_invalid'); return; }
    draft.items = [...draft.items, { url: addUrl.trim(), title: addTitle.trim() || null }];
    addUrl = ''; addTitle = ''; problem = '';
  }
  function move(index: number, by: number): void {
    if (!draft) return;
    const to = index + by;
    if (to < 0 || to >= draft.items.length) return;
    const items = [...draft.items];
    [items[index], items[to]] = [items[to]!, items[index]!];
    draft.items = items;
  }
  const drop = (index: number): void => { if (draft) draft.items = draft.items.filter((_, i) => i !== index); };

  async function save(): Promise<void> {
    if (!open || !draft || busy) return;
    busy = true;
    const r = await ask('PUT', `/account/media/collections/${encodeURIComponent(open.id)}`, {
      revision: open.revision, name: draft.name.trim(), items: draft.items.map((i) => ({ url: i.url, title: i.title })),
    });
    busy = false;
    if (r.status === 409 && r.body.current) {
      const now = r.body.current as Collection;
      collections = (collections ?? []).map((c) => (c.id === now.id ? now : c));
      show(now);
      return fail(r);
    }
    if (!ok(r)) return fail(r);
    const saved = r.body as unknown as Collection;
    collections = (collections ?? []).map((c) => (c.id === saved.id ? saved : c));
    show(saved);
    tell(t('ml_saved'));
  }

  async function remove(c: Collection): Promise<void> {
    const yes = await confirmProductAction({ title: t('ml_remove_title', undefined, { name: c.name }), message: c.channelId ? t('ml_remove_shared') : t('ml_remove_message'), confirmLabel: t('ml_remove'), tone: 'danger' });
    if (!yes) return;
    const r = await ask('DELETE', `/account/media/collections/${encodeURIComponent(c.id)}`);
    if (!ok(r)) return fail(r);
    collections = (collections ?? []).filter((x) => x.id !== c.id);
    if (open?.id === c.id) { open = null; draft = null; }
    tell(t('ml_removed'));
  }

  async function setHistory(on: boolean): Promise<void> {
    if (busy) return;
    if (!on && history?.lines.length) {
      const yes = await confirmProductAction({ title: t('ml_history_off_title'), message: t('ml_history_off_message'), confirmLabel: t('ml_history_off'), tone: 'danger' });
      if (!yes) return;
    }
    busy = true;
    const r = await ask('PUT', '/account/media/history', { on });
    busy = false;
    if (!ok(r)) return fail(r);
    history = { on, lines: on ? history?.lines ?? [] : [] };
    tell(on ? t('ml_history_on_said') : t('ml_history_off_said'));
  }

  async function clearHistory(): Promise<void> {
    const yes = await confirmProductAction({ title: t('ml_clear_title'), message: t('ml_clear_message'), confirmLabel: t('ml_clear'), tone: 'danger' });
    if (!yes) return;
    const r = await ask('DELETE', '/account/media/history');
    if (!ok(r)) return fail(r);
    history = { on: history?.on ?? true, lines: [] };
    tell(t('ml_cleared'));
  }
</script>

<section class="ml" aria-labelledby="ml-title">
  <h2 id="ml-title">{t('ml_title')}</h2>
  <p class="ml-muted">{t('ml_help')}</p>
  {#if problem}<p class="ml-problem" role="alert">{problem}</p>{/if}
  {#if said}<p class="ml-said" role="status">{said}</p>{/if}

  {#if collections === null}<p class="ml-muted" role="status">{t('loading')}</p>
  {:else}
    <form class="ml-row" onsubmit={(e) => { e.preventDefault(); void make(); }}>
      <label>{t('ml_new_name')}<input maxlength="80" bind:value={newName} /></label>
      <label>{t('ml_kind')}<select bind:value={newKind}><option value="playlist">{t('ml_playlist')}</option><option value="album">{t('ml_album')}</option></select></label>
      <button type="submit" disabled={busy || !newName.trim()}>{t('ml_make')}</button>
    </form>
    {#if !collections.length}<p class="ml-muted">{t('ml_none')}</p>{/if}
    <ul class="ml-list">{#each collections as c (c.id)}
      <li><button type="button" class="ml-open" aria-pressed={open?.id === c.id} onclick={() => show(c)}><strong>{c.name}</strong> <small>{kindName(c.kind)} · {t('ml_count', undefined, { count: c.items.length })}{#if c.channelId} · {t('ml_shared')}{/if}</small></button>
        <button type="button" class="danger" onclick={() => void remove(c)}>{t('ml_remove')}</button></li>
    {/each}</ul>

    {#if open && draft}
      <section class="ml-edit" aria-label={open.name}>
        <label>{t('ml_name')}<input maxlength="80" bind:value={draft.name} /></label>
        {#if !draft.items.length}<p class="ml-muted">{t('ml_empty')}</p>{/if}
        <ol>{#each draft.items as item, i (item.url + i)}
          {@const href = openable(item.url)}
          <li>
            {#if open.kind === 'album' && isPicture(item.url)}<img src={item.url} alt={item.title ?? ''} loading="lazy" />{/if}
            <span>{#if href}<a {href} target="_blank" rel="noopener noreferrer">{item.title ?? item.url}</a>{:else}{item.title ?? item.url}{/if} <small>{hostOf(item.url)}</small></span>
            <span class="ml-actions">
              <button type="button" disabled={i === 0} aria-label={t('ml_up', undefined, { name: item.title ?? item.url })} onclick={() => move(i, -1)}>↑</button>
              <button type="button" disabled={i === draft.items.length - 1} aria-label={t('ml_down', undefined, { name: item.title ?? item.url })} onclick={() => move(i, 1)}>↓</button>
              <button type="button" aria-label={t('ml_drop', undefined, { name: item.title ?? item.url })} onclick={() => drop(i)}>✕</button>
            </span>
          </li>
        {/each}</ol>
        <form class="ml-row" onsubmit={(e) => { e.preventDefault(); addItem(); }}>
          <label>{t('ml_link')}<input bind:value={addUrl} maxlength="2000" inputmode="url" placeholder="https://" /></label>
          <label>{t('ml_item_title')}<input bind:value={addTitle} maxlength="200" /></label>
          <button type="submit" disabled={!addUrl.trim() || draft.items.length >= 200}>{t('ml_add')}</button>
        </form>
        <div class="ml-row ml-end"><button type="button" onclick={() => { open = null; draft = null; }}>{t('cancel')}</button><button type="button" class="main" disabled={busy || !draft.name.trim()} onclick={() => void save()}>{busy ? t('ui_saving') : t('save')}</button></div>
      </section>
    {/if}
  {/if}

  <h3>{t('ml_history')}</h3>
  <p class="ml-muted">{t('ml_history_help')}</p>
  {#if history}
    <label class="ml-check"><input type="checkbox" checked={history.on} disabled={busy} onchange={(e) => { const box = e.currentTarget as HTMLInputElement; void setHistory(box.checked).then(() => { box.checked = history?.on ?? false; }); }} />{t('ml_history_keep')}</label>
    {#if history.on}
      {#if !history.lines.length}<p class="ml-muted">{t('ml_history_empty')}</p>
      {:else}
        <ul class="ml-list">{#each history.lines as line, i (i)}
          {@const href = historyLink(line)}
          <li><span>{#if href}<a {href} target="_blank" rel="noopener noreferrer">{line.title ?? (line.source === 'watch' ? t('ml_watch_video') : line.ref)}</a>{:else}{line.title ?? line.ref}{/if} <small>{line.source === 'watch' ? t('ml_watched_together') : hostOf(line.ref)} · <time datetime={new Date(line.at).toISOString()}>{when(line.at)}</time></small></span></li>
        {/each}</ul>
        <button type="button" class="danger" onclick={() => void clearHistory()}>{t('ml_clear')}</button>
      {/if}
    {/if}
  {/if}
</section>

<style>
.ml{display:grid;gap:10px}
.ml h2{margin:0;font-size:var(--type-title)}
.ml h3{margin:12px 0 0;font-size:var(--text-base)}
.ml-muted,.ml small{margin:0;color:var(--text-muted);font-size:var(--text-sm)}
.ml-problem{margin:0;color:var(--danger-text)}
.ml-said{margin:0;color:var(--text-secondary)}
.ml-row{display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px}
.ml-row label{display:grid;gap:4px;flex:1;min-width:160px;font-size:var(--text-sm);color:var(--text-muted)}
.ml-end{justify-content:flex-end}
.ml input,.ml select{box-sizing:border-box;width:100%;padding:8px 9px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-input);color:var(--text-primary);font:inherit}
.ml-check{display:flex;align-items:center;gap:8px;min-height:32px}
.ml-check input{width:auto}
.ml button{padding:7px 10px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-3);color:var(--text-secondary);font:inherit;cursor:pointer}
.ml button.main{border:0;background:var(--brand-ink);color:var(--text-on-solid);font-weight:700}
.ml button.danger{color:var(--danger)}
.ml button:disabled{opacity:.55;cursor:not-allowed}
.ml-list,.ml-edit ol{display:grid;gap:6px;margin:0;padding:0;list-style:none}
.ml-edit ol{list-style:decimal inside}
.ml-list li,.ml-edit li{display:flex;align-items:center;justify-content:space-between;gap:8px}
.ml-open{flex:1;text-align:left}
.ml-open[aria-pressed="true"]{border-color:var(--brand)}
.ml-edit{display:grid;gap:8px;padding:12px;border:1px solid var(--border);border-radius:var(--radius-surface);background:var(--bg-1)}
.ml-edit img{width:56px;height:56px;object-fit:cover;border-radius:var(--radius-control)}
.ml-actions{display:flex;gap:4px}
.ml a{color:var(--text-link, var(--brand))}
</style>
