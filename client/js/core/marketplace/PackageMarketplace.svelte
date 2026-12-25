<!-- client/js/core/marketplace/PackageMarketplace.svelte -->
<!--
  Themes, plugins, games and templates (docs/MARKETPLACE.md), inside the marketplace window. Nothing is installed without the
  person having seen what it asks for, and a theme is worn only when its signature is right here in the browser.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { safeApiErrorMessage } from '../api-error.ts';
  import { confirmProductAction, promptProductText } from '../product-dialog.ts';
  import PublisherPanel from './PublisherPanel.svelte';
  import { activeLook, readLook, takeOffLook, wearLook } from './look.ts';
  import { KINDS, PackageProblem, REPORT_REASONS, categoryLabel, checked, kindLabel, obstacles, permissionLabel, refusal, type Detail, type Download, type Install, type Kind, type Listed } from './packages.ts';

  interface Props { server: { id: string; name: string } | null; canManage: boolean }
  const { server, canManage }: Props = $props();

  const PAGE = 24;
  type View = Kind | 'mine' | 'publish';
  let view = $state<View>('theme');
  let categories = $state<Record<string, string[]>>({});
  let category = $state('');
  let search = $state('');
  let listed = $state<Listed[]>([]);
  let total = $state(0);
  let installs = $state<Install[]>([]);
  let open = $state<Detail | null>(null);
  let reporting = $state(false);
  let report = $state({ reason: 'malicious', detail: '' });
  let worn = $state(activeLook()?.packageId ?? '');
  let failed = $state('');
  let ready = $state(false);
  let busy = $state(false);
  let asked = 0;

  const notify = (text: string, kind: 'success' | 'error' = 'success'): void => { void BridgeRegistry.call('toast', text, kind); };
  async function request(path: string, init?: RequestInit): Promise<Response> {
    const apiFetch = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!apiFetch) throw new Error('apiFetch is not there');
    return apiFetch(`${(globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin}/api/marketplace${path}`, init);
  }
  const send = (path: string, method: string, body: object = {}): Promise<Response> =>
    request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const say = (cause: unknown): void => notify(cause instanceof PackageProblem ? cause.message : safeApiErrorMessage(cause, t('adm_op_failed'), { report: true }), 'error');
  const at = (id: string): string => `/packages/${encodeURIComponent(id)}`;

  const isKind = (value: View): value is Kind => (KINDS as readonly string[]).includes(value);
  /** Of what is seen now: mine, or for a plugin that of the community. */
  const installOf = (one: { id: string; kind: Kind }): Install | undefined => installs.find((i) => i.packageId === one.id && (one.kind === 'plugin' ? i.serverId === server?.id : i.serverId === null));

  async function loadInstalls(): Promise<void> {
    const answers = await Promise.all([request('/installs'), server && canManage ? request(`/installs?serverId=${encodeURIComponent(server.id)}`) : null]);
    const lists = await Promise.all(answers.map(async (answer) => (answer?.ok ? (await answer.json() as { installs: Install[] }).installs : [])));
    installs = lists.flat();
  }
  async function load(more = false): Promise<void> {
    const mine = ++asked;
    failed = '';
    if (!more) { ready = false; listed = []; }
    try {
      if (isKind(view)) {
        const query = new URLSearchParams({ kind: view, limit: String(PAGE), offset: String(more ? listed.length : 0) });
        if (category) query.set('category', category);
        if (search.trim()) query.set('q', search.trim());
        const [answer] = await Promise.all([request(`/packages?${query}`), more ? null : loadInstalls()]);
        if (mine !== asked) return;
        if (!answer.ok) { failed = safeApiErrorMessage(answer, t('mkt_failed'), { report: true }); return; }
        const data = await answer.json() as { packages: Listed[]; total: number };
        if (mine !== asked) return;
        listed = more ? [...listed, ...data.packages.filter((one) => !listed.some((l) => l.id === one.id))] : data.packages;
        total = data.total;
      } else if (view === 'mine') await loadInstalls();
      if (mine === asked) ready = true;
    } catch (cause) { if (mine === asked) failed = safeApiErrorMessage(cause, t('mkt_failed'), { report: true }); }
  }
  function show(next: View): void { view = next; category = ''; open = null; void load(); }

  async function act(run: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    try { await run(); } catch (cause) { say(cause); } finally { busy = false; }
  }
  async function detail(id: string): Promise<Detail> {
    const answer = await request(at(id));
    if (!answer.ok) throw new PackageProblem(answer.status === 404 ? t('mkt_err_not_available') : t('mkt_failed'));
    return await answer.json() as Detail;
  }
  const look = (id: string): Promise<void> => act(async () => { open = await detail(id); reporting = false; report = { reason: 'malicious', detail: '' }; });

  async function refused(answer: Response): Promise<PackageProblem> {
    const body = await answer.json().catch(() => ({})) as { error?: string };
    return new PackageProblem(refusal(body) ?? t('adm_op_failed'));
  }

  type Look = ReturnType<typeof readLook>;
  async function lookOf(one: Detail, version = one.version): Promise<Look> {
    const got = await request(`${at(one.id)}/versions/${encodeURIComponent(version)}/download`);
    if (!got.ok) throw new PackageProblem(t('mkt_err_not_available'));
    const doc = await checked(await got.json() as Download, one) as { content?: { look?: unknown } };
    return readLook(doc.content?.look);
  }
  function changed(): void { worn = activeLook()?.packageId ?? ''; document.dispatchEvent(new CustomEvent('bridge:look-changed')); }
  function wear(one: { id: string; version: string }, look: Look): void {
    wearLook({ packageId: one.id, version: one.version, theme: look.theme, vars: look.vars });
    changed();
  }
  /** A theme that is installed, after another one was chosen. */
  const wearAgain = (mine: Install): Promise<void> => act(async () => {
    const look = await lookOf(await detail(mine.packageId), mine.version);
    wear({ id: mine.packageId, version: mine.version }, look);
    if (look.plain) notify(t('mkt_plain_look'));
  });

  /** Installs or updates, after showing what the package asks for. */
  const install = (id: string): Promise<void> => act(async () => {
    const one = await detail(id);
    const stopped = obstacles(one);
    if (stopped.length) throw new PackageProblem(stopped.join(' · '));
    if (one.kind === 'plugin' && (!server || !canManage)) throw new PackageProblem(t('mkt_needs_community'));
    // What a theme looks like is known before anything is written down.
    const look = one.kind === 'theme' ? await lookOf(one) : null;
    const wants = one.permissions.length ? `${t('mkt_wants')}:\n${one.permissions.map((p) => `• ${permissionLabel(p)}`).join('\n')}` : t('mkt_wants_nothing');
    const who = one.publisher.verified ? t('mkt_verified', undefined, { domain: one.publisher.domain ?? '' }) : t('mkt_not_verified');
    const into = one.kind === 'plugin' ? `\n${t('mkt_into', undefined, { name: server!.name })}` : '';
    if (!await confirmProductAction({ title: `${one.name} ${one.version}`, message: `${t('mkt_by', undefined, { name: one.publisher.name })} · ${who}${into}\n\n${wants}`, confirmLabel: t('mkt_install') })) return;
    const body: Record<string, unknown> = { packageId: id, version: one.version, acceptedPermissions: one.permissions, ...(one.kind === 'plugin' ? { serverId: server!.id } : {}) };
    let answer = await send('/installs', 'POST', body);
    if (answer.status === 409) {
      const said = await answer.clone().json().catch(() => ({})) as { error?: string; publicKey?: string };
      if (said.error === 'publisher_key_changed' && said.publicKey) {
        if (!await confirmProductAction({ title: t('mkt_key_changed'), message: t('mkt_key_changed_about', undefined, { key: said.publicKey }), confirmLabel: t('mkt_accept_key'), tone: 'danger' })) return;
        answer = await send('/installs', 'POST', { ...body, acceptedKey: said.publicKey });
      }
    }
    if (!answer.ok) throw await refused(answer);
    if (look) wear(one, look);
    notify(look?.plain ? t('mkt_plain_look') : t('mkt_installed', undefined, { name: one.name }));
    await loadInstalls();
  });

  const remove = (one: Install): Promise<void> => act(async () => {
    const answer = await request(`/installs/${encodeURIComponent(one.id)}`, { method: 'DELETE' });
    if (!answer.ok) throw await refused(answer);
    if (activeLook()?.packageId === one.packageId) { takeOffLook(); changed(); }
    notify(t('mkt_removed', undefined, { name: one.name }));
    await loadInstalls();
  });

  const useTemplate = (one: Detail): Promise<void> => act(async () => {
    const stopped = obstacles(one);
    if (stopped.length) throw new PackageProblem(stopped.join(' · '));
    const name = (await promptProductText({ title: t('mkt_community_name'), message: one.summary, initialValue: one.name, confirmLabel: t('mkt_use_template') }))?.trim();
    if (!name) return;
    const answer = await send(`${at(one.id)}/use`, 'POST', { version: one.version, name: name.slice(0, 50) });
    if (!answer.ok) throw await refused(answer);
    notify(t('mkt_created'));
    if (BridgeRegistry.has('loadServers')) await BridgeRegistry.call('loadServers');
  });

  const sendReport = (one: Detail): Promise<void> => act(async () => {
    const answer = await send(`${at(one.id)}/report`, 'POST', { reason: report.reason, detail: report.detail.trim(), version: one.version });
    if (!answer.ok) throw await refused(answer);
    reporting = false;
    notify(t('mkt_reported'));
  });

  onMount(() => {
    void load();
    void request('/categories').then(async (answer) => {
      if (answer.ok) categories = Object.fromEntries((await answer.json() as { kinds: Array<{ kind: string; categories: string[] }> }).kinds.map((one) => [one.kind, one.categories]));
    }).catch(() => undefined); // without them there is only no filter
  });
