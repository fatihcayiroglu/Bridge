<!-- client/js/core/settings/tabs/ProfileTab.svelte -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import type { SettingsStore } from '../stores/settingsStore';
  import { getCurrentUser } from '../../state';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import { updateUserPanel } from '../../auth-compat.ts';
  import { DISPLAY_NAME_MAX, cleanDisplayName, displayNameProblem } from '../../display-name.ts';
  import { watchUnsaved } from '../unsaved.ts';
  import StatusWordsPart from './StatusWordsPart.svelte';
  import FacetsPart from './FacetsPart.svelte';
  import LinksPart from './LinksPart.svelte';

  type PresenceStatus = 'online' | 'idle' | 'dnd' | 'offline';
  type PresenceAck = { ok: boolean; status?: PresenceStatus; code?: string };
  type SocketLike = {
    connected?: boolean;
    emit(event: 'status:update', payload: { status: PresenceStatus }, ack: (result: PresenceAck) => void): void;
  };

  let { store }: { store: SettingsStore } = $props();

  function normalizePresence(value: unknown): PresenceStatus {
    return value === 'idle' || value === 'dnd' || value === 'offline' || value === 'online' ? value : 'online';
  }

  const presenceOptions: Array<{ value: PresenceStatus; label: string; hint: string }> = $derived.by(() => [
    { value: 'online',  label: t("members_online", "Çevrimiçi"),          hint: t("ui_bridge_acikken_cevrimici_gorun", "Bridge açıkken çevrimiçi görün.") },
    { value: 'idle',    label: t("status_idle", "Boşta"),              hint: t("ui_daha_az_dikkat_cekici_bir_durum_goster", "Daha az dikkat çekici bir durum göster.") },
    { value: 'dnd',     label: t("status_dnd", "Rahatsız etmeyin"),   hint: t("prf_dnd_hint") },
    { value: 'offline', label: t("ui_cevrimdisi_gorun", "Çevrimdışı görün"),   hint: t("ui_bagli_olsan_bile_cevrimdisi_gorun", "Bağlı olsan bile çevrimdışı görün.") },
  ]);

  // ── The name ──────────────────────────────────────────────────────────────
  let storedName = $state(getCurrentUser()?.displayName ?? '');
  let displayName = $state(getCurrentUser()?.displayName ?? '');
  let saving = $state(false);
  let said = $state<{ good: boolean; text: string } | null>(null);
  let elsewhere = $state(false);
  const changed = $derived(cleanDisplayName(displayName) !== cleanDisplayName(storedName));
  const typed = $derived(displayName !== storedName);
  const problem = $derived(typed ? displayNameProblem(displayName) : null);
  const canSave = $derived(changed && problem === null && !saving);

  async function save(event?: SubmitEvent) {
    event?.preventDefault();
    if (!canSave) return;
    const sent = cleanDisplayName(displayName);
    saving = true;
    said = null;
    elsewhere = false;
    try {
      const ok = await store.save({ displayName: sent });
      if (ok) {
        const untouched = cleanDisplayName(displayName) === sent;
        storedName = sent;
        if (untouched) displayName = sent;
        const user = getCurrentUser();
        if (user) {
          user.displayName = sent;
          updateUserPanel(user);
        }
        said = { good: true, text: t('ui_saved') };
      } else {
        // Told here, next to the button; what was typed stays for another try.
        said = { good: false, text: store.error ?? t('set_save_failed', 'Ayarlar kaydedilemedi.') };
        store.setError?.(null);
      }
    } finally {
      saving = false;
    }
  }

  // ── The presence ──────────────────────────────────────────────────────────
  let presenceStatus = $state<PresenceStatus>(normalizePresence(getCurrentUser()?.presenceStatus ?? getCurrentUser()?.status));
  let wanted = $state<PresenceStatus | null>(null);
  let presenceError = $state('');
  let presenceSaid = $state('');

  async function setPresence(next: PresenceStatus): Promise<void> {
    if (wanted || next === presenceStatus) return;
    presenceSaid = '';
    const socket = BridgeRegistry.get<SocketLike>('socket');
    if (!socket?.connected) {
      presenceError = t("ui_durum_degistirilemedi_baglantini_kontrol_edip_yenide", "Durum değiştirilemedi. Bağlantını kontrol edip yeniden dene.");
      return;
    }

    wanted = next;
    presenceError = '';
    try {
      const result = await new Promise<PresenceAck>((resolve) => {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, code: 'ACK_TIMEOUT' });
          }
        }, 5_000);
        socket.emit('status:update', { status: next }, (ack) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(ack && typeof ack === 'object' ? ack : { ok: false, code: 'INVALID_ACK' });
        });
      });

      if (!result.ok) {
        presenceError = result.code === 'INVALID_STATUS'
          ? t("ui_bu_durum_secenegi_kullanilamiyor", "Bu durum seçeneği kullanılamıyor.")
          : t("ui_durum_degistirilemedi_yeniden_dene", "Durum değiştirilemedi. Yeniden dene.");
        return;
      }

      // ACK is authoritative. Do not move the selected state before success.
      presenceStatus = next;
      presenceSaid = t('ui_saved');
      const user = getCurrentUser();
      if (user) {
        user.presenceStatus = next;
        user.status = result.status ?? next;
        updateUserPanel(user);
      }
    } finally {
      wanted = null;
    }
  }

  /** Arrows move between the choices; Space or Enter takes one, since each choice is seen by others at once. */
  function onArrow(event: KeyboardEvent): void {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    const all = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="radio"]')];
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1
      : event.key in steps ? (at + steps[event.key]! + all.length) % all.length : -1;
    if (to < 0) return;
    event.preventDefault();
    all[to]?.focus();
  }

  onMount(() => {
    // Another device of this person changed something. What is being typed here stays.
    const catchUp = () => {
      const user = getCurrentUser();
      if (!user) return;
      if (!wanted) presenceStatus = normalizePresence(user.presenceStatus);
      const name = user.displayName ?? '';
      if (saving || name === storedName) return;
      if (typed) elsewhere = true;
      else displayName = name;
      storedName = name;
    };
    document.addEventListener('bridge:me-changed', catchUp);
    const forget = watchUnsaved(() => typed);
    return () => { document.removeEventListener('bridge:me-changed', catchUp); forget(); };
  });
