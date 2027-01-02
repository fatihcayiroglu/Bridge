<script lang="ts">
  // client/js/core/settings/tabs/SpacesTab.svelte — Settings > Spaces (D10-16).
  // Make, change, turn on and remove spaces; choose to keep them the same on every device; and set
  // what only this device does differently.
  import { t } from '../../i18n/reactive.svelte.ts';
  import { onMount, onDestroy } from 'svelte';
  import { BridgeRegistry } from '../../bridge-registry.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import {
    LIMITS, NOTIFY_SOUNDS, PERFORMANCE_PROFILES, PRESENCE_CHOICES, SHORTCUT_ACTIONS, SPACE_KINDS, SPACE_MODULES, SPACE_WIDGETS,
    comboOfEvent, makeSpace, normalizeSpace, refusedCombo,
    type DeviceOverride, type ShortcutAction, type Space, type SpaceKind, type SpaceWidget,
  } from '../../spaces/space-model.ts';
  import type { SpaceStore } from '../../spaces/space-store.ts';

  interface Props { store?: unknown; spaces?: SpaceStore | null }
  let { spaces = null }: Props = $props();

  const owner = (): SpaceStore | null => spaces ?? BridgeRegistry.call<SpaceStore | null>('spaces:store') ?? null;

  let list = $state<Space[]>([]);
  let activeId = $state<string | null>(null);
  let syncing = $state(false);
  let syncNote = $state('');
  // The editor keeps a space at all times and shows it while `editing`: a binding never reads a space that is gone.
  let draft = $state<Space>(makeSpace('custom', '-'));
  let editing = $state(false);
  let device = $state<DeviceOverride>({});
  let deviceOwn = $state(false);
  let message = $state('');
  let newKind = $state<SpaceKind>('gaming');
  let capturing = $state<ShortcutAction | null>(null);
  let shortcutNote = $state('');
  let manualWorkflows = $state<Array<{ id: string; name: string }>>([]);
  let workflowsNote = $state('');

  const KIND_LABEL: Record<SpaceKind, () => string> = {
    gaming: () => t('sp_kind_gaming', 'Oyun'),
    work: () => t('sp_kind_work', 'İş'),
    study: () => t('sp_kind_study', 'Ders'),
    social: () => t('sp_kind_social', 'Sohbet'),
    creator: () => t('sp_kind_creator', 'Üretici'),
    streaming: () => t('sp_kind_streaming', 'Yayın'),
    focus: () => t('sp_kind_focus', 'Odak'),
    minimal: () => t('sp_kind_minimal', 'Sade'),
    custom: () => t('sp_kind_custom', 'Özel'),
  };
  const MODULE_LABEL: Record<string, () => string> = {
    pins: () => t('sp_mod_pins', 'Sabitlenmiş mesajlar düğmesi'),
    pages: () => t('sp_mod_pages', 'Notlar ve görevler düğmesi'),
    channelSearch: () => t('sp_mod_channel_search', 'Kanalda arama düğmesi'),
    voiceMessages: () => t('sp_mod_voice_messages', 'Sesli mesaj düğmesi'),
    scheduledMessages: () => t('sp_mod_scheduled', 'Zamanlanmış mesaj düğmesi'),
  };
  const WIDGET_LABEL: Record<SpaceWidget, () => string> = {
    clock: () => t('sp_w_clock', 'Saat'),
    timer: () => t('sp_w_timer', 'Odak sayacı'),
    voice: () => t('sp_w_voice', 'Ses denetimleri'),
    notes: () => t('sp_w_notes', 'Not'),
    inbox: () => t('sp_w_inbox', 'Gelen kutusu'),
  };
  const SOUND_LABEL: Record<string, () => string> = {
    message: () => t('sp_s_message', 'Mesaj'),
    mention: () => t('sp_s_mention', 'Bahsetme'),
    call: () => t('sp_s_call', 'Arama'),
    connectLost: () => t('sp_s_lost', 'Bağlantı koptu'),
    connectBack: () => t('sp_s_back', 'Bağlantı geri geldi'),
    voiceJoin: () => t('sp_s_join', 'Biri sese katıldı'),
    voiceLeave: () => t('sp_s_leave', 'Biri sesten ayrıldı'),
  };
  const ACTION_LABEL: Record<ShortcutAction, () => string> = {
    commandPalette: () => t('sp_a_palette', 'Komut paletini aç'),
    globalSearch: () => t('sp_a_search', 'Tüm mesajlarda ara'),
    inbox: () => t('sp_a_inbox', 'Gelen kutusu'),
    friends: () => t('sp_a_friends', 'Arkadaşlar'),
    directMessages: () => t('sp_a_dms', 'Direkt mesajlar'),
    saved: () => t('sp_a_saved', 'Kaydedilenler'),
    toggleMute: () => t('sp_a_mute', 'Mikrofonu aç/kapat'),
    toggleDeafen: () => t('sp_a_deafen', 'Hoparlörü aç/kapat'),
    leaveVoice: () => t('sp_a_leave_voice', 'Sesten ayrıl'),
    nextSpace: () => t('sp_a_next', 'Sonraki alan'),
    leaveSpace: () => t('sp_a_leave', 'Alanlardan çık'),
  };
  const PERF_LABEL: Record<string, () => string> = {
    smooth: () => t('sp_perf_smooth', 'Akıcı: bütün hareketler ve efektler'),
    balanced: () => t('sp_perf_balanced', 'Dengeli: cihazın ayarına göre'),
    saver: () => t('sp_perf_saver', 'Tasarruf: hareket ve bulanıklık yok'),
  };
  const PRESENCE_LABEL: Record<string, () => string> = {
    keep: () => t('sp_pres_keep', 'Değiştirme'),
    online: () => t('sp_pres_online', 'Çevrimiçi'),
    idle: () => t('sp_pres_idle', 'Boşta'),
    dnd: () => t('sp_pres_dnd', 'Rahatsız etmeyin'),
    offline: () => t('sp_pres_offline', 'Görünmez'),
  };
  const THEME_LABEL: Record<string, () => string> = {
    system: () => t('sp_theme_system', 'Sistemle aynı'),
    dark: () => t('theme_dark', 'Koyu'),
    light: () => t('theme_light', 'Açık'),
    amoled: () => t('theme_amoled', 'AMOLED'),
    aurora: () => t('theme_aurora', 'Aurora'),
    midnight: () => t('theme_midnight', 'Gece yarısı'),
    contrast: () => t('theme_contrast', 'Yüksek karşıtlık'),
  };
  const LAYOUT_LABEL: Record<string, () => string> = {
    classic: () => t('sp_layout_classic', 'Klasik'),
    focus: () => t('sp_layout_focus', 'Odak'),
    compact: () => t('sp_layout_compact', 'Sıkı'),
  };
  const SIZE_LABEL: Record<string, () => string> = {
    classic: () => t('sp_size_classic', 'Eski boyut'),
    standard: () => t('sp_size_standard', 'Normal'),
    large: () => t('sp_size_large', 'Büyük'),
    larger: () => t('sp_size_larger', 'Daha büyük'),
  };

  let unsubscribe: (() => void) | null = null;

  function read(): void {
    const s = owner();
    list = s ? [...s.spaces] : [];
    activeId = s?.activeId ?? null;
    syncing = s?.syncing ?? false;
  }

  onMount(() => {
    read();
    unsubscribe = owner()?.subscribe(read) ?? null;
  });
  onDestroy(() => { unsubscribe?.(); window.removeEventListener('keydown', onCapture, true); });

  function create(): void {
    const s = owner();
    if (!s) return;
    if (list.length >= LIMITS.spaces) { message = t('sp_full', 'En fazla 12 alan olabilir.'); return; }
    const made = s.save(makeSpace(newKind, KIND_LABEL[newKind]()));
    if (made) edit(made);
  }

  function edit(space: Space): void {
    draft = JSON.parse(JSON.stringify(space)) as Space;
    editing = true;
    device = JSON.parse(JSON.stringify(owner()?.override(space.id) ?? {})) as DeviceOverride;
    deviceOwn = Object.keys(device).length > 0;
    message = '';
    shortcutNote = '';
    void loadWorkflows();
  }

  function save(): void {
    const s = owner();
    if (!s) return;
    const normal = normalizeSpace(draft);
    if (!normal) { message = t('sp_name_needed', 'Alanın bir adı olmalı.'); return; }
    const saved = s.save(normal);
    if (!saved) { message = t('sp_save_failed', 'Bu alan kaydedilemedi.'); return; }
    s.setOverride(saved.id, deviceOwn ? device : {});
    message = t('ui_saved', 'Kaydedildi');
    editing = false;
  }

  async function remove(space: Space): Promise<void> {
    const ok = await confirmProductAction({
      title: t('sp_remove_title', 'Alanı kaldır'),
      message: t('sp_remove_body', '{name} kaldırılsın mı? Uygulamanın kendi ayarları yerinde kalır.', { name: space.name }),
      confirmLabel: t('sp_remove', 'Kaldır'),
      tone: 'danger',
    });
    if (!ok) return;
    owner()?.remove(space.id);
    if (editing && draft.id === space.id) editing = false;
  }

  async function toggleSync(): Promise<void> {
    const s = owner();
    if (!s) return;
    syncNote = '';
    const result = await s.setSync(!syncing);
    if (result === 'failed') syncNote = t('sp_sync_failed', 'Diğer cihazlarla şu anda eşitlenemedi. Alanlar bu cihazda kalır; sonra yeniden denenecek.');
  }

  function takeCurrent(): void {
    const s = owner();
    if (!s) return;
    const now = s.current();
    draft = { ...draft, theme: now.theme, layout: now.layout, audio: now.audio, notifications: now.notifications };
  }

  function toggleWidget(w: SpaceWidget): void {
    draft.widgets = draft.widgets.includes(w) ? draft.widgets.filter((x) => x !== w) : [...draft.widgets, w];
  }

  function moveWidget(w: SpaceWidget, by: -1 | 1): void {
    const list = [...draft.widgets];
    const at = list.indexOf(w);
    const to = at + by;
    if (at < 0 || to < 0 || to >= list.length) return;
    [list[at], list[to]] = [list[to], list[at]];
    draft.widgets = list;
  }

  function pinHere(): void {
    const channel = BridgeRegistry.has('getCurrentChannel') ? BridgeRegistry.call<{ _id?: string; name?: string } | null>('getCurrentChannel') : null;
    const server = BridgeRegistry.has('currentServer') ? BridgeRegistry.call<{ _id?: string; name?: string } | null>('currentServer') : null;
    if (!channel?._id || !server?._id) { message = t('sp_pin_none', 'Önce sabitlemek istediğin kanalı aç.'); return; }
    if (draft.pinned.length >= LIMITS.pinned) { message = t('sp_pin_full', 'Bir alanda en fazla 12 yer sabitlenebilir.'); return; }
    if (draft.pinned.some((p) => p.kind === 'channel' && p.id === channel._id)) return;
    draft.pinned = [...draft.pinned, { kind: 'channel', id: channel._id, serverId: server._id, label: `#${channel.name ?? channel._id}` }];
  }

  function unpin(index: number): void {
    draft.pinned = draft.pinned.filter((_, i) => i !== index);
  }

  function startCapture(action: ShortcutAction): void {
    capturing = action;
    shortcutNote = t('sp_press_keys', 'Şimdi tuşlara bas. Vazgeçmek için Esc.');
    window.addEventListener('keydown', onCapture, true);
  }

  function stopCapture(): void {
    capturing = null;
    window.removeEventListener('keydown', onCapture, true);
  }

  function onCapture(e: KeyboardEvent): void {
    if (!capturing) return;
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { shortcutNote = ''; stopCapture(); return; }
    const combo = comboOfEvent(e);
    const action = capturing;
    if (!combo) { shortcutNote = t('sp_key_unknown', 'Bu tuş kısayol olamaz.'); return; }
    const why = refusedCombo(combo);
    if (why === 'reserved') { shortcutNote = t('sp_key_reserved', '{combo} tarayıcıda ya da Bridge’de zaten kullanılıyor.', { combo }); return; }
    if (why === 'needs_modifier') { shortcutNote = t('sp_key_modifier', 'Ctrl, Alt ya da Cmd ile birlikte bas (ya da F1–F12).'); return; }
    const other = SHORTCUT_ACTIONS.find((a) => a !== action && draft.shortcuts[a] === combo);
    if (other) { shortcutNote = t('sp_key_taken', '{combo} bu alanda zaten şunu yapıyor: {action}', { combo, action: ACTION_LABEL[other]() }); return; }
    draft.shortcuts = { ...draft.shortcuts, [action]: combo };
    shortcutNote = '';
    stopCapture();
  }

  function clearShortcut(action: ShortcutAction): void {
    const next = { ...draft.shortcuts };
    delete next[action];
    draft.shortcuts = next;
  }

  async function loadWorkflows(): Promise<void> {
    manualWorkflows = [];
    workflowsNote = '';
    const server = BridgeRegistry.has('currentServer') ? BridgeRegistry.call<{ _id?: string } | null>('currentServer') : null;
    if (!server?._id) { workflowsNote = t('sp_wf_open_server', 'Bir topluluğun el ile çalışan iş akışlarını eklemek için önce o topluluğu aç.'); return; }
    try {
      const res = await apiFetch<{ workflows: Array<{ id: string; name: string; paused: boolean; definition?: { trigger?: { type?: string } } }> }>(
        `/api/servers/${encodeURIComponent(server._id)}/automation/workflows`);
      if (!res.ok) { workflowsNote = t('sp_wf_not_manager', 'Bu topluluğun iş akışlarını yalnızca yönetenler çalıştırabilir.'); return; }
      const sid = server._id;
      manualWorkflows = (await res.typed()).workflows.filter((w) => w.definition?.trigger?.type === 'manual' && !w.paused).map((w) => ({ id: w.id, name: w.name }));
      currentServerId = sid;
      if (!manualWorkflows.length) workflowsNote = t('sp_wf_none', 'Bu toplulukta açık, el ile çalışan bir iş akışı yok.');
    } catch {
      workflowsNote = t('sp_wf_unreachable', 'İş akışlarına şu anda ulaşılamıyor.');
    }
  }
  let currentServerId = '';

  function addWorkflow(w: { id: string; name: string }): void {
    if (draft.workflows.some((x) => x.workflowId === w.id)) return;
    if (draft.workflows.length >= LIMITS.workflows) { message = t('sp_wf_full', 'Bir alanda en fazla 6 iş akışı olabilir.'); return; }
    draft.workflows = [...draft.workflows, { serverId: currentServerId, workflowId: w.id, label: w.name }];
  }

  function removeWorkflow(index: number): void {
    draft.workflows = draft.workflows.filter((_, i) => i !== index);
  }

  function setDeviceOwn(on: boolean): void {
    deviceOwn = on;
    if (on && !Object.keys(device).length) {
      device = { layout: { ...draft.layout }, performance: draft.performance, audio: { volume: draft.audio.volume, vibrate: draft.audio.vibrate } };
    }
  }
