<script lang="ts">
  // client/js/core/settings/tabs/LabsTab.svelte — Settings > Labs (D10-24): which channel of features this person takes,
  // the beta features they leave out and the experiments they turn on. The server decides what is on (server/lib/labs);
  // this page shows it with the reason, and asks before anything experimental.
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import {
    labsView, onLabsChange, refreshLabs, saveLabsChoice, type LabChannel, type LabFeatureState, type LabsView,
  } from '../../labs/labs-client.ts';

  const known = labsView();
  let view = $state<LabsView | null>(known);
  let loading = $state(!known);
  let busy = $state(false);
  let problem = $state('');
  let said = $state('');

  onMount(() => {
    const off = onLabsChange(() => { view = labsView(); });
    void refreshLabs().then((v) => {
      loading = false;
      if (v) view = v; else if (!view) problem = t('lab_unavailable', 'Labs şu anda okunamıyor. Biraz sonra yeniden dene.');
    });
    return off;
  });

  const CHANNELS: LabChannel[] = ['stable', 'beta', 'experimental'];
  const channelName = (c: LabChannel): string => c === 'stable' ? t('lab_stable', 'Kararlı')
    : c === 'beta' ? t('lab_beta', 'Beta') : t('lab_experimental', 'Deneysel');
  const channelHint = (c: LabChannel): string => c === 'stable' ? t('lab_stable_hint', 'Yalnızca hazır özellikler. Önerilen.')
    : c === 'beta' ? t('lab_beta_hint', 'Neredeyse hazır özellikleri erken alırsın; istemediğini dışarıda bırakabilirsin.')
    : t('lab_experimental_hint', 'Henüz denenmekte olan özellikleri tek tek açabilirsin. Bozulabilir, değişebilir ya da kaldırılabilir.');

  function featureName(id: string): string {
    switch (id) {
      case 'automation': return t('lab_f_automation', 'İş akışları');
      case 'spaces': return t('lab_f_spaces', 'Alanlar');
      case 'space-workflows': return t('lab_f_space_workflows', 'Alan çubuğundan iş akışı başlatma');
      case 'quiet-summary': return t('lab_f_quiet_summary', 'Sessiz zamandan sonra özet');
      case 'live-captions': return t('lab_f_live_captions', 'Ses kanalında canlı altyazı');
      case 'status-intent': return t('lab_f_status_intent', 'Şu an neye açık olduğun');
      case 'e2ee-messages': return t('lab_f_e2ee', 'Uçtan uca şifreli mesajlar');
      default: return id;
    }
  }

  function reasonText(f: LabFeatureState): string {
    switch (f.reason) {
      case 'on': return t('lab_r_on', 'Açık');
      case 'killed': return t('lab_r_killed', 'Bridge tarafından herkes için geçici olarak kapatıldı');
      case 'operator': return t('lab_r_operator', 'Bu kurulumda kullanılamıyor');
      case 'locked': return t('lab_r_locked', 'Güvenlikle ilgili: Labs’ten açılamaz, ayrı bir onay gerektirir');
      case 'channel': return t('lab_r_channel', '{channel} kanalında', { channel: channelName(f.channel) });
      case 'not_chosen': return t('lab_r_not_chosen', 'Kapalı: istersen açabilirsin');
      case 'left_out': return t('lab_r_left_out', 'Dışarıda bıraktın');
      case 'dependency': return t('lab_r_dependency', '{feature} kapalı olduğu için kapalı', { feature: featureName(f.blockedBy ?? '') });
      default: return '';
    }
  }

  const grouped = $derived(CHANNELS.map((c) => ({ channel: c, list: (view?.features ?? []).filter((f) => f.channel === c) }))
    .filter((g) => g.list.length));

  async function warn(): Promise<boolean> {
    return confirmProductAction({
      title: t('lab_warn_title', 'Deneysel özellikler'),
      message: t('lab_warn_question', 'Deneysel özellikleri açmak istiyor musun?'),
      warning: t('lab_warn_body', 'Deneysel özellikler hazır değildir: hata verebilir, verilerini beklenmedik biçimde gösterebilir, değişebilir ya da haber verilmeden kaldırılabilir. Güvenlikle ilgili hiçbir özellik buradan açılmaz.'),
      confirmLabel: t('lab_warn_ok', 'Anladım, devam et'),
      cancelLabel: t('lab_cancel', 'İptal'),
      tone: 'danger',
    });
  }

  async function save(next: { channel: LabChannel; optIns: string[]; optOuts: string[] }, risky: boolean): Promise<void> {
    if (busy || !view) return;
    if (risky && !await warn()) return;
    busy = true; problem = ''; said = '';
    try {
      const result = await saveLabsChoice({ ...next, acknowledged: risky || undefined });
      if (result.ok) { view = result.view; said = t('ui_saved'); return; }
      problem = result.code === 'LOCKED' ? t('lab_r_locked', 'Güvenlikle ilgili: Labs’ten açılamaz, ayrı bir onay gerektirir')
        : t('lab_failed', 'Seçimin kaydedilemedi. Yeniden dene.');
    } finally { busy = false; }
  }

  function chooseChannel(c: LabChannel): void {
    if (!view || c === view.channel) return;
    // Leaving experiments behind turns them off; the list of chosen ones is kept for a return.
    void save({ channel: c, optIns: view.optIns, optOuts: view.optOuts }, c === 'experimental');
  }

  function toggle(f: LabFeatureState): void {
    if (!view) return;
    if (f.channel === 'experimental') {
      const on = view.optIns.includes(f.id);
      void save({ channel: view.channel, optIns: on ? view.optIns.filter((i) => i !== f.id) : [...view.optIns, f.id], optOuts: view.optOuts }, !on);
    } else if (f.channel === 'beta') {
      const out = view.optOuts.includes(f.id);
      void save({ channel: view.channel, optIns: view.optIns, optOuts: out ? view.optOuts.filter((i) => i !== f.id) : [...view.optOuts, f.id] }, false);
    }
  }

  const togglable = (f: LabFeatureState): boolean => !!view && !f.securitySensitive && f.channel !== 'stable'
    && ['on', 'not_chosen', 'left_out', 'dependency'].includes(f.reason)
    && (f.channel === 'beta' ? view.channel !== 'stable' : view.channel === 'experimental');
  const chosen = (f: LabFeatureState): boolean => !!view && (f.channel === 'experimental' ? view.optIns.includes(f.id) : !view.optOuts.includes(f.id));
