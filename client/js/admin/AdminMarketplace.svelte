<!-- client/js/admin/AdminMarketplace.svelte -->
<!--
  What staff does for the marketplace (server/routes/admin/marketplace.ts): look at new versions, stop packages and publishers, answer
  reports, look after the bots. `request` takes a path below /api and belongs to the panel's session: after a logout it throws.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../core/i18n/reactive.svelte.ts';
  import { safeApiErrorMessage } from '../core/api-error.ts';
  import { confirmProductAction, promptProductText } from '../core/product-dialog.ts';
  import { PackageProblem, checked, kindLabel, permissionLabel, reasonLabel, refusal, stateLabel, type Download } from '../core/marketplace/packages.ts';

  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, notify, guard }: Props = $props();

  interface Version {
    _id: string; packageId: string; version: string; digest: string; publicKey: string; kind: string; handle: string; publisherName: string;
    domain: string | null; verifiedAt: number | null; before: string | null; beforePermissions: string[] | null;
    manifest: { name: string; summary: string; permissions: string[]; changelog?: string; license?: string; source?: string | null };
  }
  interface Pack { _id: string; kind: string; state: string; featured: boolean; reason: string | null; version: string | null; name: string | null; handle: string; suspendedAt: number | null; installs: number; reports: number }
  interface Publisher { _id: string; handle: string; name: string; domain: string | null; verifiedAt: number | null; suspendedAt: number | null; reason: string | null; packages: number }
  interface Report { _id: string; packageId: string; version: string | null; reason: string; detail: string; reporter: string | null; kind: string; state: string }
  interface Bot { id: string; name: string; description: string | null; approved: boolean; featured: boolean; verified: boolean; executableBotId: string | null }

  const VIEWS = [
    { id: 'waiting', list: 'versions', labelKey: 'mkt_adm_waiting' }, { id: 'reports', list: 'reports', labelKey: 'mkt_adm_reports' },
    { id: 'packages', list: 'packages', labelKey: 'mkt_packages' }, { id: 'publishers', list: 'publishers', labelKey: 'mkt_adm_publishers' },
    { id: 'bots', list: 'bots', labelKey: 'mkt_adm_bots' },
  ] as const;
  type View = typeof VIEWS[number]['id'];
  const PAGE = 50;

  let view = $state<View>('waiting');
  let rows = $state<{ waiting: Version[]; reports: Report[]; packages: Pack[]; publishers: Publisher[]; bots: Bot[] }>({ waiting: [], reports: [], packages: [], publishers: [], bots: [] });
  let offset = $state(0);
  let search = $state('');
  let failed = $state('');
  let ready = $state(false);
  let busy = $state(false);
  let asked = 0;
  const count = $derived(rows[view].length);
  const searchable = $derived(view === 'packages' || view === 'bots');

  async function load(wanted = offset): Promise<void> {
    const mine = ++asked;
    const query = new URLSearchParams({ limit: String(PAGE), offset: String(wanted) });
    if (searchable && search.trim()) query.set('q', search.trim());
    const now = view;
    const answer = await request(`/admin/marketplace/${now}?${query}`);
    if (mine !== asked) return; // a later question is on its way
    failed = answer.ok ? '' : safeApiErrorMessage(answer, t('ui_admin_verileri_yuklenemedi'), { report: true });
    if (failed) { ready = false; return; }
    const data = await answer.json() as Record<string, unknown[]>;
    if (mine !== asked) return;
    rows = { ...rows, [now]: data[VIEWS.find(({ id }) => id === now)!.list] ?? [] };
    offset = wanted;
    ready = true;
    if (!rows[now].length && wanted > 0) await load(Math.max(0, wanted - PAGE)); // the last one of the last page went
  }
  function show(next: View): void { view = next; offset = 0; search = ''; ready = false; void guard(() => load(0)); }

  async function act(run: () => Promise<Response | null>): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await guard(async () => {
        const answer = await run();
        if (!answer) return;
        if (answer.ok) notify(t('mkt_adm_done'), 'success');
        else notify(refusal(await answer.json().catch(() => ({})) as { error?: string }) ?? t('adm_op_failed'), 'error');
        await load(); // also after a refusal: what is shown was not what is
      });
    } finally { busy = false; }
  }
  const send = (path: string, method: string, body: object = {}): Promise<Response> =>
    request(`/admin/marketplace${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const at = encodeURIComponent;
  /** Asks for the reason; null when the person thought better of it. */
  async function why(title: string, seen: boolean, name: string): Promise<string | null> {
    const reason = (await promptProductText({ title, message: `${name}\n${seen ? t('mkt_adm_reason_about') : t('mkt_adm_reason_log')}`, placeholder: t('mkt_adm_reason'), maxLength: 500, confirmLabel: title, tone: 'danger' }))?.trim();
    if (reason === '') notify(t('adm_all_required', 'Tüm alanlar zorunlu'), 'error');
    return reason || null;
  }
  const withReason = (title: string, seen: boolean, name: string, run: (reason: string) => Promise<Response>): Promise<void> =>
    act(async () => { const reason = await why(title, seen, name); return reason ? run(reason) : null; });

  /** The bytes that would be let through, after their signature was checked here. */
  const content = (one: Version): Promise<void> => guard(async () => {
    const answer = await request(`/marketplace/packages/${at(one.packageId)}/versions/${at(one.version)}/download`);
    if (!answer.ok) return notify(t('mkt_err_not_available'), 'error');
    const got = await answer.json() as Download;
    try { await checked(got, { id: one.packageId, publicKey: one.publicKey }); } catch (cause) {
      return notify(cause instanceof PackageProblem ? cause.message : t('mkt_err_signature'), 'error');
    }
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([got.package], { type: 'application/json' })), download: `${one.packageId}-${one.version}.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  });
  const approve = (one: Version): Promise<void> => act(async () => {
    const wants = one.manifest.permissions.length ? one.manifest.permissions.map((p) => `• ${permissionLabel(p)}`).join('\n') : t('mkt_wants_nothing');
    if (!await confirmProductAction({ title: `${t('mkt_adm_approve')}: ${one.packageId} ${one.version}`, message: wants, confirmLabel: t('mkt_adm_approve') })) return null;
    return send(`/versions/${at(one._id)}/review`, 'POST', { decision: 'approve', digest: one.digest });
  });
  const added = (one: Version): string[] => (one.beforePermissions ? one.manifest.permissions.filter((p) => !one.beforePermissions!.includes(p)) : []);
  const linkBot = (one: Bot): Promise<void> => act(async () => {
    const id = await promptProductText({ title: t('mkt_adm_bot_link'), message: `${one.name}\n${t('mkt_adm_bot_link_about')}`, initialValue: one.executableBotId ?? '', maxLength: 128, confirmLabel: t('mkt_adm_bot_link') });
    return id === null ? null : send(`/bots/${at(one.id)}`, 'PATCH', { executableBotId: id.trim() || null });
  });
  const removeBot = (one: Bot): Promise<void> => act(async () => (await confirmProductAction({
    title: t('ui_marketplace_botunu_sil'), message: t('adm_bot_delete_q', undefined, { name: one.name }), confirmLabel: t('ui_botu_sil', 'Botu sil'), tone: 'danger',
  }) ? request(`/admin/marketplace/bots/${at(one.id)}`, { method: 'DELETE' }) : null));

  onMount(() => { void guard(() => load(0)); });
