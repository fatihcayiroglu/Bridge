<script lang="ts">
  // client/js/core/settings/ParentalControls.svelte — parental controls (server/lib/guardians.ts).
  // A teen asks an adult to be their guardian and sees the locks that hold; an adult accepts, sets the two
  // locks and sees the teen's two covered settings, nothing else. Shown only to a teen, or to anyone with links.
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { apiFetch } from '../api-fetch.ts';

  interface Person { id: string; username: string | null; displayName: string | null }
  interface Link {
    id: string;
    role: 'teen' | 'guardian';
    state: 'invited' | 'active' | 'ended';
    teen: Person | null;
    guardian: Person | null;
    locks: { dmFriends: boolean; suggestionsOff: boolean };
    teenIsAdult: boolean;
    settings?: { dmPrivacy: string | null; friendSuggestions: boolean };
  }

  let { ageBand = 'undeclared', onLocks = () => {} }: {
    ageBand?: string;
    onLocks?: (locks: { dmFriends: boolean; suggestionsOff: boolean }) => void;
  } = $props();

  let links = $state<Link[]>([]);
  let loaded = $state(false);
  let unavailable = $state(false);
  let username = $state('');
  let message = $state('');
  let busy = $state(false);

  const teen = $derived(ageBand === 'teen');
  const shown = $derived(loaded && (teen || links.length > 0));

  const nameOf = (p: Person | null): string => p?.displayName || p?.username || t('guardian_someone', 'Biri');

  function tellLocks(): void {
    const working = links.filter((l) => l.role === 'teen' && l.state === 'active' && !l.teenIsAdult);
    onLocks({
      dmFriends: working.some((l) => l.locks.dmFriends),
      suggestionsOff: working.some((l) => l.locks.suggestionsOff),
    });
  }

  async function load(): Promise<void> {
    try {
      const res = await apiFetch<{ links: Link[] }>('/api/guardian');
      if (!res.ok) { unavailable = res.status !== 401; return; }
      links = (await res.typed()).links ?? [];
      unavailable = false;
      tellLocks();
    } catch {
      unavailable = true;
    } finally {
      loaded = true;
    }
  }

  async function call(url: string, init: RequestInit, refusals: Record<string, string> = {}): Promise<boolean> {
    if (busy) return false;
    busy = true;
    message = '';
    try {
      const res = await apiFetch(url, { headers: { 'Content-Type': 'application/json' }, ...init });
      if (res.ok) { await load(); return true; }
      const body = await res.json().catch(() => ({})) as { error?: string };
      message = refusals[body.error ?? ''] ?? t('guardian_failed', 'Bu gönderilemedi. Birazdan yeniden dene.');
      return false;
    } catch {
      message = t('guardian_failed', 'Bu gönderilemedi. Birazdan yeniden dene.');
      return false;
    } finally {
      busy = false;
    }
  }

  async function invite(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const name = username.trim();
    if (!name) { message = t('guardian_username_needed', 'Sormak istediğin yetişkinin kullanıcı adını gir.'); return; }
    const ok = await call('/api/guardian/invite', { method: 'POST', body: JSON.stringify({ username: name }) }, {
      USER_NOT_FOUND: t('guardian_not_found', 'Bu kullanıcı adıyla bir hesap yok.'),
      GUARDIAN_NOT_ADULT: t('guardian_not_adult', 'Yalnızca bir yetişkin vasin olabilir.'),
      SELF: t('guardian_not_self', 'Kendi vasin olamazsın.'),
      GUARDIAN_ASKED_OR_FULL: t('guardian_full', 'Bu kişiye zaten sordun ya da iki vasin var.'),
    });
    if (ok) username = '';
  }

  const accept = (l: Link) => call(`/api/guardian/${encodeURIComponent(l.id)}/accept`, { method: 'POST' }, {
    GUARDIAN_NOT_ADULT: t('guardian_accept_not_adult', 'Yalnızca bir yetişkin vasi olabilir.'),
  });
  const end = (l: Link) => call(`/api/guardian/${encodeURIComponent(l.id)}`, { method: 'DELETE' });
  const setLock = (l: Link, key: 'dmFriends' | 'suggestionsOff') =>
    call(`/api/guardian/${encodeURIComponent(l.id)}/locks`, { method: 'PUT', body: JSON.stringify({ ...l.locks, [key]: !l.locks[key] }) });

  onMount(() => { void load(); });
</script>

