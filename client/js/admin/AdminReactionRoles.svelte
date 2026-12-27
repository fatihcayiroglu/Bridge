<!-- client/js/admin/AdminReactionRoles.svelte -->
<!--
  Roles by reaction in every community (server/routes/admin/reaction-roles.ts). `request` belongs to the panel's session:
  after a logout it throws, and nothing is shown.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../core/i18n/reactive.svelte.ts';
  import { safeApiErrorMessage } from '../core/api-error.ts';
  import { confirmProductAction } from '../core/product-dialog.ts';
  import { MAX_EMOJI, ruleNotes, ruleRefusal, type ReactionRule } from '../core/reaction-rules.ts';

  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    canManage: boolean;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, canManage, notify, guard }: Props = $props();

  const EMPTY = { serverId: '', channelId: '', messageId: '', emoji: '', roleId: '' };
  const FIELDS: ReadonlyArray<{ name: keyof typeof EMPTY; labelKey: string }> = [
    { name: 'serverId', labelKey: 'surface_sunucu_id_a89a4e' }, { name: 'channelId', labelKey: 'surface_kanal_id_fff445' },
    { name: 'messageId', labelKey: 'surface_mesaj_id_5d5520' }, { name: 'emoji', labelKey: 'rr_emoji' }, { name: 'roleId', labelKey: 'surface_rol_id_460d56' },
  ];
  let form = $state({ ...EMPTY });
  let exclusive = $state(false);
  let search = $state('');
  let rules = $state<ReactionRule[]>([]);
  let page = $state(1);
  let pages = $state(1);
  let failed = $state('');
  let ready = $state(false);
  let busy = $state(false);
  let asked = 0;

  async function load(wanted = page): Promise<void> {
    const mine = ++asked;
    const answer = await request(`/reaction-roles?${new URLSearchParams({ page: String(wanted), limit: '50', q: search.trim() })}`);
    if (mine !== asked) return; // a later question is on its way
    failed = answer.ok ? '' : safeApiErrorMessage(answer, t('ui_admin_verileri_yuklenemedi'), { report: true });
    if (failed) { rules = []; ready = false; return; }
    const data = await answer.json() as { rules: ReactionRule[]; page: number; pages: number };
    if (mine !== asked) return;
    ({ rules, page, pages } = data);
    ready = true;
    if (!rules.length && page > 1) await load(page - 1); // the last one of the last page was removed
  }

  async function act(run: () => Promise<Response | null>, done: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await guard(async () => {
        const answer = await run();
        if (!answer) return;
        if (!answer.ok) return notify(await ruleRefusal(answer) ?? t('adm_op_failed'), 'error');
        notify(done, 'success');
        await load();
      });
    } finally { busy = false; }
  }

  const add = (): Promise<void> => act(async () => {
    const sent = Object.fromEntries(Object.entries(form).map(([key, value]) => [key, value.trim()]));
    if (Object.values(sent).some((value) => !value)) { notify(t('adm_all_required', 'Tüm alanlar zorunlu'), 'error'); return null; }
    const answer = await request('/reaction-roles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...sent, exclusive }),
    });
    // The next rule is usually for the same message.
    if (answer.ok) { form.emoji = ''; form.roleId = ''; }
    return answer;
  }, t('ui_reaction_rol_eklendi'));

  const remove = (rule: ReactionRule): Promise<void> => act(async () => {
    if (!await confirmProductAction({
      title: t('ui_reaction_rol_kuralini_sil'), message: t('adm_rr_delete_q', 'Bu reaction rol kuralı silinsin mi?'),
      confirmLabel: t('adm_delete_rule', 'Kuralı sil'), tone: 'danger',
    })) return null;
    return request(`/reaction-roles/${encodeURIComponent(rule._id)}`, { method: 'DELETE' });
  }, t('ui_kural_silindi'));

  onMount(() => { void guard(() => load()); });
</script>

<div class="rules">
  {#if canManage}
    <form onsubmit={(event) => { event.preventDefault(); void add(); }}>
      <h3>{t('markup_yeni_kural_ekle_25013b1')}</h3>
      <div class="fields">
        {#each FIELDS as option (option.name)}
          <label>{t(option.labelKey)}<input class="field-input" bind:value={form[option.name]} maxlength={option.name === 'emoji' ? MAX_EMOJI : 128} autocomplete="off" /></label>
        {/each}
      </div>
      <label class="check"><input type="checkbox" bind:checked={exclusive} />{t('rr_exclusive')}</label>
      <p class="note">{t('rr_exclusive_about')}</p>
      <button type="submit" disabled={busy}>{t('markup_kural_ekle_17e703b')}</button>
    </form>
  {/if}

  <form class="search" onsubmit={(event) => { event.preventDefault(); void guard(() => load(1)); }}>
    <input type="search" bind:value={search} maxlength="100" placeholder={t('rr_search')} aria-label={t('rr_search')} />
    <button type="submit">{t('search')}</button>
  </form>

  {#if failed}<p class="note" role="alert">{failed}</p>{/if}
  {#if ready && !rules.length}<p class="note">{t('adm_no_reaction_roles', 'Reaction rol kuralı yok')}</p>{/if}
  <ul>
    {#each rules as rule (rule._id)}
      <li>
        <span class="emoji">{rule.emoji}</span>
        <span class="what">
          <strong>{rule.roleName ?? rule.roleId}</strong> · {rule.serverName ?? rule.serverId}{#if rule.exclusive} · {t('rr_exclusive')}{/if}
          <small>{t('message')} {rule.messageId}</small>
          {#each ruleNotes(rule) as note (note)}<small class="about">{note}</small>{/each}
        </span>
        {#if canManage}<button class="danger" disabled={busy} onclick={() => void remove(rule)} aria-label={t('adm_delete_rule', 'Kuralı sil')}>{t('delete')}</button>{/if}
      </li>
    {/each}
  </ul>
  {#if pages > 1}
    <div class="search">
      <button disabled={page <= 1} onclick={() => void guard(() => load(page - 1))}>{t('adm_prev', '← Önceki')}</button>
      <span>{page} / {pages}</span>
      <button disabled={page >= pages} onclick={() => void guard(() => load(page + 1))}>{t('markup_sonraki_acceaf9')}</button>
    </div>
  {/if}
</div>

<style>
  .rules { display: grid; gap: 18px; max-width: 860px; color: var(--bridge-text); font-size: calc(13px * var(--font-scale, 1)); }
  form:not(.search) { display: grid; gap: 12px; background: var(--bridge-surface2); border: 1px solid var(--border-subtle); border-radius: 12px; padding: 20px; }
  h3 { margin: 0; font-size: calc(15px * var(--font-scale, 1)); }
  .fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px; }
  .search { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .search input { flex: 1 1 200px; }
  label { display: grid; gap: 5px; color: var(--bridge-muted); }
  .check { display: flex; align-items: center; gap: 8px; color: var(--bridge-text); }
  .note, small { color: var(--bridge-muted); }
  .note { margin: 0; line-height: 1.5; }
  .about { color: var(--bridge-text); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border-subtle); }
  .emoji { font-size: calc(20px * var(--font-scale, 1)); }
  .what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .what small { display: block; }
  input:not([type='checkbox']) { min-height: 36px; padding: 6px 10px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; }
  button { justify-self: start; min-height: 36px; padding: 6px 14px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .danger { color: var(--bridge-danger); }
  :is(button, input):focus-visible { outline: 2px solid var(--bridge-blue); outline-offset: 2px; }
</style>
