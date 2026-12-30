<!-- client/js/admin/AdminLabs.svelte -->
<!--
  Bridge Labs switches for operators (server/routes/labs.ts, D10-24-07…09): switch a feature off for everybody at once,
  turn it on again, or put it back as it was before the last change. A switch only ever turns something off: nothing
  here turns on a feature the catalogue or the installation leaves off.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t, localeTag } from '../core/i18n/reactive.svelte.ts';
  import { confirmProductAction, promptProductText } from '../core/product-dialog.ts';

  interface Feature {
    id: string; channel: string; killable: boolean; securitySensitive: boolean; operatorSwitch: string | null;
    operatorOn: boolean | null; killed: boolean; signatureHolds: boolean; note: string; updatedAt: number | null;
  }
  interface Line { id: string; featureId: string; killed: boolean; note: string; changedAt: number; byStaff: boolean }
  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    canManage: boolean;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, canManage, notify, guard }: Props = $props();

  let features = $state<Feature[]>([]);
  let history = $state<Line[]>([]);
  let ready = $state(false);
  let busy = $state(false);

  const when = (at: number | null): string => at ? new Date(at).toLocaleString(localeTag()) : '—';

  async function load(): Promise<void> {
    await guard(async () => {
      const res = await request('/labs');
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json() as { features: Feature[]; history: Line[] };
      features = body.features; history = body.history; ready = true;
    });
  }
  onMount(() => { void load(); });

  async function change(f: Feature, killed: boolean): Promise<void> {
    if (busy) return;
    let note = '';
    if (killed) {
      const asked = await promptProductText({
        title: t('alab_kill_title', 'Herkes için kapat'),
        message: t('alab_kill_body', '{feature} bağlı her kişi için hemen kapanır. Kaydedilmiş veriler silinmez. Neden kapatıyorsun?', { feature: f.id }),
        confirmLabel: t('alab_kill', 'Kapat'), cancelLabel: t('lab_cancel', 'İptal'), tone: 'danger',
      });
      if (asked === null) return;
      note = asked;
    } else if (!await confirmProductAction({
      message: t('alab_restore_body', '{feature} yeniden açılsın mı?', { feature: f.id }),
      confirmLabel: t('alab_restore', 'Yeniden aç'), cancelLabel: t('lab_cancel', 'İptal'),
    })) return;
    busy = true;
    try {
      await guard(async () => {
        const res = await request(`/labs/${encodeURIComponent(f.id)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ killed, note }),
        });
        if (!res.ok) throw new Error(String(res.status));
        notify(killed ? t('alab_killed', 'Herkes için kapatıldı.') : t('alab_restored', 'Yeniden açıldı.'), 'success');
        await load();
      });
    } finally { busy = false; }
  }

  async function rollback(f: Feature): Promise<void> {
    if (busy || !await confirmProductAction({
      message: t('alab_rollback_body', '{feature} son değişiklikten önceki hâline dönsün mü?', { feature: f.id }),
      confirmLabel: t('alab_rollback', 'Geri al'), cancelLabel: t('lab_cancel', 'İptal'),
    })) return;
    busy = true;
    try {
      await guard(async () => {
        const res = await request(`/labs/${encodeURIComponent(f.id)}/rollback`, { method: 'POST' });
        if (res.status === 404) { notify(t('alab_nothing', 'Geri alınacak bir değişiklik yok.'), 'error'); return; }
        if (!res.ok) throw new Error(String(res.status));
        notify(t('alab_rolled_back', 'Önceki hâline döndü.'), 'success');
        await load();
      });
    } finally { busy = false; }
  }

  const stateText = (f: Feature): string => !f.signatureHolds ? t('alab_bad_signature', 'İmzası tutmuyor: kapalı sayılıyor')
    : f.killed ? t('alab_state_killed', 'Herkes için kapalı')
    : f.operatorSwitch && !f.operatorOn ? t('alab_state_operator', 'Kurulum ayarı kapalı ({name})', { name: f.operatorSwitch })
    : t('alab_state_on', 'Açık');
</script>

<section class="alabs" aria-busy={busy}>
  <p class="note">{t('alab_desc', 'Bir sorun olduğunda bir özelliği herkes için kapatabilirsin. Kapatmak veri silmez; açınca kaldığı yerden sürer. Güvenlikle ilgili özellikler buradan açılmaz.')}</p>
  {#if !ready}
    <p class="note" role="status">{t('lab_loading', 'Yükleniyor…')}</p>
  {:else}
    <table class="data-table">
      <thead><tr><th>{t('alab_feature', 'Özellik')}</th><th>{t('lab_channel', 'Kanal')}</th><th>{t('alab_state', 'Durum')}</th><th>{t('alab_changed', 'Değişti')}</th><th></th></tr></thead>
      <tbody>
        {#each features as f (f.id)}
          <tr data-feature={f.id}>
            <td>{f.id}{#if f.securitySensitive} <span class="badge">{t('alab_security', 'Güvenlik')}</span>{/if}</td>
            <td>{f.channel}</td>
            <td>{stateText(f)}{#if f.note}<br /><span class="note">{f.note}</span>{/if}</td>
            <td>{when(f.updatedAt)}</td>
            <td class="actions">
              {#if canManage && f.killable}
                {#if f.killed}
                  <button type="button" class="ui-btn" disabled={busy} onclick={() => change(f, false)}>{t('alab_restore', 'Yeniden aç')}</button>
                {:else}
                  <button type="button" class="ui-btn ui-btn--danger" disabled={busy} onclick={() => change(f, true)}>{t('alab_kill', 'Kapat')}</button>
                {/if}
                {#if f.updatedAt}<button type="button" class="ui-btn" disabled={busy} onclick={() => rollback(f)}>{t('alab_rollback', 'Geri al')}</button>{/if}
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <h3>{t('alab_history', 'Geçmiş')}</h3>
    {#if history.length}
      <ul class="history">
        {#each history as h (h.id)}
          <li>{when(h.changedAt)} · {h.featureId} · {h.killed ? t('alab_state_killed', 'Herkes için kapalı') : t('alab_state_on', 'Açık')}{#if h.note} · {h.note}{/if}</li>
        {/each}
      </ul>
    {:else}
      <p class="note">{t('alab_no_history', 'Henüz bir değişiklik yok.')}</p>
    {/if}
  {/if}
</section>

<style>
  .alabs { display: grid; gap: 10px; }
  .note { margin: 0; font-size: var(--text-sm); color: var(--text-muted); }
  .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .badge { font-size: var(--text-xs); padding: 1px 6px; border-radius: 999px; background: var(--bg-input); color: var(--text-primary); }
  .history { margin: 0; padding-left: 18px; font-size: var(--text-sm); color: var(--text-secondary); }
</style>
