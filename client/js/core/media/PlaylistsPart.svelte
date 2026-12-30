<!-- client/js/core/media/PlaylistsPart.svelte — playlists shared to a channel (D10-21-04). Whoever reads the channel
     sees them; their owner shares one of their own or takes it out, and so may someone who manages messages. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { ask, ok, refusalOf, openable, hostOf, type Collection, type Shared } from './media-library.ts';

  interface Props { channelId: string; changed?: number }
  let { channelId, changed = 0 }: Props = $props();

  let lists = $state<Shared[] | null>(null);
  let moderate = $state(false);
  let mine = $state<Collection[]>([]);
  let pick = $state('');
  let busy = $state(false);
  let problem = $state('');
  let said = $state('');

  const path = (): string => `/channels/${encodeURIComponent(channelId)}/playlists`;
  async function load(): Promise<void> {
    const [shared, own] = await Promise.all([ask('GET', path()), ask('GET', '/account/media/collections')]);
    if (!ok(shared)) { lists = lists ?? []; said = ''; problem = refusalOf(shared); return; }
    lists = (shared.body.playlists as Shared[]) ?? [];
    moderate = Boolean(shared.body.moderate);
    if (ok(own)) mine = ((own.body.collections as Collection[]) ?? []).filter((c) => c.kind === 'playlist' && c.channelId !== channelId);
    if (pick && !mine.some((c) => c.id === pick)) pick = '';
  }
  onMount(() => { void load(); });
  let seen = 0;
  $effect(() => { if (changed !== seen) { seen = changed; void load(); } });

  async function share(): Promise<void> {
    if (!pick || busy) return;
    busy = true;
    const r = await ask('PUT', `${path()}/${encodeURIComponent(pick)}`);
    busy = false;
    if (!ok(r)) { said = ''; problem = refusalOf(r); return; }
    pick = ''; problem = ''; said = t('mlc_shared_said');
    await load();
  }
  async function takeOut(list: Shared): Promise<void> {
    if (busy) return;
    busy = true;
    const r = await ask('DELETE', `${path()}/${encodeURIComponent(list.id)}`);
    busy = false;
    if (!ok(r)) { said = ''; problem = refusalOf(r); return; }
    problem = ''; said = t('mlc_taken_said');
    await load();
  }
</script>

<section class="mlc" aria-label={t('mlc_tab')}>
  <p class="mlc-muted">{t('mlc_help')}</p>
  {#if problem}<p class="mlc-problem" role="alert">{problem}</p>{/if}
  {#if said}<p role="status">{said}</p>{/if}
  {#if lists === null}<p class="mlc-muted" role="status">{t('loading')}</p>
  {:else}
    {#if !lists.length}<p class="mlc-muted">{t('mlc_none')}</p>{/if}
    {#each lists as list (list.id)}
      <article class="mlc-list">
        <header><h4>{list.name}</h4><small>{t('mlc_by', undefined, { name: list.ownerName })}</small>
          {#if list.mine || moderate}<button type="button" disabled={busy} onclick={() => void takeOut(list)}>{t('mlc_take_out')}</button>{/if}</header>
        <ol>{#each list.items as item, i (item.url + i)}
          {@const href = openable(item.url)}
          <li>{#if href}<a {href} target="_blank" rel="noopener noreferrer">{item.title ?? item.url}</a>{:else}{item.title ?? item.url}{/if} <small>{hostOf(item.url)}</small></li>
        {/each}</ol>
      </article>
    {/each}
    {#if mine.length}
      <form class="mlc-share" onsubmit={(e) => { e.preventDefault(); void share(); }}>
        <label>{t('mlc_share_label')}<select bind:value={pick}><option value="">—</option>{#each mine as c (c.id)}<option value={c.id}>{c.name}</option>{/each}</select></label>
        <button type="submit" disabled={busy || !pick}>{t('mlc_share')}</button>
      </form>
    {:else}<p class="mlc-muted">{t('mlc_no_own')}</p>{/if}
  {/if}
</section>

<style>
.mlc{display:grid;gap:10px}
.mlc-muted,.mlc small{margin:0;color:var(--text-muted);font-size:var(--text-sm)}
.mlc-problem{margin:0;color:var(--danger-text)}
.mlc-list{padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-surface);background:var(--bg-1)}
.mlc-list header{display:flex;align-items:baseline;gap:8px}
.mlc-list h4{margin:0;font-size:var(--text-base)}
.mlc-list header button{margin-left:auto}
.mlc-list ol{margin:6px 0 0;padding-left:20px}
.mlc-share{display:flex;align-items:flex-end;gap:8px}
.mlc-share label{display:grid;gap:4px;flex:1;font-size:var(--text-sm);color:var(--text-muted)}
.mlc select{padding:8px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-input);color:var(--text-primary);font:inherit}
.mlc button{padding:7px 10px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-3);color:var(--text-secondary);font:inherit;cursor:pointer}
.mlc button:disabled{opacity:.55;cursor:not-allowed}
.mlc a{color:var(--text-link, var(--brand))}
</style>
