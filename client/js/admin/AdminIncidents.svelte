<!-- client/js/admin/AdminIncidents.svelte -->
<!--
  Incidents of the installation for staff (server/routes/status.ts, D10-39-07…09): open one, say how it goes until it
  is resolved, then write its postmortem. Everything written here is public: the status page, its feed and the people
  who asked to hear see it, so it holds no names, addresses or figures of the installation.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t, localeTag } from '../core/i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../core/product-dialog.ts';
  import { partName, severityName, stageName } from '../core/status/status-names.ts';

  type Severity = 'minor' | 'major' | 'critical';
  type Stage = 'investigating' | 'identified' | 'monitoring' | 'resolved';
  type Part = 'messaging' | 'voice' | 'media' | 'sign-in';
  interface Incident {
    id: string; title: string; severity: Severity; stage: Stage; parts: Part[]; maintenance: boolean;
    updates: Array<{ at: number; stage: Stage; text: string }>; postmortem: string | null;
    startedAt: number; resolvedAt: number | null; updatedAt: number;
  }
  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    canManage: boolean;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, canManage, notify, guard }: Props = $props();

  const SEVERITIES: Severity[] = ['minor', 'major', 'critical'];
  const STAGES: Stage[] = ['investigating', 'identified', 'monitoring', 'resolved'];
  const PARTS: Part[] = ['messaging', 'voice', 'media', 'sign-in'];

  let incidents = $state<Incident[]>([]);
  let ready = $state(false);
  let busy = $state(false);

  // A new incident.
  let title = $state('');
  let severity = $state<Severity>('minor');
  let parts = $state<Part[]>([]);
  let maintenance = $state(false);
  let text = $state('');

  // Per incident: the next update and the postmortem being written.
  let nextStage = $state<Record<string, Stage>>({});
  let nextText = $state<Record<string, string>>({});
  let postmortem = $state<Record<string, string>>({});

  const when = (at: number | null): string => (at ? new Date(at).toLocaleString(localeTag()) : '—');

  async function load(): Promise<void> {
    await guard(async () => {
      const res = await request('/incidents');
      if (!res.ok) throw new Error(String(res.status));
      incidents = (await res.json() as { incidents: Incident[] }).incidents;
      for (const i of incidents) {
        nextStage[i.id] ??= i.stage === 'investigating' ? 'identified' : i.stage === 'identified' ? 'monitoring' : 'resolved';
        postmortem[i.id] ??= i.postmortem ?? '';
      }
      ready = true;
    });
  }
  onMount(() => { void load(); });

  function togglePart(part: Part, on: boolean): void {
    parts = on ? [...parts.filter((p) => p !== part), part] : parts.filter((p) => p !== part);
  }

  async function send(path: string, method: 'POST' | 'PUT', body: unknown, done: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    let ok = false;
    try {
      await guard(async () => {
        const res = await request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (res.status === 409) { notify(t('ainc_conflict', 'Bu olay değişti; liste yenilendi.'), 'error'); await load(); return; }
        if (!res.ok) throw new Error(String(res.status));
        notify(done, 'success');
        ok = true;
        await load();
      });
    } finally { busy = false; }
    return ok;
  }

  async function open(): Promise<void> {
    if (!title.trim() || !text.trim() || !parts.length) { notify(t('ainc_missing', 'Başlık, etkilenen bölümler ve ilk açıklama gerekli.'), 'error'); return; }
    if (!await confirmProductAction({
      message: t('ainc_open_confirm', 'Bu olay durum sayfasında herkese görünecek ve haber almak isteyenlere hemen iletilecek. Açılsın mı?'),
      confirmLabel: t('ainc_open', 'Olayı aç'), cancelLabel: t('lab_cancel', 'İptal'),
    })) return;
    if (await send('/incidents', 'POST', { title: title.trim(), severity, parts, maintenance, text: text.trim() }, t('ainc_opened', 'Olay açıldı.'))) {
      title = ''; text = ''; parts = []; maintenance = false; severity = 'minor';
    }
  }

  async function update(i: Incident): Promise<void> {
    const words = (nextText[i.id] ?? '').trim();
    if (!words) { notify(t('ainc_missing_update', 'Güncellemenin bir açıklaması olmalı.'), 'error'); return; }
    const stage = nextStage[i.id] ?? 'identified';
    if (stage === 'resolved' && !await confirmProductAction({
      message: t('ainc_resolve_confirm', 'Olay çözüldü olarak kapanacak ve artık güncelleme almayacak. Devam edilsin mi?'),
      confirmLabel: t('ainc_resolve', 'Çözüldü'), cancelLabel: t('lab_cancel', 'İptal'),
    })) return;
    if (await send(`/incidents/${encodeURIComponent(i.id)}/updates`, 'POST', { stage, text: words }, t('ainc_updated', 'Güncelleme yayımlandı.'))) {
      nextText[i.id] = '';
    }
  }

  async function savePostmortem(i: Incident, remove = false): Promise<void> {
    const words = (postmortem[i.id] ?? '').trim();
    if (!remove && !words) { notify(t('ainc_missing_postmortem', 'Olay sonrası rapor boş olamaz.'), 'error'); return; }
    await send(`/incidents/${encodeURIComponent(i.id)}/postmortem`, 'PUT', { text: remove ? null : words },
      remove ? t('ainc_postmortem_removed', 'Olay sonrası rapor kaldırıldı.') : t('ainc_postmortem_saved', 'Olay sonrası rapor kaydedildi.'));
  }
</script>

