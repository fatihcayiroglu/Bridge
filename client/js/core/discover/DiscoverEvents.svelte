<!-- client/js/core/discover/DiscoverEvents.svelte — upcoming events across the communities listed in Discover (D10-14-02).
     Only what the server gives: no place, organiser or attendee. Grouped by the person's own day, soonest first. -->
<script lang="ts">
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { byDay, fetchEvents, type ApiFetch, type FoundEvent } from './discover-more.ts';

  interface Props {
    request: ApiFetch;
    base: string;
    category: string;
    joining: ReadonlySet<string>;
    onJoin: (serverId: string) => Promise<boolean>;
    onPreview: (serverId: string) => void;
    assetUrl: (value: unknown) => string;
  }
  let { request, base, category, joining, onJoin, onPreview, assetUrl }: Props = $props();

  let events = $state<FoundEvent[]>([]);
  let loading = $state(true);
  let failed = $state(false);
  let seq = 0;

  async function load(): Promise<void> {
    const mine = ++seq;
    loading = true;
    failed = false;
    try {
      const found = await fetchEvents(request, base, category);
      if (mine === seq) events = found;
    } catch {
      if (mine === seq) failed = true;
    } finally {
      if (mine === seq) loading = false;
    }
  }

  $effect(() => {
    void category;
    void load();
  });

  // Joined from here: shown as joined at once, the list itself is the server's.
  let joined = $state<Set<string>>(new Set());
  async function join(serverId: string): Promise<void> {
    if (await onJoin(serverId)) joined = new Set(joined).add(serverId);
  }

  const dayKey = (at: number): string => new Date(at).toLocaleDateString('en-CA');
  const days = $derived(byDay(events, dayKey));
  const dayLabel = (at: number): string =>
    new Intl.DateTimeFormat(localeTag(), { weekday: 'long', day: 'numeric', month: 'long' }).format(at);
  const timeLabel = (at: number): string => new Intl.DateTimeFormat(localeTag(), { hour: 'numeric', minute: '2-digit' }).format(at);
</script>

<section class="dev-root" aria-labelledby="dev-title" data-testid="discover-events">
  <h2 id="dev-title" class="dev-title">{t('dsev_title')}</h2>
  <p class="dev-sub">{t('dsev_sub')}</p>

  {#if loading}
    <p class="dev-note" role="status">{t('sec_loading')}</p>
  {:else if failed}
    <div class="dev-note">
      <p role="alert">{t('dsev_failed')}</p>
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load()}>{t('retry')}</button>
    </div>
  {:else if !events.length}
    <p class="dev-note" data-testid="discover-events-empty">{category ? t('dsev_none_category') : t('dsev_none')}</p>
  {:else}
    {#each days as group (group.day)}
      <h3 class="dev-day">{dayLabel(group.events[0]!.startsAt)}</h3>
      <ul class="dev-list">
        {#each group.events as e (e.id + e.startsAt)}
          {@const icon = assetUrl(e.community.iconUrl)}
          <li class="dev-card" data-testid="discover-event">
            <div class="dev-time">
              <time datetime={new Date(e.startsAt).toISOString()}>{timeLabel(e.startsAt)}</time>
              {#if e.endsAt}<span class="dev-end">– {timeLabel(e.endsAt)}</span>{/if}
            </div>
            <div class="dev-body">
              <p class="dev-name">{e.title}</p>
              {#if e.description}<p class="dev-desc">{e.description}</p>{/if}
              <p class="dev-meta">
                {#if e.recurring}<span class="dev-tag">{t('dsev_recurring')}</span>{/if}
                {#if e.going}<span>{t('dsev_going', undefined, { count: e.going.toLocaleString(localeTag()) })}</span>{/if}
              </p>
              <div class="dev-community">
                {#if icon}<img src={icon} alt="" class="dev-icon" loading="lazy" />{:else}<span class="dev-icon dev-letter" aria-hidden="true">{e.community.name[0]}</span>{/if}
                <button type="button" class="dev-link" onclick={() => onPreview(e.community._id)}
                  aria-label={t('dsev_open_community', undefined, { name: e.community.name })}>{e.community.name}</button>
                <span class="dev-count">{t('dsev_members', undefined, { count: e.community.memberCount.toLocaleString(localeTag()) })}</span>
                {#if e.member || joined.has(e.community._id)}
                  <span class="dev-in">{t('dsev_member')}</span>
                {:else}
                  <button type="button" class="btn btn-primary btn-sm" disabled={joining.has(e.community._id)}
                    aria-label={t('dsev_join_for', undefined, { name: e.community.name })}
                    onclick={() => void join(e.community._id)}>{t('disc_join')}</button>
                {/if}
              </div>
            </div>
          </li>
        {/each}
      </ul>
    {/each}
  {/if}
</section>

<style>
  .dev-root { padding: 4px 24px 24px; }
  .dev-title { margin: 8px 0 2px; font-size: var(--text-lg-p); color: var(--text-primary, #e4e6eb); }
  .dev-sub, .dev-note { margin: 0 0 14px; font-size: var(--text-sm-p); color: var(--text-muted, #6d6f78); }
  .dev-day { margin: 18px 0 8px; font-size: var(--text-sm-p); text-transform: capitalize; color: var(--text-secondary, #b5bac1); }
  .dev-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .dev-card { display: grid; grid-template-columns: 92px 1fr; gap: 12px; padding: 12px; border-radius: 10px; background: var(--bg-secondary, #2b2d31); }
  .dev-time { font-weight: 600; color: var(--text-primary, #e4e6eb); font-size: var(--text-base); display: flex; flex-direction: column; }
  .dev-end { font-weight: 400; font-size: var(--text-sm); color: var(--text-muted, #6d6f78); }
  .dev-body { min-width: 0; }
  .dev-name { margin: 0; font-weight: 600; color: var(--text-primary, #e4e6eb); overflow-wrap: anywhere; }
  .dev-desc { margin: 4px 0 0; font-size: var(--text-sm-p); color: var(--text-secondary, #b5bac1); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .dev-meta { margin: 6px 0 0; display: flex; gap: 10px; flex-wrap: wrap; font-size: var(--text-sm); color: var(--text-muted, #6d6f78); }
  .dev-tag { padding: 1px 6px; border-radius: 999px; background: var(--bg-tertiary, #1e1f22); }
  .dev-community { margin-top: 8px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--text-sm-p); }
  .dev-icon { width: 22px; height: 22px; border-radius: 6px; object-fit: cover; }
  .dev-letter { display: inline-grid; place-items: center; background: var(--bg-tertiary, #1e1f22); color: var(--text-secondary, #b5bac1); font-size: var(--text-sm); }
  .dev-link { border: 0; background: none; padding: 0; color: var(--text-link, #00a8fc); cursor: pointer; font: inherit; }
  .dev-link:hover, .dev-link:focus-visible { text-decoration: underline; }
  .dev-count { color: var(--text-muted, #6d6f78); font-size: var(--text-sm); }
  .dev-in { margin-left: auto; font-size: var(--text-sm); color: var(--success, #23a55a); }
  .dev-community .btn { margin-left: auto; }
  @media (max-width: 600px) {
    .dev-root { padding: 4px 12px 16px; }
    .dev-card { grid-template-columns: 1fr; }
    .dev-time { flex-direction: row; gap: 6px; }
  }
</style>