</script>

{#snippet button(label: string, run: () => Promise<void>, danger = false)}
  <button class:danger disabled={busy} onclick={() => void run()}>{label}</button>
{/snippet}

<div class="market">
  <div class="row" role="group" aria-label="Marketplace">
    {#each VIEWS as option (option.id)}<button class="view" aria-pressed={view === option.id} onclick={() => show(option.id)}>{t(option.labelKey)}</button>{/each}
  </div>
  {#if searchable}
    <form class="row" onsubmit={(event) => { event.preventDefault(); void guard(() => load(0)); }}>
      <input type="search" bind:value={search} maxlength="100" placeholder={view === 'bots' ? t('attr_bot_ara_0294678', 'Bot ara') : t('mkt_search')} aria-label={view === 'bots' ? t('attr_bot_ara_0294678', 'Bot ara') : t('mkt_search')} />
      <button type="submit">{t('search')}</button>
    </form>
  {/if}
  {#if failed}<p class="note" role="alert">{failed}</p>{:else if ready && !count}<p class="note">{t('mkt_adm_empty')}</p>{/if}

  {#if ready}
  <ul>
    {#if view === 'waiting'}
      {#each rows.waiting as one (one._id)}
        <li>
          <div class="what">
            <strong>{one.manifest.name}</strong> · {one.packageId} · {one.before ? `${one.before} → ${one.version}` : one.version} · {kindLabel(one.kind)}
            <small>{t('mkt_by', undefined, { name: `${one.publisherName} (${one.handle})` })} · {one.verifiedAt ? t('mkt_verified', undefined, { domain: one.domain ?? '' }) : t('mkt_not_verified')}</small>
            <small>{one.manifest.summary}</small>
            <small>{one.manifest.permissions.length ? one.manifest.permissions.map(permissionLabel).join(' · ') : t('mkt_wants_nothing')}</small>
            {#if added(one).length}<small class="alert">{t('mkt_adm_new_rights', undefined, { list: added(one).map(permissionLabel).join(' · ') })}</small>{/if}
            {#if one.manifest.changelog}<small>{one.manifest.changelog}</small>{/if}
            <small class="mono">SHA-256 {one.digest}</small>
          </div>
          <div class="row">
            {@render button(t('mkt_adm_look'), () => content(one))}
            {@render button(t('mkt_adm_approve'), () => approve(one))}
            {@render button(t('mkt_adm_reject'), () => withReason(t('mkt_adm_reject'), true, `${one.packageId} ${one.version}`, (reason) => send(`/versions/${at(one._id)}/review`, 'POST', { decision: 'reject', digest: one.digest, reason })), true)}
          </div>
        </li>
      {/each}
    {:else if view === 'reports'}
      {#each rows.reports as one (one._id)}
        <li>
          <div class="what">
            <strong>{one.packageId}</strong> {one.version ?? ''} · {kindLabel(one.kind)} · {stateLabel(one.state)}
            <small class="alert">{reasonLabel(one.reason)}{#if one.reporter} · @{one.reporter}{/if}</small>
            {#if one.detail}<small>{one.detail}</small>{/if}
          </div>
          <div class="row">
            {#if one.state !== 'revoked'}{@render button(t('mkt_adm_revoke'), () => withReason(t('mkt_adm_revoke'), true, one.packageId, (reason) => send(`/packages/${at(one.packageId)}/revoke`, 'POST', { reason })), true)}{/if}
            {@render button(t('mkt_adm_close'), () => withReason(t('mkt_adm_close'), false, one.packageId, (reason) => send(`/reports/${at(one._id)}/close`, 'POST', { reason })))}
          </div>
        </li>
      {/each}
    {:else if view === 'packages'}
      {#each rows.packages as one (one._id)}
        <li>
          <div class="what">
            <strong>{one.featured ? '⭐ ' : ''}{one.name ?? one._id}</strong> · {one._id} {one.version ?? ''} · {kindLabel(one.kind)} · {stateLabel(one.state)}
            <small>{one.handle} · {t('mkt_uses', undefined, { count: one.installs })}{#if one.reports} · {t('mkt_adm_reports')}: {one.reports}{/if}</small>
            {#if one.reason}<small class="alert">{one.reason}</small>{/if}
          </div>
          <div class="row">
            {@render button(one.featured ? t('mkt_adm_unfeature') : t('mkt_adm_feature'), () => act(() => send(`/packages/${at(one._id)}/featured`, 'PUT', { featured: !one.featured })))}
            {#if one.state === 'revoked'}{@render button(t('mkt_adm_restore'), () => act(() => send(`/packages/${at(one._id)}/restore`, 'POST')))}
            {:else}{@render button(t('mkt_adm_revoke'), () => withReason(t('mkt_adm_revoke'), true, one._id, (reason) => send(`/packages/${at(one._id)}/revoke`, 'POST', { reason })), true)}{/if}
          </div>
        </li>
      {/each}
    {:else if view === 'publishers'}
      {#each rows.publishers as one (one._id)}
        <li>
          <div class="what">
            <strong>{one.name}</strong> · {one.handle} · {t('mkt_packages')}: {one.packages}
            <small>{one.verifiedAt ? t('mkt_verified', undefined, { domain: one.domain ?? '' }) : t('mkt_not_verified')}</small>
            {#if one.suspendedAt}<small class="alert">{t('mkt_blocked', undefined, { reason: one.reason ?? '' })}</small>{/if}
          </div>
          <div class="row">
            {#if one.suspendedAt}{@render button(t('mkt_adm_unsuspend'), () => act(() => send(`/publishers/${at(one._id)}/suspended`, 'PUT', { suspended: false })))}
            {:else}{@render button(t('mkt_adm_suspend'), () => withReason(t('mkt_adm_suspend'), true, one.name, (reason) => send(`/publishers/${at(one._id)}/suspended`, 'PUT', { suspended: true, reason })), true)}{/if}
          </div>
        </li>
      {/each}
    {:else}
      {#each rows.bots as one (one.id)}
        <li>
          <div class="what">
            <strong>{one.featured ? '⭐ ' : ''}{one.name}</strong>{#if one.verified} ✓{/if} · {one.id} · {one.approved ? stateLabel('approved') : stateLabel('pending')}
            {#if one.description}<small>{one.description}</small>{/if}
            {#if one.executableBotId}<small class="mono">{one.executableBotId}</small>{/if}
          </div>
          <div class="row">
            {#if one.approved}{@render button(t('mkt_adm_revoke'), () => withReason(t('mkt_adm_revoke'), false, one.name, (reason) => send(`/bots/${at(one.id)}`, 'PATCH', { approved: false, reason })), true)}
            {:else}{@render button(t('mkt_adm_approve'), () => act(() => send(`/bots/${at(one.id)}`, 'PATCH', { approved: true })))}{/if}
            {@render button(one.featured ? t('mkt_adm_unfeature') : t('mkt_adm_feature'), () => act(() => send(`/bots/${at(one.id)}`, 'PATCH', { featured: !one.featured })))}
            {@render button(one.verified ? t('mkt_adm_unverify') : t('mkt_pub_verify'), () => act(() => send(`/bots/${at(one.id)}`, 'PATCH', { verified: !one.verified })))}
            {@render button(t('mkt_adm_bot_link'), () => linkBot(one))}
            {@render button(t('ui_botu_sil', 'Botu sil'), () => removeBot(one), true)}
          </div>
        </li>
      {/each}
    {/if}
  </ul>
  {#if offset > 0 || count === PAGE}
    <div class="row">
      <button disabled={offset === 0} onclick={() => void guard(() => load(Math.max(0, offset - PAGE)))}>{t('adm_prev', '← Önceki')}</button>
      <button disabled={count < PAGE} onclick={() => void guard(() => load(offset + PAGE))}>{t('markup_sonraki_acceaf9')}</button>
    </div>
  {/if}
  {/if}
</div>

<style>
  .market { display: grid; gap: 16px; max-width: 980px; color: var(--bridge-text); font-size: calc(13px * var(--font-scale, 1)); }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .view[aria-pressed='true'] { border-color: var(--bridge-blue); font-weight: 600; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: grid; gap: 10px; padding: 14px 0; border-bottom: 1px solid var(--border-subtle); }
  .what { min-width: 0; overflow-wrap: anywhere; line-height: 1.5; }
  small { display: block; white-space: pre-line; }
  .note, small { color: var(--bridge-muted); }
  .note { margin: 0; }
  small.alert { color: var(--bridge-danger); }
  .mono { font-family: var(--font-mono, monospace); }
  input { flex: 1 1 220px; max-width: 420px; min-height: 36px; padding: 6px 10px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; }
  button { min-height: 34px; padding: 5px 13px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .danger { color: var(--bridge-danger); }
  :is(button, input):focus-visible { outline: 2px solid var(--bridge-blue); outline-offset: 2px; }
</style>
