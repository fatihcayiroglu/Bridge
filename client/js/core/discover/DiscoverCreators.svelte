<!-- client/js/core/discover/DiscoverCreators.svelte — people who asked to be found as creators (D10-14-03).
     Newest listing first; a search reads names and the words of the creator profile. Links open outside the app
     without telling the page where the person came from, and are marked as the creator's own. -->
<script lang="ts">
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { fetchCreators, type ApiFetch, type FoundCreator } from './discover-more.ts';

  interface Props {
    request: ApiFetch;
    base: string;
    joining: ReadonlySet<string>;
    onJoin: (serverId: string) => Promise<boolean>;
    onPreview: (serverId: string) => void;
    assetUrl: (value: unknown) => string;
  }
  let { request, base, joining, onJoin, onPreview, assetUrl }: Props = $props();

  let creators = $state<FoundCreator[]>([]);
  let next = $state<string | null>(null);
  let loading = $state(true);
  let more = $state(false);
  let failed = $state(false);
  let query = $state('');
  let seq = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  async function load(append = false): Promise<void> {
    const mine = ++seq;
    if (append) more = true; else loading = true;
    failed = false;
    try {
      const page = await fetchCreators(request, base, query, append ? next : null);
      if (mine !== seq) return;
      const seen = new Set(append ? creators.map((c) => c.id) : []);
      creators = [...(append ? creators : []), ...page.creators.filter((c) => !seen.has(c.id))];
      next = page.next;
    } catch {
      if (mine === seq) failed = true;
    } finally {
      if (mine === seq) { loading = false; more = false; }
    }
  }

  $effect(() => {
    void load();
    return () => clearTimeout(debounce);
  });

  function onInput(event: Event): void {
    query = (event.target as HTMLInputElement).value;
    clearTimeout(debounce);
    debounce = setTimeout(() => void load(), 300);
  }

  let joined = $state<Set<string>>(new Set());
  async function join(serverId: string): Promise<void> {
    if (await onJoin(serverId)) joined = new Set(joined).add(serverId);
  }
</script>

