<!-- client/js/core/FriendSuggestions.svelte -->
<!--
  P10-02 / X-P10-B — "People you may know", opt-in and reciprocal (server migration 102).
  Off by default: nothing is requested beyond the setting itself until the user turns it on. When on, the user can
  be suggested to others the same way. Each suggestion says WHY with counts only (mutual friends, shared
  communities); the server never names the mutual friends. Loaded only when the Friends "Add" tab is opened.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from './i18n/reactive.svelte.ts';
  import { BridgeRegistry } from './bridge-registry.ts';

  type ApiFetch = (u: string, o?: RequestInit) => Promise<Response>;
  type Suggestion = { user: { _id: string; username?: string; displayName?: string }; mutualFriends: number; sharedCommunities: number };

  interface Props { onSent?: () => void }
  let { onSent }: Props = $props();

  let enabled = $state<boolean | null>(null);
  let suggestions = $state<Suggestion[]>([]);
  let busy = $state(false);
  let message = $state('');
  let failed = $state(false);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch') ?? null;
  const base = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;
  const name = (s: Suggestion): string => s.user.displayName || s.user.username || s.user._id;

  function reason(s: Suggestion): string {
    const parts = [t('fs_mutual_friends', '{count} ortak arkadaş', { count: s.mutualFriends })];
    if (s.sharedCommunities > 0) parts.push(t('fs_shared_communities', '{count} ortak topluluk', { count: s.sharedCommunities }));
    return parts.join(' · ');
  }

  async function loadSuggestions(fetcher: ApiFetch): Promise<void> {
    const res = await fetcher(`${base()}/api/friends/suggestions?limit=10`, { cache: 'no-store' });
    if (!res.ok) { failed = true; message = t('fs_failed', 'Öneriler yüklenemedi.'); return; }
    const data = await res.json() as { enabled?: boolean; suggestions?: Suggestion[] };
    suggestions = Array.isArray(data.suggestions) ? data.suggestions.filter((s) => s?.user?._id) : [];
  }

  onMount(async () => {
    const fetcher = api();
    if (!fetcher) return;
    try {
      const res = await fetcher(`${base()}/api/friends/suggestions/settings`, { cache: 'no-store' });
      if (!res.ok) { failed = true; message = t('fs_failed', 'Öneriler yüklenemedi.'); return; }
      enabled = ((await res.json()) as { enabled?: boolean }).enabled === true;
      if (enabled) await loadSuggestions(fetcher);
    } catch { failed = true; message = t('fs_failed', 'Öneriler yüklenemedi.'); }
  });

  async function toggle(): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy || enabled === null) return;
    busy = true; message = ''; failed = false;
    const next = !enabled;
    try {
      const res = await fetcher(`${base()}/api/friends/suggestions/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }),
      });
      if (!res.ok) { failed = true; message = t('fs_save_failed', 'Ayar kaydedilemedi.'); return; }
      enabled = next;
      suggestions = [];
      if (next) await loadSuggestions(fetcher);
    } catch { failed = true; message = t('fs_save_failed', 'Ayar kaydedilemedi.'); }
    finally { busy = false; }
  }

  async function sendRequest(s: Suggestion): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy || !s.user.username) return;
    busy = true; message = ''; failed = false;
    try {
      const res = await fetcher(`${base()}/api/friends/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: s.user.username }),
      });
      if (!res.ok) { failed = true; message = t('ui_istek_gonderilemedi', 'İstek gönderilemedi.'); return; }
      suggestions = suggestions.filter((x) => x.user._id !== s.user._id);
      message = t('fs_sent', 'Arkadaşlık isteği gönderildi.');
      onSent?.();
    } catch { failed = true; message = t('ui_istek_gonderilemedi', 'İstek gönderilemedi.'); }
    finally { busy = false; }
  }
</script>

<section class="fs" data-testid="friend-suggestions" aria-labelledby="fs-title">
  <div class="fs-head">
    <h3 id="fs-title">{t('fs_title', 'Tanıyor olabileceğin kişiler')}</h3>
    {#if enabled !== null}
      <button type="button" class="fs-toggle" aria-pressed={enabled} disabled={busy} onclick={() => void toggle()} data-testid="friend-suggestions-toggle">
        {enabled ? t('fs_on', 'Açık') : t('fs_off', 'Kapalı')}
      </button>
    {/if}
  </div>
  <p class="fs-help">{t('fs_help', 'Açarsan ortak arkadaşın olan ve bunu açmış kişileri görürsün; sen de onlara önerilirsin. Engellediklerin ve seni engelleyenler hiç görünmez. Ortak arkadaşların kim olduğu gösterilmez.')}</p>
  {#if enabled}
    {#if !suggestions.length && !failed}<p class="fs-empty" data-testid="friend-suggestions-empty">{t('fs_empty', 'Şimdilik öneri yok.')}</p>{/if}
    {#each suggestions as s (s.user._id)}
      <article class="fs-row" data-testid="friend-suggestion">
        <span class="fs-name"><strong>{name(s)}</strong><small>{reason(s)}</small></span>
        <button type="button" disabled={busy || !s.user.username} onclick={() => void sendRequest(s)}>{t('fr_send_request', 'İstek gönder')}</button>
      </article>
    {/each}
  {/if}
  {#if message}<p class:fs-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
</section>

<style>
  .fs { display: grid; gap: 8px; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); }
  .fs-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .fs-head h3 { margin: 0; font-size: var(--text-base); }
  .fs-toggle { padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--bg-3); color: var(--text-secondary); cursor: pointer; }
  .fs-toggle[aria-pressed='true'] { border-color: var(--brand); background: var(--brand-muted); color: var(--text-primary); }
  .fs-help, .fs-empty { margin: 0; color: var(--text-muted); font-size: var(--text-sm); }
  .fs-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .fs-name { display: grid; }
  .fs-name small { color: var(--text-muted); }
  .fs-error { color: var(--danger); }
</style>
