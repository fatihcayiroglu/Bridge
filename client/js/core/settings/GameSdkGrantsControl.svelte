<!-- client/js/core/settings/GameSdkGrantsControl.svelte -->
<!--
  X-P8-D / P8-06 — game SDK grant management ("Oyun erişimleri").
  The user creates a scoped, expiring token for one game and can revoke it at any time. The token is shown
  once, at creation; the list never contains it or its hash. Creating a grant needs a fresh account-security
  proof (server action `sdk.grant`); apiFetch attaches the held grant and handles the STEP_UP_REQUIRED refusal.
  The whole section renders nothing when the server has the game SDK disabled (404).
  Loaded lazily from the Privacy tab so it costs nothing until Settings is opened.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { localeTag, t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { confirmProductAction } from '../product-dialog.ts';

  type Visibility = 'everyone' | 'friends' | 'hidden';
  type Scope = 'presence:write' | 'voice:party';
  type ApiFetch = (u: string, o?: RequestInit) => Promise<Response>;

  interface Grant {
    id: string;
    gameId: string;
    scopes: string[];
    visibility: Visibility;
    createdAt: number;
    expiresAt: number;
    lastUsedAt: number | null;
  }

  let phase = $state<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  let grants = $state<Grant[]>([]);
  let busy = $state(false);
  let message = $state('');
  let failed = $state(false);

  let gameId = $state('');
  let presenceScope = $state(true);
  let voiceScope = $state(false);
  let visibility = $state<Visibility>('everyone');
  let days = $state(7);
  let issued = $state<{ token: string; grantId: string } | null>(null);
  let copied = $state(false);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch');
  const base = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;
  const root = () => `${base()}/api/v1/game-sdk/grants`;
  const setMessage = (text: string, isFailure = false): void => { message = text; failed = isFailure; };

  const date = (ms: number): string => {
    try { return new Date(ms).toLocaleDateString(localeTag()); } catch { return '—'; }
  };
  const scopeLabel = (scope: string): string =>
    scope === 'voice:party' ? t('sdk_grants_scope_voice') : t('sdk_grants_scope_presence');
  const visLabel = (v: Visibility): string =>
    v === 'friends' ? t('game_activity_vis_friends') : v === 'hidden' ? t('game_activity_vis_hidden') : t('game_activity_vis_everyone');

  async function load(): Promise<void> {
    const fetcher = api();
    if (!fetcher) { phase = 'error'; return; }
    try {
      const res = await fetcher(root(), { cache: 'no-store' });
      if (res.status === 404) { phase = 'unavailable'; return; }
      if (!res.ok) { phase = 'error'; return; }
      const data = await res.json() as { grants?: Grant[] };
      grants = Array.isArray(data.grants) ? data.grants : [];
      phase = 'ready';
    } catch { phase = 'error'; }
  }

  onMount(() => { void load(); });

  const canCreate = $derived(
    /^[a-z0-9][a-z0-9._-]{2,63}$/.test(gameId.trim()) && (presenceScope || voiceScope) &&
    Number.isInteger(days) && days >= 1 && days <= 30,
  );

  async function create(): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy || !canCreate) return;
    busy = true; setMessage(''); dismissToken();
    const scopes: Scope[] = [
      ...(presenceScope ? ['presence:write' as const] : []),
      ...(voiceScope ? ['voice:party' as const] : []),
    ];
    try {
      const res = await fetcher(root(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: gameId.trim(), scopes, visibility, days }),
      });
      const body = await res.json().catch(() => ({})) as { token?: string; grant?: Grant; code?: string; error?: string };
      if (res.status === 201 && typeof body.token === 'string' && body.grant) {
        issued = { token: body.token, grantId: body.grant.id };
        grants = [body.grant, ...grants];
        gameId = '';
        setMessage(t('sdk_grants_created'));
      } else if (res.status === 409) {
        setMessage(t('sdk_grants_too_many'), true);
      } else if (res.status === 400) {
        setMessage(body.code ? t('sdk_grants_invalid') : t('sdk_grants_failed'), true);
      } else {
        setMessage(t('sdk_grants_failed'), true);
      }
    } catch { setMessage(t('sdk_grants_failed'), true); }
    finally { busy = false; }
  }

  async function copyToken(): Promise<void> {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.token);
      copied = true;
    } catch { copied = false; }
  }

  function dismissToken(): void { issued = null; copied = false; }

  async function revoke(grant: Grant): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy) return;
    busy = true;
    try {
      const confirmed = await confirmProductAction({
        title: t('sdk_grants_revoke_title'),
        message: `${t('sdk_grants_revoke_confirm')} ${grant.gameId}`,
        confirmLabel: t('sdk_grants_revoke'),
        tone: 'danger',
      });
      if (!confirmed) return;
      setMessage('');
      const res = await fetcher(`${root()}/${encodeURIComponent(grant.id)}`, { method: 'DELETE' });
      if (res.ok) {
        grants = grants.filter((g) => g.id !== grant.id);
        if (issued?.grantId === grant.id) dismissToken();
        setMessage(t('sdk_grants_revoked'));
      } else setMessage(t('sdk_grants_failed'), true);
    } catch { setMessage(t('sdk_grants_failed'), true); }
    finally { busy = false; }
  }