</script>

{#snippet buttons(one: { id: string; kind: Kind })}
  {@const mine = installOf(one)}
  {#if mine}
    {#if mine.update}<button class="main" disabled={busy} onclick={() => void install(one.id)}>{t('mkt_update', undefined, { version: mine.update })}</button>{/if}
    {#if mine.kind === 'theme' && !mine.blocked && worn !== mine.packageId}<button class="main" disabled={busy} onclick={() => void wearAgain(mine)}>{t('mkt_wear')}</button>{/if}
    <button disabled={busy} onclick={() => void remove(mine)}>{t('mkt_remove')}</button>
  {:else}
    <button class="main" disabled={busy} onclick={() => void install(one.id)}>{one.kind === 'theme' ? t('mkt_use_theme') : t('mkt_install')}</button>
  {/if}
{/snippet}

<div class="packages">
  <div class="kinds" role="group" aria-label={t('mkt_packages')}>
    {#each KINDS as kind (kind)}<button aria-pressed={view === kind} onclick={() => show(kind)}>{kindLabel(kind)}</button>{/each}
    <button aria-pressed={view === 'mine'} onclick={() => show('mine')}>{t('mkt_mine')}</button>
    <button aria-pressed={view === 'publish'} onclick={() => show('publish')}>{t('mkt_publish')}</button>
  </div>

  {#if view === 'publish'}
    <PublisherPanel {request} {notify} />
  {:else if open}
    {@const one = open}
    {@const stopped = obstacles(one)}
    <article class="detail">
      <button class="back" onclick={() => { open = null; }}>← {kindLabel(one.kind)}</button>
      <h3>{one.name} <small>{one.version}</small></h3>
      <p class="muted">{t('mkt_by', undefined, { name: one.publisher.name })} · {one.publisher.verified ? t('mkt_verified', undefined, { domain: one.publisher.domain ?? '' }) : t('mkt_not_verified')}</p>
      <p>{one.summary}</p>
      {#if one.description}<p class="long">{one.description}</p>{/if}
      <section>
        <h4>{one.permissions.length ? t('mkt_wants') : t('mkt_wants_nothing')}</h4>
        {#if one.permissions.length}<ul>{#each one.permissions as name (name)}<li>{permissionLabel(name)}</li>{/each}</ul>{/if}
      </section>
      <p class="muted">{one.id} · {one.license}{#if one.homepage} · <a href={one.homepage} target="_blank" rel="noopener noreferrer nofollow">{new URL(one.homepage).hostname}</a>{/if}{#if one.source} · <a href={one.source} target="_blank" rel="noopener noreferrer nofollow">{new URL(one.source).hostname}</a>{/if}</p>
      {#if stopped.length}<p class="bad" role="status">{stopped.join(' · ')}</p>{/if}
      {#if one.kind === 'plugin' && !(server && canManage)}<p class="muted">{t('mkt_needs_community')}</p>{/if}
      <div class="row">
        {#if one.kind === 'template'}<button class="main" disabled={busy || stopped.length > 0} onclick={() => void useTemplate(one)}>{t('mkt_use_template')}</button>
        {:else if !stopped.length || installOf(one)}{#if one.kind !== 'plugin' || (server && canManage)}{@render buttons(one)}{/if}{/if}
        <button aria-expanded={reporting} onclick={() => { reporting = !reporting; }}>{t('mkt_report')}</button>
      </div>
      {#if reporting}
        <form onsubmit={(event) => { event.preventDefault(); void sendReport(one); }}>
          <label>{t('mkt_report_why')}<select bind:value={report.reason}>{#each REPORT_REASONS as option (option.id)}<option value={option.id}>{t(option.labelKey)}</option>{/each}</select></label>
          <label>{t('mkt_report_detail')}<textarea rows="3" maxlength="1000" bind:value={report.detail}></textarea></label>
          <button type="submit" disabled={busy}>{t('mkt_report')}</button>
        </form>
      {/if}
    </article>
  {:else}
    {#if isKind(view)}
      <form class="row" onsubmit={(event) => { event.preventDefault(); void load(); }}>
        <input type="search" maxlength="100" bind:value={search} placeholder={t('mkt_search')} aria-label={t('mkt_search')} />
        <select bind:value={category} aria-label={t('mkt_all_categories')} onchange={() => void load()}>
          <option value="">{t('mkt_all_categories')}</option>
          {#each categories[view] ?? [] as id (id)}<option value={id}>{categoryLabel(id)}</option>{/each}
        </select>
        <button type="submit">{t('search')}</button>
      </form>
    {/if}
    {#if failed}
      <p class="bad" role="alert">{failed} <button onclick={() => void load()}>{t('retry')}</button></p>
    {:else if !ready}
      <p class="muted" role="status">{t('sso_loading')}</p>
    {:else if view === 'mine'}
      <ul class="mine">
        {#each installs as one (one.id)}
          <li>
            <div><strong>{one.name}</strong> <small>{one.version} · {kindLabel(one.kind)}{#if one.serverId && server}{` · ${server.name}`}{/if}</small>
              {#if one.blocked}<p class="bad">{t('mkt_blocked', undefined, { reason: one.blocked })}</p>{/if}</div>
            <div class="row">
              {#if one.update}<button class="main" disabled={busy} onclick={() => void install(one.packageId)}>{t('mkt_update', undefined, { version: one.update })}</button>{/if}
              {#if one.kind === 'theme' && !one.blocked && worn !== one.packageId}<button class="main" disabled={busy} onclick={() => void wearAgain(one)}>{t('mkt_wear')}</button>{/if}
              <button disabled={busy} onclick={() => void remove(one)}>{t('mkt_remove')}</button>
            </div>
          </li>
        {:else}<li class="muted">{t('mkt_none')}</li>{/each}
      </ul>
    {:else}
      <div class="grid">
        {#each listed as one (one.id)}
          <button class="card" disabled={busy} onclick={() => void look(one.id)}>
            <strong>{#if one.featured}⭐ {/if}{one.name}</strong>
            <small>{one.publisher.name}{#if one.publisher.verified} ✓{/if} · {t('mkt_uses', undefined, { count: one.installs })}</small>
            <span>{one.summary}</span>
            {#if installOf(one)}<small class="have">{t('mkt_mine')}</small>{/if}
          </button>
        {:else}<p class="muted">{t('mkt_none')}</p>{/each}
      </div>
      {#if listed.length < total}<button onclick={() => void load(true)}>{t('surface_daha_fazla_yukle_776858')}</button>{/if}
    {/if}
  {/if}
</div>

<style>
  .packages { display: grid; gap: 14px; align-content: start; color: var(--text-primary); font-size: var(--text-sm-p, 13px); }
  .kinds, .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .kinds button { border-radius: var(--radius-pill); }
  .kinds button[aria-pressed='true'] { background: var(--brand-muted); border-color: var(--brand); font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .card { display: grid; gap: 4px; align-content: start; padding: 13px; text-align: left; border-radius: var(--radius-surface); background: var(--bg-1); }
  .card:hover { background: var(--bg-3); }
  .card span { color: var(--text-secondary); }
  .have { color: var(--green); }
  .detail { display: grid; gap: 10px; max-width: 680px; }
  .detail section { padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-surface); background: var(--bg-1); }
  .detail form { display: grid; gap: 10px; justify-items: start; }
  .long { white-space: pre-line; color: var(--text-secondary); line-height: 1.5; }
  h3, h4, p, ul { margin: 0; overflow-wrap: anywhere; }
  h4 { font-size: inherit; }
  ul { padding-left: 18px; line-height: 1.6; }
  .mine { padding: 0; list-style: none; }
  .mine li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--border); }
  small, .muted { color: var(--text-muted); font-weight: 400; }
  .bad { color: var(--danger); }
  a { color: var(--brand-ink); }
  .back { justify-self: start; }
  label { display: grid; gap: 5px; width: min(420px, 100%); color: var(--text-secondary); }
  input, select, textarea, button { font: inherit; min-height: 34px; padding: 6px 11px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--bg-3); color: var(--text-primary); }
  input, select, textarea { background: var(--bg-input); }
  input[type='search'] { flex: 1 1 180px; }
  button { cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  .main { border-color: transparent; background: var(--brand-active); color: var(--text-on-solid); font-weight: 600; }
  :is(button, input, select, textarea, a):focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
</style>
