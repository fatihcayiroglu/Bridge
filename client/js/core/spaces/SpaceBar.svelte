<script lang="ts">
  // client/js/core/spaces/SpaceBar.svelte — the bar of the space that is on, under the channel list:
  // which space it is (and a way to switch), its widgets, the places it keeps at hand and the
  // workflows it can start.
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { onMount, onDestroy } from 'svelte';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { apiFetch } from '../api-fetch.ts';
  import { labOnLive } from '../labs/labs-live.svelte.ts';
  import type { SpaceStore } from './space-store.ts';
  import type { PinnedPlace, Space, SpaceWorkflow } from './space-model.ts';

  interface Props { store: SpaceStore; now?: () => number }
  let { store, now = () => Date.now() }: Props = $props();

  let space = $state<Space | null>(null);
  let all = $state<Space[]>([]);
  let menuOpen = $state(false);
  let clock = $state(Date.now());
  let said = $state('');

  // Focus timer, on this device only.
  let timerMinutes = $state(25);
  let timerEnds = $state<number | null>(null);
  let timerLeft = $state<number | null>(null);
  let timerDone = $state(false);

  let voice = $state<{ inVoice: boolean; muted: boolean; deafened: boolean }>({ inVoice: false, muted: false, deafened: false });
  let note = $state('');

  const noteKey = (id: string) => `bridge_space_note_${id}`;

  function read(): void {
    space = store.effective();
    all = [...store.spaces];
    if (space) { try { note = globalThis.localStorage?.getItem(noteKey(space.id)) ?? ''; } catch { note = ''; } }
  }

  function readVoice(): void {
    if (!BridgeRegistry.has('voicePanel:getControlState')) { voice = { inVoice: false, muted: false, deafened: false }; return; }
    const v = BridgeRegistry.call<{ inVoice?: boolean; muted?: boolean; deafened?: boolean }>('voicePanel:getControlState') ?? {};
    voice = { inVoice: Boolean(v.inVoice), muted: Boolean(v.muted), deafened: Boolean(v.deafened) };
  }

  function tick(): void {
    clock = now();
    readVoice();
    if (timerEnds !== null) {
      const left = timerEnds - clock;
      if (left <= 0) { timerEnds = null; timerLeft = null; timerDone = true; }
      else timerLeft = left;
    }
  }

  let unsubscribe: (() => void) | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  onMount(() => {
    clock = now();
    read();
    readVoice();
    unsubscribe = store.subscribe(read);
    interval = setInterval(tick, 1_000);
  });
  onDestroy(() => { unsubscribe?.(); if (interval) clearInterval(interval); });

  const time = $derived(new Date(clock).toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }));
  const left = $derived.by(() => {
    if (timerLeft === null) return '';
    const s = Math.ceil(timerLeft / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });

  function startTimer(): void { timerDone = false; timerEnds = now() + timerMinutes * 60_000; timerLeft = timerMinutes * 60_000; }
  function stopTimer(): void { timerEnds = null; timerLeft = null; timerDone = false; }

  function saveNote(): void {
    if (!space) return;
    try { globalThis.localStorage?.setItem(noteKey(space.id), note.slice(0, 2000)); } catch { /* storage off */ }
  }

  async function open(place: PinnedPlace): Promise<void> {
    said = '';
    const gone = () => { said = t('sp_place_gone', '{name} artık açılamıyor.', { name: place.label }); };
    if (place.kind === 'dm') {
      if (!BridgeRegistry.has('openDm')) return gone();
      BridgeRegistry.call('openDm', place.id, place.label);
      return;
    }
    const servers = BridgeRegistry.has('getAvailableServers') ? BridgeRegistry.call<Array<{ _id?: string }>>('getAvailableServers') ?? [] : [];
    const server = servers.find((s) => s?._id === (place.kind === 'server' ? place.id : place.serverId));
    if (!server) return gone();
    if (place.kind === 'server') { BridgeRegistry.call('selectServer', server); return; }
    if (!BridgeRegistry.has('navigateToChannel')) return gone();
    const went = await BridgeRegistry.call<Promise<boolean> | boolean>('navigateToChannel', place.id, undefined, server);
    if (went === false) gone();
  }

  async function run(w: SpaceWorkflow): Promise<void> {
    said = '';
    try {
      const res = await apiFetch<{ run?: { status?: string } }>(
        `/api/servers/${encodeURIComponent(w.serverId)}/automation/workflows/${encodeURIComponent(w.workflowId)}/run`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (res.ok) { said = t('sp_wf_started', '{name} başladı.', { name: w.label }); return; }
      const body = await res.json().catch(() => ({})) as { error?: string };
      said = body.error === 'PAUSED' ? t('sp_wf_paused', '{name} duraklatılmış.', { name: w.label })
        : res.status === 403 ? t('sp_wf_not_allowed', '{name} çalıştırma yetkin yok.', { name: w.label })
        : t('sp_wf_failed', '{name} şu anda çalışmadı.', { name: w.label });
    } catch {
      said = t('sp_wf_failed', '{name} şu anda çalışmadı.', { name: w.label });
    }
  }

  function call(name: string): void {
    if (BridgeRegistry.has(name)) BridgeRegistry.call(name);
    readVoice();
  }

  async function switchTo(id: string): Promise<void> { menuOpen = false; await store.activate(id); }
  function leave(): void { menuOpen = false; store.leave(); }
  function editSpaces(): void { menuOpen = false; BridgeRegistry.call('openSettingsModal', 'spaces'); }
</script>

{#if space}
  <section class="space-bar" aria-label={t('sp_bar_label', 'Alan: {name}', { name: space.name })} data-testid="space-bar" data-kind={space.kind}>
    <div class="space-bar-head">
      <button type="button" class="space-bar-name" aria-haspopup="menu" aria-expanded={menuOpen} onclick={() => { menuOpen = !menuOpen; }}>
        {space.name}
      </button>
    </div>
    {#if menuOpen}
      <div class="space-bar-menu" role="menu">
        {#each all as s (s.id)}
          <button type="button" role="menuitemradio" aria-checked={s.id === space.id} onclick={() => switchTo(s.id)}>{s.name}</button>
        {/each}
        <button type="button" role="menuitem" onclick={leave}>{t('sp_leave', 'Alanlardan çık')}</button>
        <button type="button" role="menuitem" onclick={editSpaces}>{t('sp_edit_all', 'Alanları düzenle')}</button>
      </div>
    {/if}

    {#each space.widgets as w (w)}
      <div class="space-widget" data-widget={w}>
        {#if w === 'clock'}
          <span class="space-clock">{time}</span>
        {:else if w === 'timer'}
          {#if left}
            <span class="space-timer" aria-live="off">{left}</span>
            <button type="button" class="btn btn-secondary" onclick={stopTimer}>{t('sp_timer_stop', 'Durdur')}</button>
          {:else}
            <select aria-label={t('sp_timer_minutes', 'Dakika')} bind:value={timerMinutes}>
              {#each [15, 25, 50] as m (m)}<option value={m}>{m}</option>{/each}
            </select>
            <button type="button" class="btn btn-secondary" onclick={startTimer}>{t('sp_timer_start', 'Odaklan')}</button>
          {/if}
          {#if timerDone}<span role="status">{t('sp_timer_done', 'Süre doldu. Biraz ara ver.')}</span>{/if}
        {:else if w === 'voice'}
          {#if voice.inVoice}
            <button type="button" class="btn btn-secondary" aria-pressed={voice.muted} onclick={() => call('voicePanel:toggleMute')}>{t('sp_a_mute', 'Mikrofonu aç/kapat')}</button>
            <button type="button" class="btn btn-secondary" aria-pressed={voice.deafened} onclick={() => call('voicePanel:toggleDeafen')}>{t('sp_a_deafen', 'Hoparlörü aç/kapat')}</button>
          {:else}
            <span class="space-muted">{t('sp_not_in_voice', 'Bir ses kanalında değilsin.')}</span>
          {/if}
        {:else if w === 'notes'}
          <textarea aria-label={t('sp_w_notes', 'Not')} maxlength="2000" rows="2" bind:value={note} onchange={saveNote}
            placeholder={t('sp_note_ph', 'Yalnızca bu cihazda tutulur')}></textarea>
        {:else if w === 'inbox'}
          <button type="button" class="btn btn-secondary" onclick={() => call('showInbox')}>{t('sp_a_inbox', 'Gelen kutusu')}</button>
        {/if}
      </div>
    {/each}

    {#if space.pinned.length}
      <nav class="space-pinned" aria-label={t('sp_pinned', 'Sabitlenen yerler')}>
        {#each space.pinned as place (place.kind + place.id)}
          <button type="button" class="space-chip" onclick={() => open(place)}>{place.label}</button>
        {/each}
      </nav>
    {/if}
    {#if space.workflows.length && labOnLive('space-workflows')}
      <div class="space-pinned">
        {#each space.workflows as w (w.workflowId)}
          <button type="button" class="space-chip" onclick={() => run(w)}>▶ {w.label}</button>
        {/each}
      </div>
    {/if}
    {#if said}<p class="space-said" role="status">{said}</p>{/if}
  </section>
{/if}

<style>
  .space-bar { display: grid; gap: var(--space-1); padding: var(--space-2); border-top: 1px solid var(--border-subtle); font-size: var(--text-sm); }
  .space-bar-head { display: flex; align-items: center; }
  .space-bar-name { font-weight: 600; background: none; border: 0; color: var(--text-primary); cursor: pointer; padding: 0; }
  .space-bar-menu { display: grid; gap: 2px; padding: var(--space-1); border: 1px solid var(--border-subtle); border-radius: var(--r-sm); background: var(--bg-2); }
  .space-bar-menu button { text-align: start; background: none; border: 0; color: var(--text-primary); padding: var(--space-1); cursor: pointer; }
  .space-widget { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; }
  .space-widget textarea { width: 100%; resize: vertical; }
  .space-clock, .space-timer { font-variant-numeric: tabular-nums; font-weight: 600; }
  .space-muted, .space-said { color: var(--text-muted); margin: 0; }
  .space-pinned { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .space-chip { border: 1px solid var(--border-subtle); border-radius: var(--r-full); background: none; color: var(--text-primary); padding: 2px var(--space-2); cursor: pointer; }
</style>
