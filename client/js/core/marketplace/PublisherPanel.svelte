<!-- client/js/core/marketplace/PublisherPanel.svelte -->
<!--
  For whoever publishes packages. Keys and signatures are made by scripts/marketplace/package.mjs on the person's own computer; this panel
  takes the public key, the proof and signed files, and never asks for a private key.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { safeApiErrorMessage } from '../api-error.ts';
  import { PackageProblem, refusal, stateLabel } from './packages.ts';

  interface Props { request: (path: string, init?: RequestInit) => Promise<Response>; notify: (text: string, kind?: 'success' | 'error') => void }
  const { request, notify }: Props = $props();
  interface Publisher { handle: string; name: string; publicKey: string; domain: string | null; verified: boolean; suspended: boolean; reason: string | null }
  interface Mine { _id: string; state: string; reason: string | null; versions: Array<{ version: string; state: string; reason: string | null }> }

  const MOST = 2_000_000;

  let userId = $state('');
  let publisher = $state<Publisher | null>(null);
  let mine = $state<Mine[]>([]);
  let ready = $state(false);
  let failed = $state('');
  let busy = $state(false);
  let changing = $state(false);
  let form = $state({ handle: '', name: '', publicKey: '', proof: '' });
  let domain = $state('');

  async function load(): Promise<void> {
    failed = '';
    try {
      const answer = await request('/publisher');
      if (!answer.ok) { failed = safeApiErrorMessage(answer, t('mkt_failed'), { report: true }); return; }
      const data = await answer.json() as { userId: string; publisher: Publisher | null; packages: Mine[] };
      userId = data.userId; publisher = data.publisher; mine = data.packages; ready = true;
    } catch (cause) { failed = safeApiErrorMessage(cause, t('mkt_failed'), { report: true }); }
  }
  async function act(path: string, method: string, body: object, done: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      const answer = await request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!answer.ok) throw new PackageProblem(refusal(await answer.json().catch(() => ({})) as { error?: string }) ?? t('adm_op_failed'));
      notify(done);
      await load();
      return true;
    } catch (cause) {
      notify(cause instanceof PackageProblem ? cause.message : safeApiErrorMessage(cause, t('adm_op_failed'), { report: true }), 'error');
      return false;
    } finally { busy = false; }
  }
  async function register(): Promise<void> {
    const body = { handle: publisher?.handle ?? form.handle.trim(), name: form.name.trim(), publicKey: form.publicKey.trim(), proof: form.proof.trim() };
    if (await act('/publisher', 'PUT', body, t('mkt_adm_done'))) { changing = false; form = { handle: '', name: '', publicKey: '', proof: '' }; }
  }
  async function sendFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const text = file.size <= MOST ? await file.text() : '';
    const signed = ((): { package?: unknown; signature?: unknown } | null => { try { return JSON.parse(text) as { package?: unknown }; } catch { return null; } })();
    if (typeof signed?.package !== 'string' || typeof signed.signature !== 'string') return notify(t('mkt_err_file'), 'error');
    await act('/packages', 'POST', { package: signed.package, signature: signed.signature }, t('mkt_pub_sent'));
  }
  onMount(() => { void load(); });
</script>

<div class="publisher">
  <p class="muted">{t('mkt_pub_about')}</p>
  {#if failed}<p class="ui-note ui-note--bad" role="alert">{failed} <button class="ui-btn" onclick={() => void load()}>{t('retry')}</button></p>{/if}
  {#if ready}
    {#if publisher}
      <section class="ui-card">
      <h3>{publisher.name} <small>{publisher.handle}</small></h3>
      <p class="ui-note" class:ui-note--good={publisher.verified} class:ui-note--warn={!publisher.verified}>{publisher.verified ? t('mkt_verified', undefined, { domain: publisher.domain ?? '' }) : t('mkt_not_verified')}</p>
      <p class="muted">{t('mkt_pub_key')}: <code>{publisher.publicKey}</code></p>
      {#if publisher.suspended}<p class="ui-note ui-note--bad" role="alert">{t('mkt_pub_suspended', undefined, { reason: publisher.reason ?? '' })}</p>{/if}
      </section>
    {/if}
    {#if !publisher || changing}
      <form class="ui-card" onsubmit={(event) => { event.preventDefault(); void register(); }}>
        <p class="muted">{t('mkt_pub_user')}: <code>{userId}</code></p>
        {#if !publisher}
          <label>{t('mkt_pub_handle')}<input class="ui-input" bind:value={form.handle} maxlength="24" autocomplete="off" required /></label>
          <label>{t('mkt_pub_name')}<input class="ui-input" bind:value={form.name} maxlength="60" autocomplete="off" required /></label>
        {/if}
        <label>{t('mkt_pub_key')}<input class="ui-input" bind:value={form.publicKey} maxlength="43" autocomplete="off" spellcheck="false" required /></label>
        <label>{t('mkt_pub_proof')}<input class="ui-input" bind:value={form.proof} maxlength="86" autocomplete="off" spellcheck="false" required /></label>
        <button class="ui-btn ui-btn--primary" type="submit" disabled={busy}>{publisher ? t('mkt_pub_change_key') : t('mkt_pub_register')}</button>
      </form>
    {:else}
      <div class="ui-actions"><button class="ui-btn" onclick={() => { changing = true; }}>{t('mkt_pub_change_key')}</button></div>
      <form class="ui-card" onsubmit={(event) => { event.preventDefault(); void act('/publisher/verify', 'POST', { domain: domain.trim().toLowerCase() }, t('mkt_adm_done')); }}>
        <label>{t('mkt_pub_domain')}<input class="ui-input" bind:value={domain} maxlength="253" placeholder="example.org" autocomplete="off" required /></label>
        <button class="ui-btn ui-btn--primary" type="submit" disabled={busy}>{t('mkt_pub_verify')}</button>
      </form>
      {#if !publisher.suspended}<label>{t('mkt_pub_send')}<input class="ui-input" type="file" accept="application/json,.json" disabled={busy} onchange={(event) => void sendFile(event)} /></label>{/if}
      <ul class="ui-list">
        {#each mine as one (one._id)}
          <li class="ui-item">
            <span class="ui-item-text"><strong>{one._id}</strong><small>{stateLabel(one.state)}{#if one.reason} · {one.reason}{/if}</small>
            <ul>{#each one.versions as version (version.version)}<li>{version.version} · {stateLabel(version.state)}{#if version.reason} · {version.reason}{/if}</li>{/each}</ul></span>
            {#if one.state === 'listed'}<button class="ui-btn" disabled={busy} onclick={() => void act(`/packages/${encodeURIComponent(one._id)}/withdraw`, 'POST', {}, t('mkt_adm_done'))}>{t('mkt_withdraw')}</button>
            {:else if one.state === 'withdrawn'}<button class="ui-btn" disabled={busy} onclick={() => void act(`/packages/${encodeURIComponent(one._id)}/relist`, 'POST', {}, t('mkt_adm_done'))}>{t('mkt_relist')}</button>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .publisher { display: grid; gap: 16px; max-width: 760px; min-width: 0; }
  h3, p, ul { margin: 0; overflow-wrap: anywhere; }
  .muted, small { color: var(--text-muted); font-size: calc(12.5px * var(--font-scale, 1)); font-weight: 400; line-height: 1.5; }
  code { font-family: var(--font-mono); user-select: all; }
  label { display: grid; gap: 5px; color: var(--text-secondary); }
  form > button { align-self: start; }
  .ui-item-text ul { padding-inline-start: 18px; font-size: calc(13px * var(--font-scale, 1)); line-height: 1.6; }
</style>