</script>

<section class="labs" aria-labelledby="labs-heading">
  <h2 id="labs-heading" class="labs-title">{t('lab_title', 'Labs')}</h2>
  <p class="note">{t('lab_desc', 'Bridge’in hangi özellikleri ne kadar erken alacağını seç. Seçimin hesabına kaydedilir. Bir sorun olursa Bridge bir özelliği herkes için kapatabilir.')}</p>

  {#if loading && !view}
    <p class="note" role="status">{t('lab_loading', 'Yükleniyor…')}</p>
  {:else if view}
    <h3 id="labs-channel">{t('lab_channel', 'Kanal')}</h3>
    <div class="channels" role="radiogroup" aria-labelledby="labs-channel" aria-busy={busy}>
      {#each CHANNELS as c (c)}
        <button type="button" role="radio" class="channel" class:is-selected={view.channel === c} aria-checked={view.channel === c}
          disabled={busy} data-channel={c} onclick={() => chooseChannel(c)}>
          <span class="channel-name">{channelName(c)}{#if c === 'experimental'} <span class="badge">{t('lab_badge', 'Deneysel')}</span>{/if}</span>
          <span class="channel-hint">{channelHint(c)}</span>
        </button>
      {/each}
    </div>

    {#each grouped as group (group.channel)}
      <h3>{channelName(group.channel)}</h3>
      <ul class="features">
        {#each group.list as f (f.id)}
          <li class="feature" data-feature={f.id} data-reason={f.reason}>
            <div class="feature-copy">
              <span class="feature-name">{featureName(f.id)}{#if f.channel === 'experimental'} <span class="badge">{t('lab_badge', 'Deneysel')}</span>{/if}</span>
              <span class="feature-reason" class:on={f.on}>{reasonText(f)}</span>
            </div>
            {#if togglable(f)}
              <button type="button" class="ui-btn" disabled={busy} aria-pressed={chosen(f)} onclick={() => toggle(f)}>
                {chosen(f) ? (f.channel === 'beta' ? t('lab_leave_out', 'Dışarıda bırak') : t('lab_turn_off', 'Kapat'))
                  : (f.channel === 'beta' ? t('lab_take_back', 'Geri al') : t('lab_turn_on', 'Aç'))}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/each}
  {/if}
  {#if problem}<p class="ui-note ui-note--bad" role="alert">{problem}</p>{/if}
  <p class="said" role="status">{said}</p>
</section>

<style>
  .labs { display: grid; gap: 12px; }
  .labs-title { margin: 0; font-size: var(--text-lg); color: var(--text-primary); }
  .labs h3 { margin: 10px 0 0; font-size: var(--text-md); color: var(--text-primary); }
  .note, .said { margin: 0; font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted); }
  .channels { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 8px; }
  .channel {
    display: grid; gap: 4px; text-align: start; padding: 10px 12px; min-height: 60px; cursor: pointer;
    border: 1px solid var(--border-strong); border-radius: var(--radius-control); background: var(--bg-input); color: var(--text-primary);
  }
  .channel.is-selected { border-color: var(--brand); box-shadow: inset 0 0 0 1px var(--brand); }
  .channel-name { font-weight: 600; }
  .channel-hint { font-size: var(--text-sm); color: var(--text-muted); }
  .badge { font-size: var(--text-xs); padding: 1px 6px; border-radius: 999px; background: var(--danger-bg, var(--bg-input)); color: var(--danger-text, var(--text-primary)); }
  .features { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .feature { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--border-subtle); }
  .feature-copy { display: grid; gap: 2px; min-width: 0; }
  .feature-name { color: var(--text-primary); font-weight: 600; }
  .feature-reason { font-size: var(--text-sm); color: var(--text-muted); }
  .feature-reason.on { color: var(--text-secondary); }
</style>
