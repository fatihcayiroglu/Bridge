<!-- client/js/core/settings/ListeningActivityControl.svelte -->
<!--
  P10-04 / X-P10-G — "Listening to …" (music presence), set by the user. Metadata only: Bridge streams no music
  and contacts no music service (licensed providers are an interface on the server, none is registered).
  Same rules as game activity: the server validates the text and decides per viewer who may see it.
  Loaded lazily from the Privacy tab.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';

  type Visibility = 'everyone' | 'friends' | 'hidden';
  type ApiFetch = (u: string, o?: RequestInit) => Promise<Response>;

  let track = $state('');
  let artist = $state('');
  let visibility = $state<Visibility>('everyone');
  let active = $state(false);
  let busy = $state(false);
  let message = $state('');
  let failed = $state(false);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch');
  const base = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;
  const url = () => `${base()}/api/v1/game-activity/listening/me`;
  const fail = (text: string) => { failed = true; message = text; };

  onMount(async () => {
    const fetcher = api();
    if (!fetcher) return;
    try {
      const res = await fetcher(url(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json() as { activity?: { presence?: { state?: string; detail?: string }; visibility?: Visibility } | null };
      if (data.activity?.presence?.state) {
        track = data.activity.presence.state;
        artist = data.activity.presence.detail ?? '';
        visibility = data.activity.visibility ?? 'everyone';
        active = true;
      }
    } catch { /* show the empty form */ }
  });

  async function save(): Promise<void> {
    const fetcher = api();
    const name = track.trim();
    if (!fetcher || busy || !name) return;
    busy = true; message = ''; failed = false;
    try {
      const res = await fetcher(url(), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listening: { track: name.slice(0, 64), artist: artist.trim().slice(0, 64) }, visibility }),
      });
      if (res.ok) { active = true; message = t('listening_activity_saved', 'Dinleme etkinliğin kaydedildi.'); }
      else fail(res.status === 429 ? t('game_activity_too_often', 'Çok sık güncellendi; birkaç saniye sonra tekrar dene.') : t('game_activity_invalid', 'Bu metin kullanılamaz (bağlantı veya özel karakter içeremez).'));
    } catch { fail(t('listening_activity_failed', 'Dinleme etkinliği kaydedilemedi.')); }
    finally { busy = false; }
  }

  async function clear(): Promise<void> {
    const fetcher = api();
    if (!fetcher || busy) return;
    busy = true; message = ''; failed = false;
    try {
      const res = await fetcher(url(), { method: 'DELETE' });
      if (res.ok) { active = false; track = ''; artist = ''; message = t('listening_activity_cleared', 'Dinleme etkinliğin kaldırıldı.'); }
      else fail(t('listening_activity_failed', 'Dinleme etkinliği kaydedilemedi.'));
    } catch { fail(t('listening_activity_failed', 'Dinleme etkinliği kaydedilemedi.')); }
    finally { busy = false; }
  }
</script>

<div class="field-group" data-testid="listening-activity-control">
  <h3 class="field-label">{t('listening_activity_title', 'Dinleme etkinliği')}</h3>
  <p class="la-help">{t('listening_activity_help', 'Ne dinlediğini yazarak göster. Bridge müzik çalmaz ve hiçbir müzik servisine bağlanmaz; kimin göreceğini sen seçersin.')}</p>
  <label class="la-row">{t('listening_activity_track', 'Parça')}<input class="field-input" maxlength="64" bind:value={track} data-testid="listening-activity-track" /></label>
  <label class="la-row">{t('listening_activity_artist', 'Sanatçı (isteğe bağlı)')}<input class="field-input" maxlength="64" bind:value={artist} data-testid="listening-activity-artist" /></label>
  <label class="la-row">{t('game_activity_visibility', 'Kim görebilir')}
    <select class="field-select" bind:value={visibility} data-testid="listening-activity-visibility">
      <option value="everyone">{t('game_activity_vis_everyone', 'Arkadaşlarım ve ortak topluluklardakiler')}</option>
      <option value="friends">{t('game_activity_vis_friends', 'Yalnız arkadaşlarım')}</option>
      <option value="hidden">{t('game_activity_vis_hidden', 'Kimse')}</option>
    </select>
  </label>
  <div class="la-actions">
    <button type="button" class="btn btn--primary" disabled={busy || !track.trim()} onclick={() => void save()} data-testid="listening-activity-save">{t('game_activity_save', 'Kaydet')}</button>
    {#if active}<button type="button" class="btn btn--secondary" disabled={busy} onclick={() => void clear()} data-testid="listening-activity-clear">{t('game_activity_clear', 'Kaldır')}</button>{/if}
  </div>
  {#if message}<p class:field-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
</div>

<style>
  .la-help { margin: 4px 0 8px; font-size: calc(14px * var(--font-scale, 1)); opacity: .8; }
  .la-row { display: grid; gap: 4px; margin: 6px 0; font-size: calc(14px * var(--font-scale, 1)); }
  .la-actions { display: flex; gap: 8px; margin-top: 8px; }
</style>
