<!-- client/js/core/settings/GameActivityControl.svelte -->
<!--
  X-P8-D / P8-06 — "what I'm playing", set by the user (no external game SDK: that transport is an owner decision).
  The server validates the text (no links, no control characters) and decides per viewer who may see it:
  everyone (friends and people in shared communities), friends only, or nobody. "Appear offline" hides it too.
  Loaded lazily from the Privacy tab so it costs nothing until Settings is opened.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { gameIdFor } from './game-activity.ts';

  type Visibility = 'everyone' | 'friends' | 'hidden';
  type ApiFetch = (u: string, o?: RequestInit) => Promise<Response>;

  let game = $state('');
  let detail = $state('');
  let visibility = $state<Visibility>('everyone');
  let active = $state(false);
  let busy = $state(false);
  let message = $state('');
  let failed = $state(false);
  // Until the stored activity and its visibility are known, an edit could overwrite a narrower
  // visibility (for example 'hidden') with the form default, so the form stays disabled.
  let loading = $state(true);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch');
  const base = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;

  onMount(async () => {
    const fetcher = api();
    if (!fetcher) { loading = false; return; }
    try {
      const res = await fetcher(`${base()}/api/v1/game-activity/me`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json() as { activity?: { presence?: { state?: string; detail?: string }; visibility?: Visibility } | null };
      if (data.activity?.presence?.state) {
        game = data.activity.presence.state;
        detail = data.activity.presence.detail ?? '';
        visibility = data.activity.visibility ?? 'everyone';
        active = true;
      }
    } catch { /* show the empty form */ }
    finally { loading = false; }
  });

  async function save(): Promise<void> {
    const fetcher = api();
    const name = game.trim();
    if (!fetcher || busy || loading || !name) return;
    busy = true; message = ''; failed = false;
    try {
      const res = await fetcher(`${base()}/api/v1/game-activity/me`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ presence: { gameId: gameIdFor(name), state: name.slice(0, 64), detail: detail.trim().slice(0, 64) }, visibility }),
      });
      if (res.ok) { active = true; message = t('game_activity_saved', 'Oyun etkinliğin kaydedildi.'); }
      else { failed = true; message = res.status === 429 ? t('game_activity_too_often', 'Çok sık güncellendi; birkaç saniye sonra tekrar dene.') : t('game_activity_invalid', 'Bu metin kullanılamaz (bağlantı veya özel karakter içeremez).'); }
    } catch { failed = true; message = t('game_activity_failed', 'Oyun etkinliği kaydedilemedi.'); }
    finally { busy = false; }
  }

  async function clear(): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy || loading) return;
    busy = true; message = ''; failed = false;
    try {
      const res = await fetcher(`${base()}/api/v1/game-activity/me`, { method: 'DELETE' });
      if (res.ok) { active = false; game = ''; detail = ''; message = t('game_activity_cleared', 'Oyun etkinliğin kaldırıldı.'); }
      else { failed = true; message = t('game_activity_failed', 'Oyun etkinliği kaydedilemedi.'); }
    } catch { failed = true; message = t('game_activity_failed', 'Oyun etkinliği kaydedilemedi.'); }
    finally { busy = false; }
  }
</script>

<div class="field-group" data-testid="game-activity-control" aria-busy={loading}>
  <h3 class="field-label">{t('game_activity_title', 'Oyun etkinliği')}</h3>
  <p class="ga-help">{t('game_activity_help', 'Ne oynadığını göster. Kimin göreceğini sen seçersin; engellediğin kişiler ve çevrimdışı görünürken kimse görmez.')}</p>
  <label class="ga-row">{t('game_activity_game', 'Oyun')}<input class="field-input" maxlength="64" disabled={loading} bind:value={game} data-testid="game-activity-game" /></label>
  <label class="ga-row">{t('game_activity_detail', 'Ayrıntı (isteğe bağlı)')}<input class="field-input" maxlength="64" disabled={loading} bind:value={detail} data-testid="game-activity-detail" /></label>
  <label class="ga-row">{t('game_activity_visibility', 'Kim görebilir')}
    <select class="field-select" disabled={loading} bind:value={visibility} data-testid="game-activity-visibility">
      <option value="everyone">{t('game_activity_vis_everyone', 'Arkadaşlarım ve ortak topluluklardakiler')}</option>
      <option value="friends">{t('game_activity_vis_friends', 'Yalnız arkadaşlarım')}</option>
      <option value="hidden">{t('game_activity_vis_hidden', 'Kimse')}</option>
    </select>
  </label>
  <div class="ga-actions">
    <button type="button" class="btn btn--primary" disabled={busy || loading || !game.trim()} onclick={() => void save()} data-testid="game-activity-save">{t('game_activity_save', 'Kaydet')}</button>
    {#if active}<button type="button" class="btn btn--secondary" disabled={busy} onclick={() => void clear()} data-testid="game-activity-clear">{t('game_activity_clear', 'Kaldır')}</button>{/if}
  </div>
  {#if message}<p class:field-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
</div>

<style>
  .ga-help { margin: 4px 0 8px; font-size: calc(14px * var(--font-scale, 1)); opacity: .8; }
  .ga-row { display: grid; gap: 4px; margin: 6px 0; font-size: calc(14px * var(--font-scale, 1)); }
  .ga-actions { display: flex; gap: 8px; margin-top: 8px; }
</style>
