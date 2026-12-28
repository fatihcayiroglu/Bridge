<!-- client/js/core/friends/ContactsPart.svelte -->
<!--
  D10-19-03 — people of this Bridge found in a contacts file (vCard or CSV). The file is read here and never sent:
  only Bridge addresses written in it are used, nobody is looked up by phone number or e-mail, and a request goes out
  only when the person presses Send for that one contact. Loaded only when the Friends "Add" tab is opened.
-->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { readContacts, type FoundContact } from './contact-import.ts';

  type ApiFetch = (u: string, o?: RequestInit) => Promise<Response>;
  type State = 'idle' | 'sending' | 'sent' | 'exists' | 'missing' | 'failed';
  interface Props { onSent?: () => void }
  let { onSent }: Props = $props();

  let input = $state<HTMLInputElement | null>(null);
  let found = $state<FoundContact[] | null>(null);
  let without = $state(0);
  let error = $state('');
  let states = $state<Record<string, State>>({});

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch') ?? null;
  const base = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;
  const host = (): string => { try { return new URL(base()).host; } catch { return location.host; } };
  const myName = (): string => String((BridgeRegistry.call('getMe') as { username?: string } | undefined)?.username ?? '');

  async function chosen(file: File | undefined): Promise<void> {
    if (input) input.value = '';
    if (!file) return;
    error = ''; found = null; states = {};
    let text = '';
    try { text = await file.text(); } catch { error = t('ci_unreadable'); return; }
    const read = readContacts(file.name, file.size, text, host(), myName());
    if ('refused' in read) { error = read.refused === 'too_large' ? t('ci_too_large') : t('ci_not_contacts'); return; }
    found = read.found; without = read.without;
  }

  async function send(one: FoundContact): Promise<void> {
    const fetcher = api();
    if (!fetcher || states[one.username] === 'sending') return;
    states[one.username] = 'sending';
    try {
      const response = await fetcher(`${base()}/api/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: one.username }) });
      states[one.username] = response.ok ? 'sent' : response.status === 409 ? 'exists' : response.status === 404 ? 'missing' : 'failed';
      if (response.ok) onSent?.();
    } catch { states[one.username] = 'failed'; }
  }

  function said(state: State | undefined): string {
    switch (state) {
      case 'sent': return t('ci_sent');
      case 'exists': return t('ci_exists');
      case 'missing': return t('ci_missing');
      case 'failed': return t('ci_failed');
      default: return '';
    }
  }
</script>

<section class="ci" aria-labelledby="ci-title">
  <h3 id="ci-title">{t('ci_title')}</h3>
  <p class="ci-help">{t('ci_help')}</p>
  <button type="button" class="btn" data-testid="contacts-choose" onclick={() => input?.click()}>{t('ci_choose')}</button>
  <input class="ci-file" type="file" accept=".vcf,.vcard,.csv,text/vcard,text/csv" bind:this={input} data-testid="contacts-file" tabindex="-1" aria-hidden="true" onchange={(e) => void chosen((e.currentTarget as HTMLInputElement).files?.[0])} />
  {#if error}<p class="ci-error" role="alert">{error}</p>{/if}
  {#if found}
    <p role="status">{found.length ? t('ci_found', undefined, { count: found.length }) : t('ci_found_none')}{#if without}{" "}{t('ci_without', undefined, { count: without })}{/if}</p>
    {#if found.length}
      <ul>{#each found as one (one.username)}
        {@const state = states[one.username]}
        <li><span><strong>{one.name}</strong> <small>@{one.username}</small></span>
          {#if state && state !== 'sending'}<span class="ci-state" role="status">{said(state)}</span>
          {:else}<button type="button" class="btn btn-primary" disabled={state === 'sending'} aria-label={t('ci_send_to', undefined, { name: one.name })} onclick={() => void send(one)}>{t('fr_send_request', 'İstek gönder')}</button>{/if}
        </li>
      {/each}</ul>
    {/if}
  {/if}
</section>

<style>
.ci{display:grid;gap:8px;width:min(400px,100%);padding-top:18px}
.ci h3{margin:0;font-size:var(--text-base)}
.ci-help,.ci small{margin:0;color:var(--text-muted);font-size:var(--text-sm)}
.ci-file{display:none}
.ci-error{margin:0;color:var(--danger-text)}
.ci ul{display:grid;gap:6px;margin:0;padding:0;list-style:none}
.ci li{display:flex;align-items:center;justify-content:space-between;gap:8px}
.ci-state{color:var(--text-secondary);font-size:var(--text-sm)}
.ci .btn{justify-self:start}
</style>