<section class="ainc" aria-busy={busy}>
  <p class="note">{t('ainc_desc', 'Burada yazılanlar herkese açıktır: durum sayfası, akışı ve haber almak isteyenler görür. İsim, adres veya kurulumun rakamlarını yazma.')}</p>

  {#if canManage}
    <form class="card new" onsubmit={(e) => { e.preventDefault(); void open(); }} aria-labelledby="ainc-new-title">
      <h3 id="ainc-new-title">{t('ainc_new', 'Yeni olay')}</h3>
      <label>
        <span>{t('ainc_title', 'Başlık')}</span>
        <input type="text" maxlength="120" bind:value={title} data-testid="ainc-title" />
      </label>
      <label>
        <span>{t('ainc_severity', 'Önem')}</span>
        <select bind:value={severity} data-testid="ainc-severity">
          {#each SEVERITIES as s (s)}<option value={s}>{severityName(s)}</option>{/each}
        </select>
      </label>
      <fieldset>
        <legend>{t('ainc_parts', 'Etkilenen bölümler')}</legend>
        {#each PARTS as p (p)}
          <label class="check">
            <input type="checkbox" checked={parts.includes(p)} onchange={(e) => togglePart(p, e.currentTarget.checked)} data-testid={`ainc-part-${p}`} />
            <span>{partName(p)}</span>
          </label>
        {/each}
      </fieldset>
      <label class="check">
        <input type="checkbox" bind:checked={maintenance} data-testid="ainc-maintenance" />
        <span>{t('ainc_maintenance', 'Planlı bakım (arıza değil)')}</span>
      </label>
      <label>
        <span>{t('ainc_first_words', 'İlk açıklama')}</span>
        <textarea rows="3" maxlength="2000" bind:value={text} data-testid="ainc-text"></textarea>
      </label>
      <button type="submit" class="ui-btn ui-btn--danger" disabled={busy} data-testid="ainc-open">{t('ainc_open', 'Olayı aç')}</button>
    </form>
  {/if}

  {#if !ready}
    <p class="note" role="status">{t('lab_loading', 'Yükleniyor…')}</p>
  {:else if !incidents.length}
    <p class="note">{t('ainc_none', 'Henüz bir olay yok.')}</p>
  {:else}
    <ul class="list">
      {#each incidents as i (i.id)}
        <li class="card" data-incident={i.id}>
          <h3>{i.title}</h3>
          <p class="meta">
            {severityName(i.severity)} · {stageName(i.stage)}{#if i.maintenance} · {t('ainc_maintenance_short', 'Bakım')}{/if}
            · {i.parts.map((p) => partName(p)).join(', ')} · {when(i.startedAt)}{#if i.resolvedAt} → {when(i.resolvedAt)}{/if}
          </p>
          <ol class="updates">
            {#each [...i.updates].reverse() as u (u.at)}
              <li><span class="note">{when(u.at)} · {stageName(u.stage)}</span><br />{u.text}</li>
            {/each}
          </ol>
          {#if canManage && i.stage !== 'resolved'}
            <div class="row">
              <label>
                <span>{t('ainc_next_stage', 'Aşama')}</span>
                <select bind:value={nextStage[i.id]} data-testid="ainc-next-stage">
                  {#each STAGES as s (s)}<option value={s}>{stageName(s)}</option>{/each}
                </select>
              </label>
              <label class="grow">
                <span>{t('ainc_update', 'Güncelleme')}</span>
                <textarea rows="2" maxlength="2000" bind:value={nextText[i.id]} data-testid="ainc-update-text"></textarea>
              </label>
              <button type="button" class="ui-btn" disabled={busy} onclick={() => update(i)} data-testid="ainc-update">{t('ainc_publish', 'Yayımla')}</button>
            </div>
          {:else if canManage}
            <label>
              <span>{t('ainc_postmortem', 'Olay sonrası rapor')}</span>
              <textarea rows="5" maxlength="20000" bind:value={postmortem[i.id]} data-testid="ainc-postmortem"></textarea>
            </label>
            <div class="row">
              <button type="button" class="ui-btn" disabled={busy} onclick={() => savePostmortem(i)} data-testid="ainc-postmortem-save">{t('ainc_postmortem_save', 'Raporu kaydet')}</button>
              {#if i.postmortem}<button type="button" class="ui-btn" disabled={busy} onclick={() => savePostmortem(i, true)} data-testid="ainc-postmortem-remove">{t('ainc_postmortem_remove', 'Raporu kaldır')}</button>{/if}
            </div>
          {:else if i.postmortem}
            <h4>{t('ainc_postmortem', 'Olay sonrası rapor')}</h4>
            <p class="postmortem">{i.postmortem}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .ainc { display: grid; gap: 12px; }
  .note { margin: 0; font-size: var(--text-sm); color: var(--text-muted); }
  .card { padding: 12px; border: 1px solid var(--border-subtle); border-radius: var(--radius-md, 8px); background: var(--bg-2); }
  .card h3 { margin: 0 0 6px; font-size: var(--text-md, 15px); }
  .new { display: grid; gap: 8px; max-width: 640px; }
  label { display: grid; gap: 4px; font-size: var(--text-sm); color: var(--text-secondary); }
  label.check { display: flex; align-items: center; gap: 6px; }
  fieldset { display: flex; flex-wrap: wrap; gap: 10px; margin: 0; padding: 6px 8px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm, 6px); }
  legend { font-size: var(--text-sm); color: var(--text-secondary); padding: 0 4px; }
  input[type="text"], select, textarea { min-height: 32px; padding: 6px 8px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm, 6px); background: var(--bg-input); color: var(--text-primary); font: inherit; }
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .meta { margin: 0 0 6px; font-size: var(--text-sm); color: var(--text-secondary); }
  .updates { margin: 0 0 8px; padding-left: 18px; font-size: var(--text-sm); display: grid; gap: 6px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
  .grow { flex: 1 1 240px; }
  .postmortem { white-space: pre-wrap; margin: 0; font-size: var(--text-sm); }
</style>
