<script lang="ts">
  // client/js/core/settings/tabs/FacetsPart.svelte — Settings > Profile: who sees each field, the other faces of the
  // profile, the face put forward in each community, and the profile as others see it (D10-22-05…10).
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import { confirmProductAction } from '../../product-dialog.ts';
  import FacetList from '../../profile/FacetList.svelte';
  import CreatorListing from '../../discover/CreatorListing.svelte';
  import {
    AUDIENCES, AUDIENCE_FIELDS, FACET_KINDS, LIMITS, audienceName, blankFacet, fieldName, isKind, kindName, refusalOf, toSend,
    type Audience, type AudienceField, type Facet, type FacetKind, type ShownFacet,
  } from '../../profile/facets.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  interface Community { _id: string; name?: string }
  interface Preview { profile: { displayName?: string; username?: string; bio?: string; website?: string; location?: string; pronouns?: string }; facets: ShownFacet[]; pseudonym: boolean }

  let loaded = $state(false);
  let failed = $state(false);
  let facets = $state<Partial<Record<FacetKind, Facet>>>({});
  let audience = $state<Record<AudienceField, Audience>>({ bio: 'everyone', website: 'everyone', location: 'everyone', pronouns: 'everyone' });
  let busy = $state(false);
  let said = $state('');
  let problem = $state('');
  let communities = $state<Community[]>([]);
  let chosenIn = $state<Record<string, FacetKind | ''>>({});
  let previewAs = $state<'stranger' | 'community' | 'friend'>('stranger');
  let previewIn = $state('');
  let preview = $state<Preview | null>(null);
  // Whether the person may be listed as a creator depends on the facets: read again after each save.
  let facetsRevision = $state(0);

  async function ask(method: string, path: string, body?: object): Promise<Answer> {
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher) return { status: 0, body: {} };
    try {
      const r = await fetcher(path, body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
  const done = (words: string): void => { said = words; problem = ''; };
  const refused = (a: Answer): void => { said = ''; problem = a.status === 0 ? t('ui_offline_waiting') : refusalOf(a.body.code); };

  onMount(async () => {
    const a = await ask('GET', '/api/account/profile-faces');
    if (!ok(a)) { failed = true; return; }
    facets = (a.body.facets ?? {}) as typeof facets;
    audience = { ...audience, ...(a.body.profileAudience as typeof audience) };
    communities = BridgeRegistry.has('getAvailableServers') ? (BridgeRegistry.call<Community[]>('getAvailableServers') ?? []).filter((c) => c?._id) : [];
    const forward = (a.body.forward ?? {}) as Record<string, unknown>;
    for (const c of communities) chosenIn[c._id] = isKind(forward[c._id]) ? forward[c._id] as FacetKind : '';
    loaded = true;
  });

  async function saveAudience(): Promise<void> {
    busy = true;
    const a = await ask('PUT', '/api/account/profile-faces/audience', { profileAudience: $state.snapshot(audience) });
    busy = false;
    if (ok(a)) { done(t('pf_audience_saved', 'Kimin neyi göreceği kaydedildi.')); preview = null; } else refused(a);
  }

  async function saveFacets(): Promise<void> {
    busy = true;
    const sent = Object.fromEntries(Object.entries($state.snapshot(facets)).map(([k, f]) => [k, toSend(f as Facet)]));
    const a = await ask('PUT', '/api/account/profile-faces/facets', { facets: sent });
    busy = false;
    if (!ok(a)) { refused(a); return; }
    facets = a.body.facets as typeof facets;
    facetsRevision += 1;
    // A face that is gone is no longer put forward anywhere (the server did the same).
    for (const id of Object.keys(chosenIn)) if (chosenIn[id] && !facets[chosenIn[id] as FacetKind]) chosenIn[id] = '';
    preview = null;
    done(t('pf_saved', 'Profillerin kaydedildi.'));
  }

  async function remove(kind: FacetKind): Promise<void> {
    if (!await confirmProductAction({ title: t('pf_remove_ask', 'Bu profil kaldırılsın mı?'), message: kindName(kind), confirmLabel: t('pf_remove', 'Kaldır'), tone: 'danger' })) return;
    const rest = { ...facets }; delete rest[kind]; facets = rest;
    await saveFacets();
  }

  async function putForward(serverId: string, kind: FacetKind | ''): Promise<void> {
    const was = chosenIn[serverId] ?? '';
    chosenIn[serverId] = kind;
    const a = await ask('PUT', `/api/servers/${encodeURIComponent(serverId)}/members/me/facet`, { facet: kind || null });
    if (ok(a)) { done(t('pf_forward_saved', 'Bu toplulukta gösterilecek profil kaydedildi.')); preview = null; } else { chosenIn[serverId] = was; refused(a); }
  }

  async function showPreview(): Promise<void> {
    const where = previewIn ? `&server=${encodeURIComponent(previewIn)}` : '';
    const a = await ask('GET', `/api/account/profile-faces/preview?as=${previewAs}${where}`);
    if (ok(a)) { preview = a.body as unknown as Preview; problem = ''; } else refused(a);
  }

  const kept = $derived(FACET_KINDS.filter((k) => facets[k]));
  const unused = $derived(FACET_KINDS.filter((k) => !facets[k]));
</script>

<section class="fp" aria-labelledby="fp-title">
  <h3 id="fp-title">{t('pf_title', 'Kim neyi görür')}</h3>
  {#if failed}<p class="fp-muted" role="status">{t('pf_load_failed', 'Profil ayarları yüklenemedi.')}</p>
  {:else if !loaded}<p class="fp-muted" role="status">{t('loading')}</p>
  {:else}
    <div class="fp-grid">
      {#each AUDIENCE_FIELDS as field (field)}
        <label>{fieldName(field)}
          <select bind:value={audience[field]}>{#each AUDIENCES as a (a)}<option value={a}>{audienceName(a)}</option>{/each}</select>
        </label>
      {/each}
    </div>
    <div class="fp-row"><button type="button" disabled={busy} onclick={() => void saveAudience()}>{t('pf_save_audience', 'Görünürlüğü kaydet')}</button></div>

    <h3>{t('pf_faces', 'Diğer profillerin')}</h3>
    <p class="fp-muted">{t('pf_faces_hint', 'Tek hesap, birkaç yüz: iş, oyun, üretici ve bir takma ad. Takma ad yalnız onu seçtiğin topluluklarda görünür; kullanıcı adın ve moderasyon hesabına bağlı kalır.')}</p>
    {#each kept as kind (kind)}
      {@const f = facets[kind]!}
      <fieldset class="fp-facet">
        <legend>{kindName(kind)}</legend>
        <label>{t('pf_name', 'Ad')}<input bind:value={f.name} maxlength={LIMITS.name} /></label>
        <label>{t('pf_headline', 'Kısa tanım')}<input bind:value={f.headline} maxlength={LIMITS.headline} /></label>
        <label>{t('pf_field_bio', 'Hakkımda')}<textarea rows="2" bind:value={f.bio} maxlength={LIMITS.bio}></textarea></label>
        {#each f.links as l, i (i)}
          <div class="fp-pair">
            <input aria-label={t('pf_link_label', 'Bağlantının adı')} bind:value={l.label} maxlength={LIMITS.label} />
            <input aria-label={t('pf_link_url', 'Bağlantı adresi')} type="url" bind:value={l.url} maxlength={LIMITS.url} placeholder="https://" />
            <button type="button" aria-label={t('pf_remove_row', 'Satırı kaldır')} onclick={() => { f.links.splice(i, 1); }}>×</button>
          </div>
        {/each}
        {#each f.fields as x, i (i)}
          <div class="fp-pair">
            <input aria-label={t('pf_fact_label', 'Alanın adı')} bind:value={x.label} maxlength={LIMITS.label} />
            <input aria-label={t('pf_fact_value', 'Alanın değeri')} bind:value={x.value} maxlength={LIMITS.value} />
            <button type="button" aria-label={t('pf_remove_row', 'Satırı kaldır')} onclick={() => { f.fields.splice(i, 1); }}>×</button>
          </div>
        {/each}
        <div class="fp-row fp-left">
          <button type="button" disabled={f.links.length >= LIMITS.links} onclick={() => f.links.push({ label: '', url: '' })}>{t('pf_add_link', '+ Bağlantı')}</button>
          <button type="button" disabled={f.fields.length >= LIMITS.fields} onclick={() => f.fields.push({ label: '', value: '' })}>{t('pf_add_fact', '+ Alan')}</button>
        </div>
        {#if kind === 'pseudonym'}<p class="fp-muted">{t('pf_pseudonym_hint', 'Başka hiçbir yerde listelenmez; yalnız seçtiğin toplulukların üyeleri görür.')}</p>
        {:else}<label>{t('pf_who', 'Kim görebilir')}<select bind:value={f.audience}>{#each AUDIENCES as a (a)}<option value={a}>{audienceName(a)}</option>{/each}</select></label>{/if}
        <div class="fp-row"><button type="button" class="danger" disabled={busy} onclick={() => void remove(kind)}>{t('pf_remove', 'Kaldır')}</button></div>
      </fieldset>
    {/each}
    <div class="fp-row fp-left">
      {#each unused as kind (kind)}<button type="button" onclick={() => { facets[kind] = blankFacet(kind); }}>+ {kindName(kind)}</button>{/each}
    </div>
    {#if kept.length}<div class="fp-row"><button type="button" class="main" disabled={busy} onclick={() => void saveFacets()}>{t('pf_save', 'Profilleri kaydet')}</button></div>{/if}

    {#if communities.length && kept.length}
      <h3>{t('pf_in_communities', 'Her toplulukta öne çıkan')}</h3>
      {#each communities as c (c._id)}
        <label class="fp-inline">{c.name ?? c._id}
          <select value={chosenIn[c._id] ?? ''} onchange={(e) => void putForward(c._id, (e.currentTarget as HTMLSelectElement).value as FacetKind | '')}>
            <option value="">{t('pf_main', 'Ana profil')}</option>
            {#each kept as kind (kind)}<option value={kind}>{kindName(kind)}</option>{/each}
          </select>
        </label>
      {/each}
    {/if}

    <h3>{t('pf_preview', 'Başkalarının gözünden')}</h3>
    <div class="fp-row fp-left">
      <select aria-label={t('pf_preview_as', 'Kim olarak bak')} bind:value={previewAs}>
        <option value="stranger">{t('pf_as_stranger', 'Tanımayan biri')}</option>
        <option value="community">{t('pf_as_community', 'Ortak topluluktan biri')}</option>
        <option value="friend">{t('pf_as_friend', 'Bir arkadaş')}</option>
      </select>
      {#if communities.length}
        <select aria-label={t('pf_preview_in', 'Hangi toplulukta')} bind:value={previewIn}>
          <option value="">{t('pf_outside', 'Topluluk dışında')}</option>
          {#each communities as c (c._id)}<option value={c._id}>{c.name ?? c._id}</option>{/each}
        </select>
      {/if}
      <button type="button" onclick={() => void showPreview()}>{t('pf_show', 'Göster')}</button>
    </div>
    {#if preview}
      <div class="fp-preview" aria-label={t('pf_preview', 'Başkalarının gözünden')}>
        <p class="fp-name">{preview.profile.displayName}{#if preview.profile.username} <small>@{preview.profile.username}</small>{/if}</p>
        {#if preview.pseudonym}<p class="fp-muted">{t('pf_shown_pseudonym', 'Burada takma adın görünür.')}</p>{/if}
        {#if preview.profile.pronouns}<p>{preview.profile.pronouns}</p>{/if}
        {#if preview.profile.bio}<p>{preview.profile.bio}</p>{/if}
        {#if preview.profile.location}<p>{preview.profile.location}</p>{/if}
        {#if preview.profile.website}<p>{preview.profile.website}</p>{/if}
        <FacetList facets={preview.facets} />
      </div>
    {/if}
  {/if}
  {#if loaded}<CreatorListing revision={facetsRevision} />{/if}
  {#if said}<p class="fp-said" role="status">{said}</p>{/if}
  {#if problem}<p class="fp-problem" role="alert">{problem}</p>{/if}
</section>

<style>
  .fp { display: grid; gap: 10px; margin-top: 18px; }
  h3 { margin: 8px 0 0; font-size: var(--text-md, 15px); }
  .fp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 10px; }
  label { display: grid; gap: 4px; color: var(--text-secondary); font-size: var(--text-sm); }
  .fp-inline { grid-template-columns: minmax(0, 1fr) minmax(0, max-content); align-items: center; }
  @media (max-width: 420px) { .fp-inline { grid-template-columns: minmax(0, 1fr); } }
  input, select, textarea, button { font: inherit; color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-control); }
  input, select, textarea { padding: 6px 8px; background: var(--bg-input); min-width: 0; max-width: 100%; }
  button { min-height: 32px; padding: 5px 11px; background: var(--bg-3); cursor: pointer; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .main { color: var(--text-on-solid); background: var(--brand-ink); border-color: transparent; font-weight: 700; }
  .danger { color: var(--danger-text); background: var(--danger-bg); }
  .fp-row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .fp-left { justify-content: flex-start; }
  .fp-facet { display: grid; gap: 8px; margin: 0; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-control); }
  legend { font-weight: 700; padding: 0 4px; }
  .fp-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) auto; gap: 6px; }
  .fp-muted { margin: 0; color: var(--text-muted); font-size: var(--text-sm); }
  .fp-preview { display: grid; gap: 6px; padding: 10px; background: var(--bg-1); border-radius: var(--radius-control); }
  .fp-preview p { margin: 0; overflow-wrap: anywhere; }
  .fp-name { font-weight: 700; }
  .fp-said { margin: 0; color: var(--success-text, var(--text-secondary)); font-size: var(--text-sm); }
  .fp-problem { margin: 0; color: var(--danger-text); font-size: var(--text-sm); }
</style>
