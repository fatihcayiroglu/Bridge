<!-- client/js/core/settings/AiKeySettings.svelte — one's own key for an AI provider (D10-13-03).
     Shown only where the installation allows it. The key is typed here, sent once, sealed on the server and never
     shown again: only the provider, the model and its last four characters. Keeping one needs a fresh proof. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { apiFetch } from '../api-fetch.ts';
  import { confirmProductAction } from '../product-dialog.ts';

  type Provider = 'openai' | 'groq' | 'openrouter' | 'gemini';
  interface Kept { provider: Provider; model: string; lastFour: string; createdAt: number }
  const NAMES: Record<Provider, string> = { openai: 'OpenAI', groq: 'Groq', openrouter: 'OpenRouter', gemini: 'Google Gemini' };
  const isProvider = (v: unknown): v is Provider => v === 'openai' || v === 'groq' || v === 'openrouter' || v === 'gemini';

  let allowed = $state(false);
  let loaded = $state(false);
  let kept = $state<Kept | null>(null);
  let defaults = $state<Partial<Record<Provider, string>>>({});
  let provider = $state<Provider>('openai');
  let key = $state('');
  let model = $state('');
  let busy = $state(false);
  let problem = $state('');
  let said = $state('');

  function read(body: unknown): void {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    allowed = b.allowed === true;
    const k = b.key as Record<string, unknown> | null | undefined;
    kept = k && isProvider(k.provider) && typeof k.lastFour === 'string' && typeof k.model === 'string'
      ? { provider: k.provider, model: k.model.slice(0, 80), lastFour: k.lastFour.slice(0, 4), createdAt: Number(k.createdAt) || 0 }
      : null;
    if (Array.isArray(b.providers)) {
      for (const p of b.providers as Array<Record<string, unknown>>) {
        if (isProvider(p?.id) && typeof p.defaultModel === 'string') defaults[p.id] = p.defaultModel.slice(0, 80);
      }
    }
  }

  function refusal(code: unknown): string {
    switch (code) {
      case 'INVALID_KEY': return t('aikey_invalid_key');
      case 'INVALID_MODEL': return t('aikey_invalid_model');
      case 'PERSONAL_KEYS_OFF': return t('aikey_off');
      default: return t('aikey_failed');
    }
  }

  onMount(async () => {
    try {
      const r = await apiFetch('/api/account/ai-key');
      if (r.ok) read(await r.json());
    } catch { /* nothing shown: the section stays hidden */ }
    loaded = true;
  });

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || !key.trim()) return;
    busy = true; problem = ''; said = '';
    try {
      const r = await apiFetch('/api/account/ai-key', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, key: key.trim(), ...(model.trim() ? { model: model.trim() } : {}) }),
      });
      const body = await r.json().catch(() => null) as Record<string, unknown> | null;
      if (!r.ok) { problem = refusal(body?.code); return; }
      read(body);
      key = '';
      model = '';
      said = t('aikey_saved');
    } catch { problem = t('aikey_failed'); }
    finally { busy = false; }
  }

  async function forget(): Promise<void> {
    if (busy || !kept) return;
    const ok = await confirmProductAction({ title: t('aikey_forget_title'), message: t('aikey_forget_message'), confirmLabel: t('aikey_forget'), tone: 'danger' });
    if (!ok) return;
    busy = true; problem = ''; said = '';
    try {
      const r = await apiFetch('/api/account/ai-key', { method: 'DELETE' });
      if (!r.ok) { problem = t('aikey_failed'); return; }
      read(await r.json());
      said = t('aikey_forgotten');
    } catch { problem = t('aikey_failed'); }
    finally { busy = false; }
  }

  const keptOn = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium' }).format(at);
</script>

{#if loaded && (allowed || kept)}
<section class="aik" aria-labelledby="aik-title" data-testid="ai-key-settings">
  <h3 id="aik-title">{t('aikey_title')}</h3>
  <p class="aik-note">{t('aikey_desc')}</p>
  {#if kept}
    <p class="aik-kept" data-testid="ai-key-kept">
      {t('aikey_kept', undefined, { provider: NAMES[kept.provider], model: kept.model, last: kept.lastFour, date: keptOn(kept.createdAt) })}
    </p>
    <button type="button" class="ui-btn danger" disabled={busy} onclick={() => void forget()} data-testid="ai-key-forget">{t('aikey_forget')}</button>
  {/if}
  {#if allowed}
    <form class="aik-form" onsubmit={(e) => void save(e)}>
      <label>{t('aikey_provider')}
        <select bind:value={provider} disabled={busy} data-testid="ai-key-provider">
          {#each Object.entries(NAMES) as [id, name] (id)}<option value={id}>{name}</option>{/each}
        </select>
      </label>
      <label>{t('aikey_key')}
        <input type="password" autocomplete="off" spellcheck="false" maxlength="300" bind:value={key} disabled={busy} data-testid="ai-key-input" />
      </label>
      <label>{t('aikey_model')}
        <input type="text" autocomplete="off" spellcheck="false" maxlength="80" bind:value={model} placeholder={defaults[provider] ?? ''} disabled={busy} data-testid="ai-key-model" />
      </label>
      <button type="submit" class="ui-btn primary" disabled={busy || !key.trim()} data-testid="ai-key-save">{kept ? t('aikey_replace') : t('aikey_save')}</button>
    </form>
  {:else}
    <p class="aik-note">{t('aikey_off')}</p>
  {/if}
  {#if said}<p class="aik-said" role="status">{said}</p>{/if}
  {#if problem}<p class="aik-problem" role="alert">{problem}</p>{/if}
</section>
{/if}

<style>
  .aik { display: grid; gap: 8px; margin-top: 18px; }
  h3 { margin: 8px 0 0; font-size: var(--text-md, 15px); }
  .aik-note, .aik-kept { margin: 0; font-size: var(--text-sm, 13px); color: var(--text-secondary); }
  .aik-kept { color: var(--text-primary); }
  .aik-form { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); align-items: end; }
  label { display: grid; gap: 4px; font-size: var(--text-sm, 13px); color: var(--text-secondary); }
  input, select { font: inherit; padding: 6px 8px; color: var(--text-primary); background: var(--bg-input); border: 1px solid var(--border); border-radius: var(--radius-control); min-width: 0; }
  .aik-said { margin: 0; color: var(--success-text, var(--text-secondary)); font-size: var(--text-sm, 13px); }
  .aik-problem { margin: 0; color: var(--danger-text); font-size: var(--text-sm, 13px); }
</style>
