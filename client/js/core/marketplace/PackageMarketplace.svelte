<!-- client/js/core/marketplace/PackageMarketplace.svelte -->
<!--
  Themes, plugins, games and templates (docs/MARKETPLACE.md), inside the marketplace window. Nothing is installed without the
  person having seen what it asks for, and a theme is worn only when its signature is right here in the browser.
-->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { localeTag, t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { safeApiErrorMessage } from '../api-error.ts';
  import { confirmProductAction, promptProductText } from '../product-dialog.ts';
  import PublisherPanel from './PublisherPanel.svelte';
  import { activeLook, readLook, restoreLook, wearLook } from './look.ts';
  import { KINDS, PackageProblem, REPORT_REASONS, categoryLabel, checked, clientLabels, needs, kindLabel, obstacles, permissionLabel, refusal, type Detail, type Download, type Install, type Kind, type Listed } from './packages.ts';

  interface Props { server: { id: string; name: string } | null; canManage: boolean }
  const { server, canManage }: Props = $props();

  const PAGE = 24;
  type Integrity = 'checking' | 'ok' | 'bad' | 'unknown';
  type View = Kind | 'mine' | 'publish';
  let view = $state<View>('theme');
  let categories = $state<Record<string, string[]>>({});
  let category = $state('');
  let search = $state('');
  let sort = $state('');
  let listed = $state<Listed[]>([]);
  let total = $state(0);
  let installs = $state<Install[]>([]);
  let open = $state<Detail | null>(null);
  let reporting = $state(false);
  let report = $state({ reason: 'malicious', detail: '' });
  /** What this browser found out about the package that is open. */
  let integrity = $state<Integrity>('checking');
  let worn = $state(activeLook()?.packageId ?? '');
  let failed = $state('');
  let ready = $state(false);
  let busy = $state(false);
  /** What is being done to which package, so that its own button says so. */
  let doing = $state<{ id: string; words: string } | null>(null);
  let root = $state<HTMLElement>();
  let asked = 0;
  /** Lists that have just been fetched: going back and forth asks for nothing twice, and leaves the searches of the minute alone. */
  const FRESH = 60_000;
  const seen = new Map<string, { at: number; packages: Listed[]; total: number }>();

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

  /** The answer that was no list. What was known stays: nothing installed is something else than not known. */
  async function loadInstalls(): Promise<Response | null> {
    const answers = await Promise.all([request('/installs'), server && canManage ? request(`/installs?serverId=${encodeURIComponent(server.id)}`) : null]);
    const bad = answers.find((answer) => answer && !answer.ok);
    if (bad) return bad;
    const lists = await Promise.all(answers.map(async (answer) => (answer ? (await answer.json() as { installs: Install[] }).installs : [])));
    installs = lists.flat();
    return null;
  }
  async function load(more = false, anew = false): Promise<void> {
    const mine = ++asked;
    failed = '';
    if (!more) { ready = false; listed = []; }
    try {
      if (isKind(view)) {
        const query = new URLSearchParams({ kind: view, limit: String(PAGE), offset: String(more ? listed.length : 0) });
        if (category) query.set('category', category);
        if (search.trim()) query.set('q', search.trim());
        if (sort) query.set('sort', sort);
        if (anew) seen.clear();
        const kept = seen.get(String(query));
        let data = kept && Date.now() - kept.at < FRESH ? kept : null;
        const [answer] = await Promise.all([data ? null : request(`/packages?${query}`), more ? null : loadInstalls()]);
        if (mine !== asked) return;
        if (answer) {
          if (!answer.ok) { failed = safeApiErrorMessage(answer, t('mkt_failed'), { report: true }); return; }
          data = { ...await answer.json() as { packages: Listed[]; total: number }, at: Date.now() };
          seen.set(String(query), data);
          if (mine !== asked) return;
        }
        if (!data) return;
        listed = more ? [...listed, ...data.packages.filter((one) => !listed.some((l) => l.id === one.id))] : data.packages;
        total = data.total;
      } else if (view === 'mine') {
        const bad = await loadInstalls();
        if (mine !== asked) return;
        if (bad) { failed = safeApiErrorMessage(bad, t('mkt_failed'), { report: true }); return; }
      }
      if (mine === asked) ready = true;
    } catch (cause) { if (mine === asked) failed = offline() ? t('mkt_offline') : safeApiErrorMessage(cause, t('mkt_failed'), { report: true }); }
  }
  function show(next: View): void { view = next; category = ''; search = ''; open = null; void load(); }
  const offline = (): boolean => globalThis.navigator?.onLine === false;
  function clear(): void { category = ''; search = ''; void load(); }
  const dated = (at?: number): string => (at ? new Date(at).toLocaleDateString(localeTag(), { day: 'numeric', month: 'long', year: 'numeric' }) : '');
  /** Where the keyboard goes on: to what came up, or back to the card it came from. */
  async function goTo(selector: string): Promise<void> { await tick(); root?.querySelector<HTMLElement>(selector)?.focus(); }
  function back(): void { const id = open?.id; open = null; if (id) void goTo(`[data-package="${CSS.escape(id)}"]`); }

  async function act(run: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    try { await run(); } catch (cause) { say(cause); } finally { busy = false; doing = null; }
  }
  async function detail(id: string): Promise<Detail> {
    const answer = await request(at(id));
    if (!answer.ok) throw new PackageProblem(answer.status === 404 ? t('mkt_err_not_available') : t('mkt_failed'));
    return await answer.json() as Detail;
  }
  async function look(id: string): Promise<void> {
    await act(async () => { open = await detail(id); reporting = false; report = { reason: 'malicious', detail: '' }; });
    if (open?.id !== id) return;
    void examine(open);
    await goTo('.detail h3'); // once nothing is held back any more
  }

  /** Fetches the signed bytes and checks them here, before anybody is asked to agree to anything. */
  async function examine(one: Detail): Promise<void> {
    integrity = 'checking';
    let found: Integrity = 'unknown';
    try {
      const got = await request(`${at(one.id)}/versions/${encodeURIComponent(one.version)}/download`);
      if (got.ok) { await checked(await got.json() as Download, one); found = 'ok'; }
    } catch (cause) { if (cause instanceof PackageProblem) found = 'bad'; }
    if (open?.id === one.id && open.version === one.version) integrity = found;
  }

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

  const takeOff = (): void => { restoreLook(); changed(); };

  /** Installs or updates, after showing what the package asks for. */
  const install = (id: string): Promise<void> => act(async () => {
    const one = await detail(id);
    const stopped = obstacles(one);
    if (stopped.length) throw new PackageProblem(stopped.join(' · '));
    if (one.kind === 'plugin' && (!server || !canManage)) throw new PackageProblem(t('mkt_needs_community'));
    // What a theme looks like is known before anything is written down.
    const look = one.kind === 'theme' ? await lookOf(one) : null;
    const had = installOf(one);
    // Of an update, what it asks for beyond what was agreed to before is marked.
    const added = (name: string): string => (had && !had.permissions.includes(name) ? ` (${t('mkt_new_permission')})` : '');
    const wants = one.permissions.length ? `${t('mkt_wants')}:\n${one.permissions.map((p) => `• ${permissionLabel(p)}${added(p)}`).join('\n')}` : t('mkt_wants_nothing');
    const who = one.publisher.verified ? t('mkt_verified', undefined, { domain: one.publisher.domain ?? '' }) : t('mkt_not_verified');
    const into = one.kind === 'plugin' ? `\n${t('mkt_into', undefined, { name: server!.name })}` : '';
    if (!await confirmProductAction({ title: `${one.name} ${one.version}`, message: `${t('mkt_by', undefined, { name: one.publisher.name })}${one.publisher.verified ? ` · ${who}` : ''}${into}\n\n${wants}`, ...(one.publisher.verified ? {} : { warning: who }), confirmLabel: had ? t('mkt_update', undefined, { version: one.version }) : t('mkt_install') })) return;
    doing = { id, words: t('mkt_installing') };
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
    notify(look?.plain ? t('mkt_plain_look') : had ? t('mkt_updated', undefined, { name: one.name, version: one.version }) : t('mkt_installed', undefined, { name: one.name }));
    await loadInstalls();
  });

  const remove = (one: Install): Promise<void> => act(async () => {
    const means = one.kind === 'theme' ? t('mkt_remove_theme') : one.kind === 'plugin' ? t('mkt_remove_plugin', undefined, { name: server?.name ?? '' }) : t('mkt_remove_game');
    if (!await confirmProductAction({ title: t('mkt_remove_ask', undefined, { name: one.name }), message: means, confirmLabel: t('mkt_remove'), tone: 'danger' })) return;
    doing = { id: one.packageId, words: t('mkt_removing') };
    const answer = await request(`/installs/${encodeURIComponent(one.id)}`, { method: 'DELETE' });
    if (!answer.ok) throw await refused(answer);
    if (activeLook()?.packageId === one.packageId) takeOff();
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
    const back = (): void => { if (failed) void load(false, true); };
    window.addEventListener('online', back);
    void load();
    void request('/categories').then(async (answer) => {
      if (answer.ok) categories = Object.fromEntries((await answer.json() as { kinds: Array<{ kind: string; categories: string[] }> }).kinds.map((one) => [one.kind, one.categories]));
    }).catch(() => undefined); // without them there is only no filter
    return () => window.removeEventListener('online', back);
  });
</script>

{#snippet icon(kind: Kind)}
  <span class="ui-item-icon" aria-hidden="true"><svg viewBox="0 0 24 24">
    {#if kind === 'theme'}<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.6-2.2-.5-1.6.4-2.8 2-2.8H18a3 3 0 0 0 3-3c0-5.5-4-10-9-10Z" /><path d="M7.5 11h.01M10 7.5h.01M14.5 7.5h.01" />
    {:else if kind === 'plugin'}<path d="M9 7V4m6 3V4M6 7h12v4a6 6 0 0 1-12 0V7Zm6 10v4" />
    {:else if kind === 'game'}<path d="M7 7h10a5 5 0 0 1 4.8 6.4l-.9 3.1a2.3 2.3 0 0 1-4 .8L15 15H9l-1.9 2.3a2.3 2.3 0 0 1-4-.8l-.9-3.1A5 5 0 0 1 7 7Zm0 3v3m-1.5-1.5h3m7-.5h.01m2.5 1h.01" />
    {:else}<path d="M4 5h16v5H4zM4 14h7v5H4zM15 14h5v5h-5z" />{/if}
  </svg></span>
{/snippet}

{#snippet preview(one: Listed)}
  {#if one.kind === 'theme' && one.preview?.look}
    {@const look = readLook(one.preview.look)}
    <span class="view" aria-hidden="true" data-theme={look.theme} {@attach (node: HTMLElement) => { for (const [name, value] of Object.entries(look.vars)) node.style.setProperty(name, value); }}>
      <i class="rail"><b></b><b></b></i><i class="side"><b></b><b></b><b></b></i><i class="page"><b class="say"></b><b></b><b class="dim"></b><b class="pill"></b></i>
    </span>
  {:else if one.kind === 'template' && one.preview?.channels?.length}
    <span class="channels"><span class="sr-only">{t('mkt_preview')}: </span>
      {#each one.preview.channels as channel, n (n)}<span>{channel.type === 'voice' ? '🔊' : '#'} {channel.name}</span>{/each}
      {#if (one.preview.count ?? 0) > one.preview.channels.length}<span>{t('mkt_more_channels', undefined, { count: one.preview.count! - one.preview.channels.length })}</span>{/if}
    </span>
  {/if}
{/snippet}

{#snippet standing(one: Listed)}
  {@const mine = installOf(one)}
  {#if mine?.blocked}<span class="ui-badge tag tag--bad">{t('mkt_state_revoked')}</span>
  {:else if mine?.update}<span class="ui-badge ui-badge--wait">{t('mkt_update_ready')}</span>
  {:else if mine && worn === one.id}<span class="ui-badge ui-badge--on">{t('mkt_worn')}</span>
  {:else if mine}<span class="ui-badge ui-badge--on">{t('mkt_mine')}</span>{/if}
{/snippet}

{#snippet manage(mine: Install)}
  {#if doing?.id === mine.packageId}<span class="muted" role="status">{doing.words}</span>{/if}
  {#if mine.update}<button class="ui-btn ui-btn--primary" disabled={busy || mine.incompatible.length > 0 || (open?.id === mine.packageId && (integrity !== 'ok' || obstacles(open).length > 0))} onclick={() => void install(mine.packageId)}>{t('mkt_update', undefined, { version: mine.update })}</button>{/if}
  {#if mine.kind === 'theme' && !mine.blocked}
    {#if worn === mine.packageId}<button class="ui-btn" disabled={busy} onclick={takeOff}>{t('mkt_take_off')}</button>
    {:else}<button class="ui-btn" class:ui-btn--primary={!mine.update} disabled={busy} onclick={() => void wearAgain(mine)}>{t('mkt_wear')}</button>{/if}
  {/if}
  <button class="ui-btn ui-btn--danger" disabled={busy} onclick={() => void remove(mine)}>{t('mkt_remove')}</button>
{/snippet}

<div class="packages" bind:this={root} aria-busy={busy || (!ready && !failed)}>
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
    {@const mine = installOf(one)}
    {@const halted = stopped.length > 0 || one.state === 'revoked' || integrity !== 'ok'}
    <article class="detail">
      <button class="ui-btn back" onclick={back}>← {kindLabel(one.kind)}</button>
      <header class="head">
        {#if one.preview?.icon}<span class="ui-item-icon symbol" aria-hidden="true">{one.preview.icon}</span>{:else}{@render icon(one.kind)}{/if}
        <div class="title">
          <h3 tabindex="-1">{one.name}</h3>
          <p class="muted">{t('mkt_by', undefined, { name: one.publisher.name })}</p>
        </div>
        {@render standing(one)}
      </header>
      <p class="summary">{one.summary}</p>
      {#if one.state === 'revoked' || mine?.blocked}<p class="ui-note ui-note--bad" role="alert">{t('mkt_blocked', undefined, { reason: mine?.blocked ?? one.reason ?? t('mkt_state_revoked') })}</p>{/if}
      {@render preview(one)}
      <dl class="trust">
        <div class="ui-note" class:ui-note--good={one.publisher.verified} class:ui-note--warn={!one.publisher.verified}><dt>{t('mkt_publisher')}</dt><dd>{one.publisher.verified ? t('mkt_verified', undefined, { domain: one.publisher.domain ?? '' }) : t('mkt_not_verified')}</dd></div>
        <div class="ui-note" class:ui-note--good={integrity === 'ok'} class:ui-note--bad={integrity === 'bad'} class:ui-note--warn={integrity === 'unknown'}><dt>{t('mkt_integrity')}</dt><dd><span role="status">{integrity === 'ok' ? t('mkt_integrity_ok') : integrity === 'bad' ? t('mkt_err_signature') : integrity === 'unknown' ? t('mkt_integrity_unknown') : t('mkt_integrity_checking')}</span></dd></div>
        <div class="ui-note" class:ui-note--good={!stopped.length} class:ui-note--bad={stopped.length > 0}><dt>{t('mkt_compat')}</dt><dd>{stopped.length ? stopped.join(' · ') : t('mkt_compat_ok')}</dd></div>
        <div class="ui-note"><dt>{t('mkt_permissions')}</dt><dd>{#if one.permissions.length}{t('mkt_wants')}:<ul>{#each one.permissions as name (name)}<li>{permissionLabel(name)}</li>{/each}</ul>{:else}{t('mkt_wants_nothing')}{/if}</dd></div>
      </dl>
      {#if one.kind === 'game'}<p class="muted">{t('mkt_game_about')}</p>{/if}

      <div class="ui-actions">
        {#if one.kind === 'template'}<button class="ui-btn ui-btn--primary" disabled={busy || halted} onclick={() => void useTemplate(one)}>{t('mkt_use_template')}</button>
        {:else if one.kind === 'plugin' && !(server && canManage)}<p class="muted">{t('mkt_needs_community')}</p>
        {:else if mine}{@render manage(mine)}
        {:else}<button class="ui-btn ui-btn--primary" disabled={busy || halted} onclick={() => void install(one.id)}>{doing?.id === one.id ? doing.words : one.kind === 'theme' ? t('mkt_use_theme') : t('mkt_install')}</button>{/if}
        <button class="ui-btn" aria-expanded={reporting} onclick={() => { reporting = !reporting; }}>{t('mkt_report')}</button>
      </div>
      {#if reporting}
        <form class="ui-card" onsubmit={(event) => { event.preventDefault(); void sendReport(one); }}>
          <label>{t('mkt_report_why')}<select class="ui-input" bind:value={report.reason}>{#each REPORT_REASONS as option (option.id)}<option value={option.id}>{t(option.labelKey)}</option>{/each}</select></label>
          <label>{t('mkt_report_detail')}<textarea class="ui-input" rows="3" maxlength="1000" bind:value={report.detail}></textarea></label>
          <button class="ui-btn ui-btn--primary" type="submit" disabled={busy}>{t('mkt_report')}</button>
        </form>
      {/if}

      {#if one.description}<p class="long">{one.description}</p>{/if}
      {#if one.changelog}<section><h4>{t('mkt_changes')}</h4><p class="long">{one.changelog}</p></section>{/if}
      <dl class="facts">
        <div><dt>{t('mkt_version')}</dt><dd>{one.version}{#if mine && mine.version !== one.version}{` (${t('mkt_mine')}: ${mine.version})`}{/if}</dd></div>
        {#if one.updatedAt}<div><dt>{t('mkt_updated_on')}</dt><dd>{dated(one.updatedAt)}</dd></div>{/if}
        <div><dt>{t('mkt_license')}</dt><dd>{one.license}</dd></div>
        <div><dt>{t('mkt_category')}</dt><dd>{categoryLabel(one.category)}</dd></div>
        <div><dt>{t('mkt_works_in')}</dt><dd>{clientLabels(one.clients).join(' · ')}</dd></div>
        <div><dt>{t('mkt_needs')}</dt><dd>{needs(one).join(' · ')}</dd></div>
        <div><dt>{t('mkt_publisher')}</dt><dd>{one.publisher.name} · {one.id}</dd></div>
      </dl>
      {#if one.homepage || one.source}<p class="links">{#each [one.homepage, one.source].filter((link) => link !== null) as link (link)}<a href={link} target="_blank" rel="noopener noreferrer nofollow">{new URL(link).hostname}</a>{/each}</p>{/if}
    </article>
  {:else}
    {#if isKind(view)}
      <form class="find" onsubmit={(event) => { event.preventDefault(); void load(false, true); }}>
        <input class="ui-input" type="search" maxlength="100" bind:value={search} placeholder={t('mkt_search')} aria-label={t('mkt_search')} />
        <select class="ui-input" bind:value={category} aria-label={t('mkt_category')} onchange={() => void load()}>
          <option value="">{t('mkt_all_categories')}</option>
          {#each categories[view] ?? [] as id (id)}<option value={id}>{categoryLabel(id)}</option>{/each}
        </select>
        <select class="ui-input" bind:value={sort} aria-label={t('mkt_sort')} onchange={() => void load()}>
          <option value="">{t('markup_en_populer_438be55')}</option>
          <option value="newest">{t('markup_en_yeni_cbadd34')}</option>
          <option value="updated">{t('mkt_sort_updated')}</option>
          <option value="name">A–Z</option>
        </select>
        <button class="ui-btn" type="submit">{t('search')}</button>
      </form>
    {/if}
    {#if failed}
      <div class="nothing" role="alert"><p class="bad">{failed}</p><button class="ui-btn" onclick={() => void load(false, true)}>{t('retry')}</button></div>
    {:else if !ready}
      <p class="muted" role="status">{t('sso_loading')}</p>
      <div class="grid" aria-hidden="true">{#each [1, 2, 3] as n (n)}<div class="waiting"></div>{/each}</div>
    {:else if view === 'mine'}
      <ul class="ui-list">
        {#each installs as one (one.id)}
          <li class="ui-item">
            {@render icon(one.kind)}
            <span class="ui-item-text"><strong>{one.name}</strong>
              <small>{kindLabel(one.kind)} · {one.version}{#if one.serverId && server}{` · ${server.name}`}{/if}{#if worn === one.packageId}{` · ${t('mkt_worn')}`}{/if}</small>
              {#if one.blocked}<span class="bad">{t('mkt_blocked', undefined, { reason: one.blocked })}</span>{/if}
              {#if !one.blocked && one.incompatible.length}<span class="bad">{obstacles({ incompatible: one.incompatible, clients: [] }).join(' · ')}</span>{/if}</span>
            <div class="ui-actions">{@render manage(one)}</div>
          </li>
        {:else}<li class="nothing"><p>{t('mkt_none_mine')}</p><button class="ui-btn" onclick={() => show('theme')}>{kindLabel('theme')}</button></li>{/each}
      </ul>
    {:else}
      <p class="muted" role="status">{t('mkt_found', undefined, { count: total })}</p>
      {#if listed.length}
        <ul class="grid">
          {#each listed as one (one.id)}
            {@const stopped = obstacles(one)}
            <li><button class="card" data-package={one.id} disabled={busy} onclick={() => void look(one.id)}>
              {@render preview(one)}
              <span class="top">{#if one.preview?.icon}<span class="ui-item-icon symbol" aria-hidden="true">{one.preview.icon}</span>{:else}{@render icon(one.kind)}{/if}<span class="title"><strong>{#if one.featured}<span role="img" aria-label={t('ui_one_cikanlar')}>⭐</span> {/if}{one.name}</strong><small>{one.publisher.name}</small></span></span>
              <span class="summary">{one.summary}</span>
              {#if stopped.length}<small class="bad">{stopped[0]}</small>{/if}
              <span class="foot">
                <span class="ui-badge" class:ui-badge--on={one.publisher.verified} class:ui-badge--wait={!one.publisher.verified}>{one.publisher.verified ? t('mkt_verified_short') : t('mkt_unverified_short')}</span>
                {@render standing(one)}
                <small>{categoryLabel(one.category)} · {one.version} · {t('mkt_uses', undefined, { count: one.installs })}</small>
              </span>
            </button></li>
          {/each}
        </ul>
      {:else if search.trim() || category}
        <div class="nothing"><p>{t('mkt_none_found')}</p><button class="ui-btn" onclick={clear}>{t('mkt_show_all')}</button></div>
      {:else}<p class="nothing">{t('mkt_none')}</p>{/if}
      {#if listed.length < total}<button class="ui-btn more" disabled={busy} onclick={() => void load(true)}>{t('surface_daha_fazla_yukle_776858')}</button>{/if}
    {/if}
  {/if}
</div>

<style>
  .packages { display: grid; gap: 16px; align-content: start; min-width: 0; color: var(--text-primary); font-size: calc(14px * var(--font-scale, 1)); line-height: 1.45; }
  .kinds { display: flex; flex-wrap: wrap; gap: 6px; }
  .kinds button { min-height: 36px; padding: 6px 14px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--bg-3); color: var(--text-primary); font: inherit; cursor: pointer; }
  .kinds button:hover { background: var(--bg-4); }
  .kinds button[aria-pressed='true'] { background: var(--brand-muted); border-color: var(--brand); font-weight: 600; }
  .find { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; gap: 8px; }
  .find > * { min-width: 0; }
  .find select { text-overflow: ellipsis; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr)); gap: 12px; list-style: none; padding: 0; }
  .grid li { display: grid; }
  .card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 14px; border: 1px solid var(--border); border-radius: var(--radius-surface); background: var(--bg-2); color: var(--text-primary); font: inherit; text-align: start; cursor: pointer; }
  .card:hover { border-color: var(--border-strong); background: var(--bg-3); }
  .card:disabled { cursor: progress; }
  .card .summary { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; color: var(--text-secondary); }
  .top, .head { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .title { flex: 1 1 0; min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
  .title strong { font-size: calc(15px * var(--font-scale, 1)); }
  .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-top: auto; }
  .tag--bad::before { background: var(--danger); }
  .waiting { height: 140px; border: 1px solid var(--border); border-radius: var(--radius-surface); background: var(--bg-2); }
  .detail { display: grid; gap: 14px; max-width: 760px; min-width: 0; }
  .head { flex-wrap: wrap; }
  h3 { font-size: calc(20px * var(--font-scale, 1)); line-height: 1.25; }
  h4 { font-size: calc(14px * var(--font-scale, 1)); font-weight: 700; }
  h3, h4, p, ul, dl, dd { margin: 0; overflow-wrap: anywhere; }
  section { display: grid; gap: 6px; }
  .long { white-space: pre-line; color: var(--text-secondary); line-height: 1.55; }
  dl { display: grid; }
  .facts { grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 12px 20px; padding-top: 14px; border-top: 1px solid var(--border); }
  .trust { grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); gap: 8px; }
  .trust dt { color: var(--text-primary); font-weight: 700; }
  .trust ul { padding-inline-start: 18px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .symbol { font-size: calc(20px * var(--font-scale, 1)); }
  .view { display: grid; grid-template-columns: 16px 30% 1fr; height: 84px; overflow: hidden; border: 1px solid var(--border-strong); border-radius: var(--radius-control); background: var(--bg-2); }
  .detail .view { max-width: 360px; height: 140px; }
  .view i { display: flex; flex-direction: column; gap: 6px; padding: 8px 4px; }
  .view .rail { background: var(--bg-0); } .view .side { padding: 8px; background: var(--bg-1); } .view .page { padding: 10px; background: var(--bg-2); }
  .view b { height: 5px; border-radius: 3px; background: var(--text-2); }
  .view .rail b { height: 8px; background: var(--bg-4); }
  .view .side b:nth-child(2) { background: var(--text-primary); }
  .view .say { width: 45%; background: var(--text-primary); } .view .dim { width: 70%; }
  .view .pill { width: 34px; height: 12px; margin-top: auto; border-radius: 6px; background: hsl(var(--brand-h), var(--brand-s), 58%); }
  .channels { display: flex; flex-wrap: wrap; gap: 4px 6px; }
  .channels > span:not(.sr-only) { padding: 2px 8px; border-radius: var(--radius-chip); background: var(--bg-4); color: var(--text-2); font-size: calc(12.5px * var(--font-scale, 1)); overflow-wrap: anywhere; }
  dt { color: var(--text-2); font-size: calc(12.5px * var(--font-scale, 1)); }
  .links { display: flex; flex-wrap: wrap; gap: 8px 16px; }
  .nothing { display: grid; justify-items: center; gap: 12px; padding: 36px 16px; color: var(--text-secondary); text-align: center; }
  small, .muted { color: var(--text-2); font-size: calc(12.5px * var(--font-scale, 1)); }
  .bad { color: var(--danger); }
  a { color: var(--brand-ink); }
  .back, .more { justify-self: start; }
  form label { display: grid; gap: 5px; color: var(--text-secondary); }
  form.ui-card > button { align-self: start; }
  h3:focus { outline: none; }
  :is(.card, .kinds button, a):focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  @media (max-width: 640px) {
    .find { grid-template-columns: 1fr 1fr; }
    .find input { grid-column: 1 / -1; }
    .find button { grid-column: 1 / -1; }
    .kinds button { min-height: 44px; }
    .ui-item .ui-actions { width: 100%; }
  }
</style>