</script>

{#if phase === 'unavailable'}
  <p class="sdk-note" data-testid="sdk-grants-unavailable">{t('sdk_grants_unavailable')}</p>
{:else if phase === 'error'}
  <p class="field-error" role="alert" data-testid="sdk-grants-error">{t('sdk_grants_failed')}</p>
{:else if phase === 'loading'}
  <p class="sdk-note" data-testid="sdk-grants-loading">{t('sdk_grants_loading')}</p>
{:else}
  <div class="field-group" data-testid="sdk-grants-control">
    <h3 class="field-label">{t('sdk_grants_title')}</h3>
    <p class="sdk-help">{t('sdk_grants_help')}</p>

    {#if grants.length === 0}
      <p class="sdk-note" data-testid="sdk-grants-empty">{t('sdk_grants_empty')}</p>
    {:else}
      <h4 class="sdk-subtitle">{t('sdk_grants_list')}</h4>
      <ul class="sdk-list" data-testid="sdk-grants-list">
        {#each grants as grant (grant.id)}
          <li class="sdk-item" data-testid={`sdk-grant-${grant.gameId}`}>
            <div class="sdk-item-head">
              <strong>{grant.gameId}</strong>
              <span class="sdk-vis">{visLabel(grant.visibility)}</span>
            </div>
            <div class="sdk-item-meta">
              {#each grant.scopes as scope (scope)}<span class="sdk-chip">{scopeLabel(scope)}</span>{/each}
              <span>{t('sdk_grants_expires')}: {date(grant.expiresAt)}</span>
              <span>{t('sdk_grants_last_used')}: {grant.lastUsedAt ? date(grant.lastUsedAt) : t('sdk_grants_never_used')}</span>
            </div>
            <button type="button" class="btn btn--danger-outline" disabled={busy}
                    onclick={() => void revoke(grant)} data-testid={`sdk-grant-revoke-${grant.gameId}`}>
              {t('sdk_grants_revoke')}
            </button>
          </li>
        {/each}
      </ul>
    {/if}

    <form class="sdk-form" onsubmit={(e) => { e.preventDefault(); void create(); }}>
      <h4 class="sdk-subtitle">{t('sdk_grants_create')}</h4>
      <label class="sdk-row">{t('sdk_grants_game_id')}
        <input class="field-input" maxlength="64" bind:value={gameId} autocomplete="off" spellcheck="false"
               data-testid="sdk-grants-game-id" />
      </label>
      <p class="sdk-hint">{t('sdk_grants_game_id_hint')}</p>
      <fieldset class="sdk-scopes">
        <legend>{t('sdk_grants_scopes')}</legend>
        <label class="sdk-check">
          <input type="checkbox" bind:checked={presenceScope} data-testid="sdk-grants-scope-presence" />
          <span>{t('sdk_grants_scope_presence')}</span>
        </label>
        <label class="sdk-check">
          <input type="checkbox" bind:checked={voiceScope} data-testid="sdk-grants-scope-voice" />
          <span>{t('sdk_grants_scope_voice')}</span>
        </label>
      </fieldset>
      <label class="sdk-row">{t('sdk_grants_visibility')}
        <select class="field-select" bind:value={visibility} data-testid="sdk-grants-visibility">
          <option value="everyone">{t('game_activity_vis_everyone')}</option>
          <option value="friends">{t('game_activity_vis_friends')}</option>
          <option value="hidden">{t('game_activity_vis_hidden')}</option>
        </select>
      </label>
      <label class="sdk-row">{t('sdk_grants_days')}
        <input class="field-input" type="number" min="1" max="30" step="1" bind:value={days}
               data-testid="sdk-grants-days" />
      </label>
      <button type="submit" class="btn btn--primary" disabled={busy || !canCreate} data-testid="sdk-grants-create">
        {t('sdk_grants_create_button')}
      </button>
    </form>

    {#if issued}
      <div class="sdk-token" role="status" data-testid="sdk-grants-token-box">
        <strong>{t('sdk_grants_token_title')}</strong>
        <code data-testid="sdk-grants-token">{issued.token}</code>
        <p class="sdk-hint">{t('sdk_grants_token_once')}</p>
        <div class="sdk-token-actions">
          <button type="button" class="btn btn--secondary" onclick={() => void copyToken()} data-testid="sdk-grants-copy">
            {copied ? t('sdk_grants_copied') : t('sdk_grants_copy')}
          </button>
          <button type="button" class="btn btn--secondary" onclick={dismissToken} data-testid="sdk-grants-token-dismiss">
            {t('sdk_grants_token_done')}
          </button>
        </div>
      </div>
    {/if}

    {#if message}<p class:field-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
  </div>
{/if}

<style>
  .sdk-help { margin: 4px 0 8px; font-size: calc(14px * var(--font-scale, 1)); opacity: .8; }
  .sdk-note { margin: 6px 0; font-size: calc(13px * var(--font-scale, 1)); opacity: .75; }
  .sdk-subtitle { margin: 16px 0 6px; font-size: calc(14px * var(--font-scale, 1)); font-weight: 600; }
  .sdk-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .sdk-item { border: 1px solid var(--border-subtle, rgba(255,255,255,.12)); border-radius: 8px; padding: 10px 12px; }
  .sdk-item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .sdk-vis { font-size: calc(12px * var(--font-scale, 1)); opacity: .75; }
  .sdk-item-meta { display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0 8px; font-size: calc(12px * var(--font-scale, 1)); opacity: .8; }
  .sdk-chip { border: 1px solid var(--border-subtle, rgba(255,255,255,.16)); border-radius: 999px; padding: 1px 8px; }
  .sdk-row { display: grid; gap: 4px; margin: 6px 0; font-size: calc(14px * var(--font-scale, 1)); }
  .sdk-hint { margin: 0 0 8px; font-size: calc(12px * var(--font-scale, 1)); opacity: .7; }
  .sdk-scopes { border: 0; margin: 8px 0; padding: 0; display: grid; gap: 4px; font-size: calc(14px * var(--font-scale, 1)); }
  .sdk-scopes legend { padding: 0; margin-bottom: 4px; }
  .sdk-check { display: flex; gap: 8px; align-items: flex-start; }
  .sdk-token { margin-top: 12px; border: 1px solid var(--warning); border-radius: 8px; padding: 10px 12px; }
  .sdk-token code { display: block; margin: 6px 0; padding: 6px 8px; font-size: calc(12px * var(--font-scale, 1)); word-break: break-all;
    background: var(--surface-raised, rgba(0,0,0,.25)); border-radius: 6px; }
  .sdk-token-actions { display: flex; gap: 8px; }
</style>