</script>

<section class="profile" aria-labelledby="profile-heading">
  <h2 id="profile-heading" class="profile-title">{t('profile')}</h2>

  <form class="ui-card" onsubmit={save} novalidate>
    <div class="ui-field">
      <label class="ui-label" for="display-name">{t('prf_display_name', 'Görünen Ad')}</label>
      <input
        id="display-name"
        class="ui-input"
        type="text"
        autocomplete="nickname"
        dir="auto"
        bind:value={displayName}
        oninput={() => { said = null; }}
        aria-invalid={problem !== null}
        aria-describedby={problem ? 'display-name-problem' : undefined}
        placeholder={t('prf_display_ph', 'Görünen adınız')}
      />
      {#if problem}
        <p class="field-error" id="display-name-problem" role="alert">
          {problem === 'empty' ? t('prf_name_empty') : t('prf_name_long', undefined, { max: DISPLAY_NAME_MAX })}
        </p>
      {/if}
    </div>
    {#if elsewhere}<p class="ui-note ui-note--warn" role="status">{t('prf_name_elsewhere', undefined, { name: storedName })}</p>{/if}
    {#if said}<p class={`ui-note ${said.good ? 'ui-note--good' : 'ui-note--bad'}`} role={said.good ? 'status' : 'alert'} data-testid="profile-said">{said.text}</p>{/if}
    <div class="ui-actions field-actions">
      <button type="submit" class="ui-btn ui-btn--primary" disabled={!canSave} aria-busy={saving}>
        {saving ? t('ui_saving') : t('save')}
      </button>
    </div>
  </form>

  <div class="ui-card">
    <h3 id="presence-label">{t("profile_presence_status")}</h3>
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div class="presence-options" role="radiogroup" aria-labelledby="presence-label" aria-describedby="presence-note" aria-busy={wanted !== null} onkeydown={onArrow}>
      {#each presenceOptions as option (option.value)}
        <button
          type="button"
          class="presence-option"
          class:is-selected={presenceStatus === option.value}
          role="radio"
          aria-checked={presenceStatus === option.value}
          aria-disabled={wanted !== null}
          tabindex={presenceStatus === option.value ? 0 : -1}
          onclick={() => void setPresence(option.value)}
        >
          <span class="ui-presence" data-status={option.value} aria-hidden="true"></span>
          <span class="presence-copy">
            <strong>{option.label}</strong>
            <small>{option.hint}</small>
          </span>
          {#if wanted === option.value}
            <span class="presence-saving" aria-hidden="true"></span>
          {:else if presenceStatus === option.value}
            <svg class="presence-check" viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.6 3.6 7.4-8"/></svg>
          {/if}
        </button>
      {/each}
    </div>
    <p class="ui-text" id="presence-note">{t('markup_secimin_hesabina_kaydedilir_ve_yeniden_baglandig_c311fbc', "Seçimin hesabına kaydedilir ve yeniden bağlandığında korunur. Gizli varlık tercihi her zaman önceliklidir.")}</p>
    {#if presenceError}<p class="ui-note ui-note--bad field-error" role="alert">{presenceError}</p>{/if}
    <p class="presence-said" role="status">{presenceSaid}</p>
  </div>
  <StatusWordsPart />
  <FacetsPart />
  <LinksPart />
</section>

<style>
  /* One column that is never wider than the window: a card takes the width it is given, not the width of its longest word. */
  .profile { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; max-width: 720px; }
  .profile-title { margin: 0 0 4px; color: var(--text-primary); font-size: var(--text-xl); font-weight: 700; }

  .presence-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 8px; }
  .presence-option {
    min-width: 0; min-height: 60px; display: flex; align-items: center; gap: 12px; padding: 10px 12px;
    border: 1px solid var(--border-strong); border-radius: var(--radius-control);
    background: var(--bg-2); color: var(--text-primary); font: inherit; text-align: start; cursor: pointer;
  }
  .presence-option:hover:not([aria-disabled="true"]) { border-color: var(--text-2); }
  .presence-option:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .presence-option.is-selected { border-color: var(--brand); box-shadow: inset 0 0 0 1px var(--brand); background: var(--bg-4); }
  .presence-option[aria-disabled="true"] { cursor: wait; }
  .presence-option[aria-disabled="true"]:not(.is-selected) { opacity: .7; }
  .presence-copy { flex: 1; min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
  .presence-copy strong { font-size: var(--text-base); line-height: 1.3; }
  .presence-copy small { color: var(--text-2); font-size: calc(12.5px * var(--font-scale, 1)); line-height: 1.4; }
  .presence-check { width: 20px; height: 20px; flex: none; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
  .presence-saving { width: 14px; height: 14px; flex: none; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: turn .8s linear infinite; }
  .presence-said { margin: 0; min-height: 1.4em; color: var(--text-2); font-size: var(--text-sm-p); line-height: 1.4; }
  .field-error { margin: 0; color: var(--danger-text); font-size: var(--text-sm-p); line-height: 1.4; }
  .ui-note.field-error { color: var(--text-primary); }

  @keyframes turn { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .presence-saving { animation-duration: 3s; } }
  @media (forced-colors: active) { .presence-option.is-selected { outline: 2px solid Highlight; } }
</style>
