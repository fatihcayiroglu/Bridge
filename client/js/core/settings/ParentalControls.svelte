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

  const nameOf = (p: Person | null): string => p?.displayName || p?.username || t('guardian_someone', 'Someone');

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
      message = refusals[body.error ?? ''] ?? t('guardian_failed', 'That did not go through. Try again in a moment.');
      return false;
    } catch {
      message = t('guardian_failed', 'That did not go through. Try again in a moment.');
      return false;
    } finally {
      busy = false;
    }
  }

  async function invite(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const name = username.trim();
    if (!name) { message = t('guardian_username_needed', 'Enter the username of the adult you want to ask.'); return; }
    const ok = await call('/api/guardian/invite', { method: 'POST', body: JSON.stringify({ username: name }) }, {
      USER_NOT_FOUND: t('guardian_not_found', 'There is no account with that username.'),
      GUARDIAN_NOT_ADULT: t('guardian_not_adult', 'Only an adult can be your guardian.'),
      SELF: t('guardian_not_self', 'You cannot be your own guardian.'),
      GUARDIAN_ASKED_OR_FULL: t('guardian_full', 'You asked this person already, or you have two guardians.'),
    });
    if (ok) username = '';
  }

  const accept = (l: Link) => call(`/api/guardian/${encodeURIComponent(l.id)}/accept`, { method: 'POST' }, {
    GUARDIAN_NOT_ADULT: t('guardian_accept_not_adult', 'Only an adult can be a guardian.'),
  });
  const end = (l: Link) => call(`/api/guardian/${encodeURIComponent(l.id)}`, { method: 'DELETE' });
  const setLock = (l: Link, key: 'dmFriends' | 'suggestionsOff') =>
    call(`/api/guardian/${encodeURIComponent(l.id)}/locks`, { method: 'PUT', body: JSON.stringify({ ...l.locks, [key]: !l.locks[key] }) });

  onMount(() => { void load(); });
</script>

{#if shown}
  <div class="ui-card parental-controls" data-testid="parental-controls">
    <h3>{t('guardian_title', 'Parental controls')}</h3>
    {#if teen}
      <p class="field-note">{t('guardian_teen_intro', 'You can ask an adult you trust to be your guardian. They can keep direct messages to friends and friend suggestions off. They never see your messages.')}</p>
    {/if}
    {#if unavailable}
      <p class="field-note" role="status">{t('guardian_unavailable', 'Parental controls cannot be reached right now.')}</p>
    {/if}

    {#each links as l (l.id)}
      <div class="guardian-link" data-state={l.state}>
        {#if l.role === 'teen'}
          <p>
            {#if l.state === 'invited'}{t('guardian_teen_invited', 'You asked {name} to be your guardian.', { name: nameOf(l.guardian) })}
            {:else if l.state === 'active'}{t('guardian_teen_active', '{name} is your guardian.', { name: nameOf(l.guardian) })}
            {:else}{t('guardian_teen_ended', 'You ended the link with {name}.', { name: nameOf(l.guardian) })}{/if}
          </p>
          {#if l.state === 'active' && !l.teenIsAdult}
            <ul class="guardian-locks">
              {#if l.locks.dmFriends}<li>{t('guardian_lock_dm_on', 'Direct messages from friends only')}</li>{/if}
              {#if l.locks.suggestionsOff}<li>{t('guardian_lock_suggestions_on', 'No friend suggestions')}</li>{/if}
            </ul>
          {/if}
          {#if l.state !== 'ended'}
            <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => end(l)}>
              {l.state === 'invited' ? t('guardian_withdraw', 'Withdraw') : t('guardian_end', 'End the link')}
            </button>
          {/if}
        {:else}
          <p>
            {#if l.state === 'invited'}{t('guardian_parent_invited', '{name} asks you to be their guardian.', { name: nameOf(l.teen) })}
            {:else if l.state === 'active'}{t('guardian_parent_active', 'You are the guardian of {name}.', { name: nameOf(l.teen) })}
            {:else}{t('guardian_parent_ended', '{name} ended the link.', { name: nameOf(l.teen) })}{/if}
          </p>
          {#if l.state === 'active' && l.teenIsAdult}
            <p class="field-note">{t('guardian_now_adult', 'They are 18 now, so the locks no longer hold.')}</p>
          {/if}
          {#if l.state === 'active' && !l.teenIsAdult}
            <div class="toggle-row">
              <div class="toggle-info">
                <span class="toggle-title">{t('guardian_lock_dm', 'Direct messages from friends only')}</span>
                {#if l.settings}<span class="toggle-desc">{t('guardian_now', 'Now: {value}', { value: l.settings.dmPrivacy === 'none' ? t('guardian_dm_none', 'nobody') : l.settings.dmPrivacy === 'everyone' ? t('guardian_dm_everyone', 'everyone') : t('guardian_dm_friends', 'friends') })}</span>{/if}
              </div>
              <button type="button" class="toggle-btn" class:on={l.locks.dmFriends} role="switch" aria-checked={l.locks.dmFriends}
                aria-label={t('guardian_lock_dm', 'Direct messages from friends only')} disabled={busy} onclick={() => setLock(l, 'dmFriends')}>
                <span class="toggle-knob"></span>
              </button>
            </div>
            <div class="toggle-row">
              <div class="toggle-info">
                <span class="toggle-title">{t('guardian_lock_suggestions', 'No friend suggestions')}</span>
              </div>
              <button type="button" class="toggle-btn" class:on={l.locks.suggestionsOff} role="switch" aria-checked={l.locks.suggestionsOff}
                aria-label={t('guardian_lock_suggestions', 'No friend suggestions')} disabled={busy} onclick={() => setLock(l, 'suggestionsOff')}>
                <span class="toggle-knob"></span>
              </button>
            </div>
          {/if}
          <div class="guardian-actions">
            {#if l.state === 'invited'}
              <button type="button" class="btn btn-primary" disabled={busy} onclick={() => accept(l)}>{t('guardian_accept', 'Accept')}</button>
            {/if}
            <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => end(l)}>
              {l.state === 'invited' ? t('guardian_decline', 'Decline') : l.state === 'ended' ? t('guardian_dismiss', 'Dismiss') : t('guardian_end', 'End the link')}
            </button>
          </div>
        {/if}
      </div>
    {/each}

    {#if teen}
      <form class="guardian-invite" onsubmit={invite}>
        <label class="field-label" for="guardian-username">{t('guardian_username', 'Username of the adult')}</label>
        <div class="guardian-invite-row">
          <input id="guardian-username" class="field-input" type="text" autocomplete="off" bind:value={username} />
          <button type="submit" class="btn btn-primary" disabled={busy}>{t('guardian_ask', 'Ask')}</button>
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
