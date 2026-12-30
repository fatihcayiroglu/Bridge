<script lang="ts">
  // client/js/core/settings/tabs/LinksPart.svelte — Settings > Profile: verified links (D10-22-11/12). A page counts as
  // the person's when it links back to their profile with rel="me" or carries their own code. This shows control of
  // the page, not who the person is.
  import { onMount } from 'svelte';
  import { t, localeTag } from '../../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import { LINKS_MAX, linkRefusal, type VerifiedLink } from '../../profile/verified-links.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  let loaded = $state(false);
  let failed = $state(false);
  let links = $state<VerifiedLink[]>([]);
  let code = $state('');
  let profile = $state('');
  let address = $state('');
  let busy = $state(false);
  let said = $state('');
  let problem = $state('');

  async function ask(method: string, body?: object): Promise<Answer> {
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher) return { status: 0, body: {} };
    try {
      const r = await fetcher('/api/account/profile-faces/links', body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
  const refused = (a: Answer): void => { said = ''; problem = a.status === 0 ? t('ui_offline_waiting') : linkRefusal(a.body.code); };
  const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };

  onMount(async () => {
    const a = await ask('GET');
    if (!ok(a)) { failed = true; return; }
    links = (a.body.links ?? []) as VerifiedLink[];
    code = String(a.body.code ?? '');
    profile = String(a.body.profile ?? '');
    loaded = true;
  });

  async function verify(): Promise<void> {
    // The button is off while busy or while nothing is typed.
    busy = true; said = ''; problem = '';
    const a = await ask('POST', { url: address.trim() });
    busy = false;
    if (!ok(a)) return refused(a);
    links = (a.body.links ?? []) as VerifiedLink[];
    said = t('vl_added', 'Bağlantı doğrulandı ve profilinizde gösteriliyor.');
    address = '';
  }

  async function remove(url: string): Promise<void> {
    busy = true; said = ''; problem = '';
    const a = await ask('DELETE', { url });
    busy = false;
    if (!ok(a)) return refused(a);
    links = (a.body.links ?? []) as VerifiedLink[];
    said = t('vl_removed', 'Bağlantı kaldırıldı.');
  }
</script>

<section class="vlp" aria-labelledby="vlp-title">
  <h3 id="vlp-title">{t('vl_title', 'Doğrulanmış bağlantılar')}</h3>
  {#if failed}
    <p class="vlp-help" role="status">{t('vl_load_failed', 'Doğrulanmış bağlantılar yüklenemedi.')}</p>
  {:else if !loaded}
    <p>{t('vl_loading', 'Yükleniyor…')}</p>
  {:else}
    <p class="vlp-help">{t('vl_help', 'Kendi sitenizin ya da başka bir profilinizin sizin olduğunu gösterin. Bu, kim olduğunuzu değil, sayfanın sizde olduğunu gösterir. Başka sunucular da doğrulanmış bağlantılarınızı görür.')}</p>
    <ol class="vlp-steps">
      <li>{t('vl_step_link', 'Sayfanıza profilinize giden rel="me" bağlantısı koyun:')} <code>{`<a rel="me" href="${profile}">Bridge</a>`}</code></li>
      <li>{t('vl_step_code', 'Ya da sayfanın başına bu etiketi ekleyin:')} <code>{`<meta name="bridge-verification" content="${code}">`}</code></li>
      <li>{t('vl_step_check', 'Sonra sayfanın adresini aşağıya yazıp Doğrula’ya basın.')}</li>
    </ol>
    <div class="vlp-add">
      <label>{t('vl_address', 'Sayfanın adresi')}<input type="url" bind:value={address} maxlength="2000" placeholder="https://" disabled={links.length >= LINKS_MAX} /></label>
      <button type="button" class="main" onclick={verify} disabled={busy || !address.trim() || links.length >= LINKS_MAX}>{t('vl_verify', 'Doğrula')}</button>
    </div>
    {#if links.length >= LINKS_MAX}<p>{t('vl_full', 'En fazla 5 bağlantı olabilir.')}</p>{/if}
    {#if links.length}
      <ul class="vlp-list">
        {#each links as l (l.url)}
          <li><span><a href={l.url} target="_blank" rel="noopener noreferrer nofollow">{hostOf(l.url)}</a>{" "}<small>{new Date(l.verifiedAt).toLocaleDateString(localeTag())}</small></span>
            <button type="button" class="danger" onclick={() => remove(l.url)} disabled={busy}>{t('vl_remove', 'Kaldır')}{" "}<span class="vlp-sr">{hostOf(l.url)}</span></button></li>
        {/each}
      </ul>
    {:else}
      <p>{t('vl_none', 'Henüz doğrulanmış bağlantı yok.')}</p>
    {/if}
    <p class="vlp-said" role="status" aria-live="polite">{said}</p>
    {#if problem}<p class="vlp-problem" role="alert">{problem}</p>{/if}
  {/if}
</section>

<style>
  .vlp { display: grid; gap: 10px; margin-top: 18px; }
  h3 { margin: 8px 0 0; font-size: var(--text-md, 15px); }
  .vlp-help, .vlp-steps { color: var(--text-secondary); font-size: var(--text-sm); margin: 0; }
  .vlp-steps { display: grid; gap: 6px; padding-left: 20px; }
  code { display: block; overflow-wrap: anywhere; padding: 4px 6px; background: var(--bg-3); border-radius: var(--radius-control); user-select: all; }
  .vlp-add { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; }
  label { display: grid; gap: 4px; color: var(--text-secondary); font-size: var(--text-sm); }
  input, button { font: inherit; color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-control); }
  input { padding: 6px 8px; background: var(--bg-input); min-width: 0; }
  button { min-height: 32px; padding: 5px 11px; background: var(--bg-3); cursor: pointer; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .main { color: var(--text-on-solid); background: var(--brand-ink); border-color: transparent; font-weight: 700; }
  .danger { color: var(--danger-text); background: var(--danger-bg); }
  .vlp-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .vlp-list li { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
  small { color: var(--text-muted); }
  .vlp-said, .vlp-problem { margin: 0; font-size: var(--text-sm); }
  .vlp-said:empty { display: none; }
  .vlp-problem { color: var(--danger-text); }
  .vlp-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