{#if shown}
  <div class="ui-card parental-controls" data-testid="parental-controls">
    <h3>{t('guardian_title', 'Ebeveyn denetimi')}</h3>
    {#if teen}
      <p class="field-note">{t('guardian_teen_intro', 'Güvendiğin bir yetişkinden vasin olmasını isteyebilirsin. Doğrudan mesajları arkadaşlarla sınırlayabilir ve arkadaş önerilerini kapalı tutabilir. Mesajlarını hiçbir zaman göremez.')}</p>
    {/if}
    {#if unavailable}
      <p class="field-note" role="status">{t('guardian_unavailable', 'Ebeveyn denetimine şu anda ulaşılamıyor.')}</p>
    {/if}

    {#each links as l (l.id)}
      <div class="guardian-link" data-state={l.state}>
        {#if l.role === 'teen'}
          <p>
            {#if l.state === 'invited'}{t('guardian_teen_invited', '{name} kişisinden vasin olmasını istedin.', { name: nameOf(l.guardian) })}
            {:else if l.state === 'active'}{t('guardian_teen_active', '{name} senin vasin.', { name: nameOf(l.guardian) })}
            {:else}{t('guardian_teen_ended', '{name} ile bağı sonlandırdın.', { name: nameOf(l.guardian) })}{/if}
          </p>
          {#if l.state === 'active' && !l.teenIsAdult}
            <ul class="guardian-locks">
              {#if l.locks.dmFriends}<li>{t('guardian_lock_dm_on', 'Doğrudan mesajlar yalnızca arkadaşlardan')}</li>{/if}
              {#if l.locks.suggestionsOff}<li>{t('guardian_lock_suggestions_on', 'Arkadaş önerisi yok')}</li>{/if}
            </ul>
          {/if}
          {#if l.state !== 'ended'}
            <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => end(l)}>
              {l.state === 'invited' ? t('guardian_withdraw', 'Geri çek') : t('guardian_end', 'Bağı sonlandır')}
            </button>
          {/if}
        {:else}
          <p>
            {#if l.state === 'invited'}{t('guardian_parent_invited', '{name} vasisi olmanı istiyor.', { name: nameOf(l.teen) })}
            {:else if l.state === 'active'}{t('guardian_parent_active', '{name} kişisinin vasisisin.', { name: nameOf(l.teen) })}
            {:else}{t('guardian_parent_ended', '{name} bağı sonlandırdı.', { name: nameOf(l.teen) })}{/if}
          </p>
          {#if l.state === 'active' && l.teenIsAdult}
            <p class="field-note">{t('guardian_now_adult', 'Artık 18 yaşında, bu yüzden kilitler geçerli değil.')}</p>
          {/if}
          {#if l.state === 'active' && !l.teenIsAdult}
            <div class="toggle-row">
              <div class="toggle-info">
                <span class="toggle-title">{t('guardian_lock_dm', 'Doğrudan mesajlar yalnızca arkadaşlardan')}</span>
                {#if l.settings}<span class="toggle-desc">{t('guardian_now', 'Şu an: {value}', { value: l.settings.dmPrivacy === 'none' ? t('guardian_dm_none', 'kimse') : l.settings.dmPrivacy === 'everyone' ? t('guardian_dm_everyone', 'herkes') : t('guardian_dm_friends', 'arkadaşlar') })}</span>{/if}
              </div>
              <button type="button" class="toggle-btn" class:on={l.locks.dmFriends} role="switch" aria-checked={l.locks.dmFriends}
                aria-label={t('guardian_lock_dm', 'Doğrudan mesajlar yalnızca arkadaşlardan')} disabled={busy} onclick={() => setLock(l, 'dmFriends')}>
                <span class="toggle-knob"></span>
              </button>
            </div>
            <div class="toggle-row">
              <div class="toggle-info">
                <span class="toggle-title">{t('guardian_lock_suggestions', 'Arkadaş önerisi yok')}</span>
              </div>
              <button type="button" class="toggle-btn" class:on={l.locks.suggestionsOff} role="switch" aria-checked={l.locks.suggestionsOff}
                aria-label={t('guardian_lock_suggestions', 'Arkadaş önerisi yok')} disabled={busy} onclick={() => setLock(l, 'suggestionsOff')}>
                <span class="toggle-knob"></span>
              </button>
            </div>
          {/if}
          <div class="guardian-actions">
            {#if l.state === 'invited'}
              <button type="button" class="btn btn-primary" disabled={busy} onclick={() => accept(l)}>{t('guardian_accept', 'Kabul et')}</button>
            {/if}
            <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => end(l)}>
              {l.state === 'invited' ? t('guardian_decline', 'Reddet') : l.state === 'ended' ? t('guardian_dismiss', 'Kaldır') : t('guardian_end', 'Bağı sonlandır')}
            </button>
          </div>
        {/if}
      </div>
    {/each}

    {#if teen}
      <form class="guardian-invite" onsubmit={invite}>
        <label class="field-label" for="guardian-username">{t('guardian_username', 'Yetişkinin kullanıcı adı')}</label>
        <div class="guardian-invite-row">
          <input id="guardian-username" class="field-input" type="text" autocomplete="off" bind:value={username} />
          <button type="submit" class="btn btn-primary" disabled={busy}>{t('guardian_ask', 'Sor')}</button>
        </div>
      </form>
    {/if}
    <p class="field-note" role="alert" aria-live="assertive">{message}</p>
  </div>
{/if}

<style>
.guardian-link { display: flex; flex-direction: column; gap: 6px; padding: 8px 0; border-top: 1px solid var(--border, rgba(120,120,255,0.18)); }
.guardian-link p { margin: 0; }
.guardian-locks { margin: 0; padding-left: 18px; }
.guardian-actions, .guardian-invite-row { display: flex; gap: 8px; flex-wrap: wrap; }
.guardian-invite { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.guardian-invite-row input { flex: 1; min-width: 0; }
</style>