</script>

<section class="settings-section spaces-tab" data-testid="spaces-tab">
  <h3>{t('sp_title', 'Alanlar')}</h3>
  <p class="field-note">{t('sp_about', 'Bir alan, Bridge’i bir iş için kullanma biçimindir: oyun, iş, ders ya da odak. Her alanın kendi teması, düzeni, sesleri, bildirimleri, durumu, kısayolları ve çubuğu olur. Bir alanı açınca bunlar uygulanır; alanlardan çıkınca önceki ayarların geri gelir.')}</p>

  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('sp_sync', 'Alanlarım bütün cihazlarımda aynı olsun')}</span>
      <span class="toggle-desc">{t('sp_sync_desc', 'Kapalıyken alanlar yalnızca bu cihazda tutulur. Açıkken hesabında saklanır. “Yalnızca bu cihaz” ayarları hiçbir zaman gönderilmez.')}</span>
    </div>
    <button type="button" class="toggle-btn" class:on={syncing} role="switch" aria-checked={syncing}
      aria-label={t('sp_sync', 'Alanlarım bütün cihazlarımda aynı olsun')} onclick={toggleSync}>
      <span class="toggle-knob"></span>
    </button>
  </div>
  {#if syncNote}<p class="field-note" role="status">{syncNote}</p>{/if}

  {#if list.length}
    <ul class="space-list">
      {#each list as space, i (space.id)}
        <li class="space-row" data-active={space.id === activeId}>
          <span class="space-name">{space.name}</span>
          <span class="space-kind">{KIND_LABEL[space.kind]()}</span>
          {#if space.id === activeId}<span class="space-on">{t('sp_on', 'Açık')}</span>{/if}
          <span class="space-actions">
            {#if space.id === activeId}
              <button type="button" class="btn btn-secondary" onclick={() => owner()?.leave()}>{t('sp_leave', 'Alanlardan çık')}</button>
            {:else}
              <button type="button" class="btn btn-primary" onclick={() => owner()?.activate(space.id)}>{t('sp_turn_on', 'Aç')}</button>
            {/if}
            <button type="button" class="btn btn-secondary" onclick={() => edit(space)}>{t('sp_edit', 'Düzenle')}</button>
            <button type="button" class="btn btn-icon" disabled={i === 0} aria-label={t('wf_up', 'Yukarı taşı')} onclick={() => owner()?.move(space.id, -1)}>↑</button>
            <button type="button" class="btn btn-icon" disabled={i === list.length - 1} aria-label={t('wf_down', 'Aşağı taşı')} onclick={() => owner()?.move(space.id, 1)}>↓</button>
            <button type="button" class="btn btn-danger" onclick={() => remove(space)}>{t('sp_remove', 'Kaldır')}</button>
          </span>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="field-note">{t('sp_none', 'Henüz bir alanın yok.')}</p>
  {/if}

  <div class="space-new">
    <label for="space-kind">{t('sp_new_kind', 'Yeni alanın türü')}</label>
    <select id="space-kind" bind:value={newKind}>
      {#each SPACE_KINDS as kind (kind)}<option value={kind}>{KIND_LABEL[kind]()}</option>{/each}
    </select>
    <button type="button" class="btn btn-primary" onclick={create}>{t('sp_new', 'Alan oluştur')}</button>
  </div>
  {#if message}<p class="field-note" role="status">{message}</p>{/if}

  {#if editing}
    <form class="space-editor" onsubmit={(e) => { e.preventDefault(); save(); }} data-testid="space-editor">
      <h4>{t('sp_editing', '{name} alanını düzenle', { name: draft.name || KIND_LABEL[draft.kind]() })}</h4>
      <label for="space-name">{t('wf_name', 'Ad')}</label>
      <input id="space-name" type="text" maxlength={LIMITS.name} bind:value={draft.name} />

      <fieldset>
        <legend>{t('sp_look', 'Görünüm ve düzen')}</legend>
        <label for="space-theme">{t('sp_theme', 'Tema')}</label>
        <select id="space-theme" bind:value={draft.theme}>
          {#each ['system', 'dark', 'light', 'amoled', 'aurora', 'midnight', 'contrast'] as theme (theme)}<option value={theme}>{THEME_LABEL[theme]()}</option>{/each}
        </select>
        <label for="space-layout">{t('sp_layout', 'Düzen')}</label>
        <select id="space-layout" bind:value={draft.layout.mode}>
          {#each ['classic', 'focus', 'compact'] as mode (mode)}<option value={mode}>{LAYOUT_LABEL[mode]()}</option>{/each}
        </select>
        <label for="space-density">{t('sp_density', 'Sıklık')}</label>
        <select id="space-density" bind:value={draft.layout.density}>
          <option value="comfortable">{t('sp_density_comfortable', 'Rahat')}</option>
          <option value="compact">{t('sp_density_compact', 'Sıkı')}</option>
        </select>
        <label for="space-size">{t('sp_text_size', 'Yazı boyutu')}</label>
        <select id="space-size" bind:value={draft.layout.textSize}>
          {#each ['classic', 'standard', 'large', 'larger'] as size (size)}<option value={size}>{SIZE_LABEL[size]()}</option>{/each}
        </select>
        <label class="check"><input type="checkbox" bind:checked={draft.layout.memberList} /> {t('sp_member_list', 'Üye listesi açık')}</label>
        <button type="button" class="btn btn-secondary" onclick={takeCurrent}>{t('sp_take_current', 'Şu anki ayarlarımı al')}</button>
      </fieldset>

      <fieldset>
        <legend>{t('sp_modules', 'Gösterilen bölümler')}</legend>
        <p class="field-note">{t('sp_modules_note', 'Gizlenen bir bölüm komut paletinden (Ctrl+K) yine açılır.')}</p>
        {#each SPACE_MODULES as m (m)}
          <label class="check"><input type="checkbox" bind:checked={draft.modules[m]} /> {MODULE_LABEL[m]()}</label>
        {/each}
      </fieldset>

      <fieldset>
        <legend>{t('sp_bar', 'Alan çubuğu')}</legend>
        <p class="field-note">{t('sp_bar_note', 'Kanal listesinin altında durur: seçtiğin küçük araçlar, sabitlediğin yerler ve iş akışları.')}</p>
        {#each SPACE_WIDGETS as w (w)}
          <div class="widget-row">
            <label class="check"><input type="checkbox" checked={draft.widgets.includes(w)} onchange={() => toggleWidget(w)} /> {WIDGET_LABEL[w]()}</label>
            {#if draft.widgets.includes(w)}
              <button type="button" class="btn btn-icon" aria-label={t('wf_up', 'Yukarı taşı')} disabled={draft.widgets.indexOf(w) === 0} onclick={() => moveWidget(w, -1)}>↑</button>
              <button type="button" class="btn btn-icon" aria-label={t('wf_down', 'Aşağı taşı')} disabled={draft.widgets.indexOf(w) === draft.widgets.length - 1} onclick={() => moveWidget(w, 1)}>↓</button>
            {/if}
          </div>
        {/each}
        <h5>{t('sp_pinned', 'Sabitlenen yerler')}</h5>
        {#each draft.pinned as place, i (place.kind + place.id)}
          <div class="pinned-row"><span>{place.label}</span>
            <button type="button" class="btn btn-secondary" onclick={() => unpin(i)}>{t('sp_unpin', 'Kaldır')}</button></div>
        {:else}
          <p class="field-note">{t('sp_pinned_none', 'Henüz sabitlenen bir yer yok.')}</p>
        {/each}
        <button type="button" class="btn btn-secondary" onclick={pinHere}>{t('sp_pin_here', 'Açık olan kanalı sabitle')}</button>
        <h5>{t('sp_workflows', 'İş akışları')}</h5>
        {#each draft.workflows as w, i (w.workflowId)}
          <div class="pinned-row"><span>{w.label}</span>
            <button type="button" class="btn btn-secondary" onclick={() => removeWorkflow(i)}>{t('sp_unpin', 'Kaldır')}</button></div>
        {/each}
        {#each manualWorkflows as w (w.id)}
          {#if !draft.workflows.some((x) => x.workflowId === w.id)}
            <button type="button" class="btn btn-secondary" onclick={() => addWorkflow(w)}>{t('sp_wf_add', '{name} ekle', { name: w.name })}</button>
          {/if}
        {/each}
        {#if workflowsNote}<p class="field-note">{workflowsNote}</p>{/if}
      </fieldset>

      <fieldset>
        <legend>{t('sp_notifications', 'Bildirimler ve durum')}</legend>
        <label class="check"><input type="checkbox" bind:checked={draft.notifications.dnd} /> {t('sp_dnd', 'Bu cihazda hiçbir şey ses çıkarmasın ya da açılmasın')}</label>
        <label class="check"><input type="checkbox" bind:checked={draft.notifications.quiet.enabled} /> {t('sp_quiet', 'Sessiz saatler')}</label>
        {#if draft.notifications.quiet.enabled}
          <label for="space-quiet-start">{t('sp_quiet_start', 'Başlangıç')}</label>
          <input id="space-quiet-start" type="time" bind:value={draft.notifications.quiet.start} />
          <label for="space-quiet-end">{t('sp_quiet_end', 'Bitiş')}</label>
          <input id="space-quiet-end" type="time" bind:value={draft.notifications.quiet.end} />
        {/if}
        <label class="check"><input type="checkbox" bind:checked={draft.notifications.channelMessages} /> {t('sp_channel_messages', 'Kanallardaki mesajlar da ses çıkarsın')}</label>
        <label class="check"><input type="checkbox" bind:checked={draft.notifications.show} /> {t('sp_show', 'Her uyarı için ekranda kısa bir satır göster')}</label>
        <label for="space-presence">{t('sp_presence', 'Alan açılınca durumum')}</label>
        <select id="space-presence" bind:value={draft.presence}>
          {#each PRESENCE_CHOICES as p (p)}<option value={p}>{PRESENCE_LABEL[p]()}</option>{/each}
        </select>
      </fieldset>

      <fieldset>
        <legend>{t('sp_audio', 'Sesler')}</legend>
        <label for="space-volume">{t('sp_volume', 'Uyarı ses düzeyi: {value}', { value: draft.audio.volume })}</label>
        <input id="space-volume" type="range" min="0" max="100" step="5" bind:value={draft.audio.volume} />
        {#each NOTIFY_SOUNDS as k (k)}
          <label class="check"><input type="checkbox" bind:checked={draft.audio.sounds[k]} /> {SOUND_LABEL[k]()}</label>
        {/each}
        <label class="check"><input type="checkbox" bind:checked={draft.audio.vibrate} /> {t('sp_vibrate', 'Telefon titresin')}</label>
      </fieldset>

      <fieldset>
        <legend>{t('sp_performance', 'Performans')}</legend>
        {#each PERFORMANCE_PROFILES as p (p)}
          <label class="check"><input type="radio" name="space-perf" value={p} bind:group={draft.performance} /> {PERF_LABEL[p]()}</label>
        {/each}
      </fieldset>

      <fieldset>
        <legend>{t('sp_shortcuts', 'Kısayollar')}</legend>
        <p class="field-note">{t('sp_shortcuts_note', 'Yalnızca bu alan açıkken çalışır. Ctrl+K gibi Bridge’in kendi kısayolları her zaman çalışır.')}</p>
        {#each SHORTCUT_ACTIONS as a (a)}
          <div class="shortcut-row">
            <span>{ACTION_LABEL[a]()}</span>
            <kbd>{draft.shortcuts[a] ?? t('sp_key_none', 'yok')}</kbd>
            <button type="button" class="btn btn-secondary" aria-pressed={capturing === a} onclick={() => capturing === a ? stopCapture() : startCapture(a)}>
              {capturing === a ? t('sp_key_listening', 'Bekleniyor…') : t('sp_key_set', 'Ata')}
            </button>
            {#if draft.shortcuts[a]}<button type="button" class="btn btn-secondary" onclick={() => clearShortcut(a)}>{t('sp_key_clear', 'Temizle')}</button>{/if}
          </div>
        {/each}
        {#if shortcutNote}<p class="field-note" role="status">{shortcutNote}</p>{/if}
      </fieldset>

      <fieldset>
        <legend>{t('sp_device', 'Yalnızca bu cihaz')}</legend>
        <label class="check"><input type="checkbox" checked={deviceOwn} onchange={(e) => setDeviceOwn((e.currentTarget as HTMLInputElement).checked)} /> {t('sp_device_own', 'Bu cihazda başka düzen, performans ve ses düzeyi kullan')}</label>
        {#if deviceOwn && device.layout}
          <label for="device-layout">{t('sp_layout', 'Düzen')}</label>
          <select id="device-layout" bind:value={device.layout.mode}>
            {#each ['classic', 'focus', 'compact'] as mode (mode)}<option value={mode}>{LAYOUT_LABEL[mode]()}</option>{/each}
          </select>
          <label for="device-density">{t('sp_density', 'Sıklık')}</label>
          <select id="device-density" bind:value={device.layout.density}>
            <option value="comfortable">{t('sp_density_comfortable', 'Rahat')}</option>
            <option value="compact">{t('sp_density_compact', 'Sıkı')}</option>
          </select>
          <label for="device-size">{t('sp_text_size', 'Yazı boyutu')}</label>
          <select id="device-size" bind:value={device.layout.textSize}>
            {#each ['classic', 'standard', 'large', 'larger'] as size (size)}<option value={size}>{SIZE_LABEL[size]()}</option>{/each}
          </select>
          <label for="device-perf">{t('sp_performance', 'Performans')}</label>
          <select id="device-perf" bind:value={device.performance}>
            {#each PERFORMANCE_PROFILES as p (p)}<option value={p}>{PERF_LABEL[p]()}</option>{/each}
          </select>
          {#if device.audio}
            <label for="device-volume">{t('sp_volume', 'Uyarı ses düzeyi: {value}', { value: device.audio.volume ?? 0 })}</label>
            <input id="device-volume" type="range" min="0" max="100" step="5" bind:value={device.audio.volume} />
          {/if}
        {/if}
      </fieldset>

      <div class="space-editor-actions">
        <button type="submit" class="btn btn-primary">{t('sp_save', 'Kaydet')}</button>
        <button type="button" class="btn btn-secondary" onclick={() => { stopCapture(); editing = false; }}>{t('sp_cancel', 'Vazgeç')}</button>
      </div>
    </form>
  {/if}
</section>

<style>
  /* The switch of this tab: drawn here, since the one of the privacy tab is that tab's own. */
  .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 0; }
  .toggle-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
  .toggle-title { font-size: var(--text-base); font-weight: 500; color: var(--text-primary); }
  .toggle-desc { font-size: var(--text-sm); color: var(--text-muted); }
  .toggle-btn { position: relative; flex-shrink: 0; width: 44px; height: 24px; border: none; border-radius: 12px; background: var(--bg-input); cursor: pointer; transition: background .2s; }
  .toggle-btn.on { background: var(--brand-ink); }
  .toggle-btn:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .toggle-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: var(--text-on-solid); transition: transform .2s; }
  .toggle-btn.on .toggle-knob { transform: translateX(20px); }
  @media (prefers-reduced-motion: reduce) { .toggle-btn, .toggle-knob { transition: none; } }
  .check { min-height: 32px; }
  .space-list { list-style: none; padding: 0; margin: var(--space-3) 0; display: grid; gap: var(--space-2); }
  .space-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border-subtle); border-radius: var(--r-md); }
  .space-row[data-active='true'] { border-color: var(--accent); }
  .space-name { font-weight: 600; }
  .space-kind, .space-on { color: var(--text-muted); font-size: var(--text-sm); }
  .space-actions { margin-inline-start: auto; display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .space-new { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-block: var(--space-3); }
  .space-editor { display: grid; gap: var(--space-2); margin-top: var(--space-4); }
  .space-editor fieldset { display: grid; gap: var(--space-2); border: 1px solid var(--border-subtle); border-radius: var(--r-md); padding: var(--space-3); }
  .check { display: flex; align-items: center; gap: var(--space-2); }
  .widget-row, .pinned-row, .shortcut-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
  .shortcut-row span { flex: 1 1 12rem; }
  .space-editor-actions { display: flex; gap: var(--space-2); }
</style>