<section class="dcr-root" aria-labelledby="dcr-title" data-testid="discover-creators">
  <h2 id="dcr-title" class="dcr-title">{t('dscr_title')}</h2>
  <p class="dcr-sub">{t('dscr_sub')}</p>
  <input type="search" class="dcr-search" maxlength="80" value={query} oninput={onInput}
    aria-label={t('dscr_search')} placeholder={t('dscr_search')} data-testid="discover-creators-search" />

  {#if loading}
    <p class="dcr-note" role="status">{t('sec_loading')}</p>
  {:else if failed && !creators.length}
    <div class="dcr-note">
      <p role="alert">{t('dscr_failed')}</p>
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load()}>{t('retry')}</button>
    </div>
  {:else if !creators.length}
    <p class="dcr-note" data-testid="discover-creators-empty">{query.trim() ? t('dscr_none_query') : t('dscr_none')}</p>
  {:else}
    <ul class="dcr-grid">
      {#each creators as c (c.id)}
        {@const avatar = assetUrl(c.avatarUrl)}
        <li class="dcr-card" data-testid="discover-creator">
          <div class="dcr-head">
            {#if avatar}
              <img src={avatar} alt="" class="dcr-avatar" loading="lazy" />
            {:else}
              <span class="dcr-avatar dcr-letter" style:background={c.avatarColor ?? undefined} aria-hidden="true">{c.displayName[0]}</span>
            {/if}
            <div class="dcr-who">
              <span class="dcr-name">{c.name || c.displayName}</span>
              <span class="dcr-handle">@{c.username}</span>
            </div>
          </div>
          {#if c.headline}<p class="dcr-headline">{c.headline}</p>{/if}
          {#if c.bio}<p class="dcr-bio">{c.bio}</p>{/if}
          {#if c.fields.length}
            <dl class="dcr-fields">
              {#each c.fields as f (f.label)}<div><dt>{f.label}</dt><dd>{f.value}</dd></div>{/each}
            </dl>
          {/if}
          {#if c.links.length}
            <ul class="dcr-links" aria-label={t('dscr_links')}>
              {#each c.links as l (l.url)}
                <li><a href={l.url} target="_blank" rel="noopener noreferrer nofollow ugc">{l.label}</a></li>
              {/each}
            </ul>
          {/if}
          {#if c.communities.length}
            <p class="dcr-runs">{t('dscr_runs')}</p>
            <ul class="dcr-communities">
              {#each c.communities as s (s._id)}
                {@const icon = assetUrl(s.iconUrl)}
                <li>
                  {#if icon}<img src={icon} alt="" class="dcr-icon" loading="lazy" />{/if}
                  <button type="button" class="dcr-link" onclick={() => onPreview(s._id)}>{s.name}</button>
                  <span class="dcr-count">{t('dsev_members', undefined, { count: s.memberCount.toLocaleString(localeTag()) })}</span>
                  {#if joined.has(s._id)}
                    <span class="dcr-in">{t('dsev_member')}</span>
                  {:else}
                    <button type="button" class="btn btn-secondary btn-sm" disabled={joining.has(s._id)}
                      aria-label={t('dsev_join_for', undefined, { name: s.name })} onclick={() => void join(s._id)}>{t('disc_join')}</button>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
    {#if failed}<p class="dcr-note" role="alert">{t('dscr_failed')}</p>{/if}
    {#if next}
      <button type="button" class="btn btn-secondary dcr-more" disabled={more} onclick={() => void load(true)}>
        {more ? t('sec_loading') : t('dscr_more')}
      </button>
    {/if}
  {/if}
</section>

<style>
  .dcr-root { padding: 4px 24px 24px; }
  .dcr-title { margin: 8px 0 2px; font-size: var(--text-lg-p); color: var(--text-primary, #e4e6eb); }
  .dcr-sub, .dcr-note { margin: 0 0 12px; font-size: var(--text-sm-p); color: var(--text-muted, #6d6f78); }
  .dcr-search { width: 100%; max-width: 420px; margin-bottom: 14px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); background: var(--bg-input, #1e1f22); color: var(--text-primary, #e4e6eb); }
  .dcr-grid { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  .dcr-card { padding: 14px; border-radius: 10px; background: var(--bg-secondary, #2b2d31); min-width: 0; }
  .dcr-head { display: flex; gap: 10px; align-items: center; }
  .dcr-avatar { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; flex: 0 0 auto; }
  .dcr-letter { display: inline-grid; place-items: center; background: var(--bg-tertiary, #1e1f22); color: var(--text-normal); font-weight: 600; }
  .dcr-who { min-width: 0; display: flex; flex-direction: column; }
  .dcr-name { font-weight: 600; color: var(--text-primary, #e4e6eb); overflow-wrap: anywhere; }
  .dcr-handle { font-size: var(--text-sm); color: var(--text-muted, #6d6f78); overflow-wrap: anywhere; }
  .dcr-headline { margin: 8px 0 0; font-size: var(--text-sm-p); font-weight: 600; color: var(--text-secondary, #b5bac1); }
  .dcr-bio { margin: 4px 0 0; font-size: var(--text-sm-p); color: var(--text-secondary, #b5bac1); overflow-wrap: anywhere; }
  .dcr-fields { margin: 8px 0 0; display: grid; gap: 2px; font-size: var(--text-sm); }
  .dcr-fields div { display: flex; gap: 6px; }
  .dcr-fields dt { color: var(--text-muted, #6d6f78); }
  .dcr-fields dd { margin: 0; color: var(--text-secondary, #b5bac1); overflow-wrap: anywhere; }
  .dcr-links { list-style: none; margin: 8px 0 0; padding: 0; display: flex; gap: 10px; flex-wrap: wrap; font-size: var(--text-sm-p); }
  .dcr-links a { color: var(--text-link, #00a8fc); }
  .dcr-runs { margin: 10px 0 4px; font-size: var(--text-sm); color: var(--text-muted, #6d6f78); }
  .dcr-communities { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .dcr-communities li { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: var(--text-sm-p); }
  .dcr-icon { width: 20px; height: 20px; border-radius: 5px; object-fit: cover; }
  .dcr-link { border: 0; background: none; padding: 0; font: inherit; color: var(--text-link, #00a8fc); cursor: pointer; }
  .dcr-count { font-size: var(--text-sm); color: var(--text-muted, #6d6f78); }
  .dcr-communities .btn, .dcr-in { margin-left: auto; }
  .dcr-in { font-size: var(--text-sm); color: var(--success, #23a55a); }
  .dcr-more { margin-top: 14px; }
  @media (max-width: 600px) { .dcr-root { padding: 4px 12px 16px; } }
</style>
