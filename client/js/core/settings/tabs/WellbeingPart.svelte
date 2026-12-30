<script lang="ts">
  // client/js/core/settings/tabs/WellbeingPart.svelte — Settings > Notifications > Wellbeing (D10-23).
  // Priority contacts, the summary after a quiet time, local usage figures and break reminders. On this device only.
  import { onMount } from 'svelte';
  import { t, localeTag } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import {
    BREAK_CHOICES, MAX_PRIORITY, clearUsage, lastDays, loadPriority, loadWellbeing, savePriority, saveWellbeing,
    type WellbeingPrefs,
  } from '../../wellbeing/wellbeing-store.ts';

  interface Friend { id: string; name: string }
  interface Props { now?: () => number }
  let { now = () => Date.now() }: Props = $props();

  let prefs = $state<WellbeingPrefs>(loadWellbeing());
  let priority = $state<string[]>(loadPriority());
  let friends = $state<Friend[]>([]);
  let friendsNote = $state('');
  let days = $state<Array<{ day: string; minutes: number }>>([]);
  let said = $state('');

  const readDays = () => { days = lastDays(7, now()); };

  onMount(() => {
    readDays();
    void loadFriends();
  });

  async function loadFriends(): Promise<void> {
    try {
      const res = await apiFetch<Array<{ _id?: string; id?: string; displayName?: string; username?: string }>>('/api/friends');
      if (!res.ok) { friendsNote = t('wb_friends_unavailable', 'Arkadaş listene şu anda ulaşılamıyor.'); return; }
      const list = await res.typed();
      friends = (Array.isArray(list) ? list : [])
        .map((f) => ({ id: String(f._id ?? f.id ?? ''), name: String(f.displayName || f.username || '') }))
        .filter((f) => f.id && f.name);
      if (!friends.length) friendsNote = t('wb_no_friends', 'Öncelikli kişi seçmek için önce arkadaş ekle.');
    } catch {
      friendsNote = t('wb_friends_unavailable', 'Arkadaş listene şu anda ulaşılamıyor.');
    }
  }

  function keep(next: WellbeingPrefs): void {
    prefs = saveWellbeing(next);
    readDays();
  }

  async function togglePriority(id: string): Promise<void> {
    said = '';
    const next = priority.includes(id) ? priority.filter((x) => x !== id) : [...priority, id];
    if (next.length > MAX_PRIORITY) { said = t('wb_priority_full', 'En fazla 50 öncelikli kişi seçebilirsin.'); return; }
    priority = await savePriority(next);
  }

  function forgetUsage(): void {
    clearUsage();
    readDays();
    said = t('wb_usage_cleared', 'Kullanım bilgilerin bu cihazdan silindi.');
  }

  const total = $derived(days.reduce((sum, d) => sum + d.minutes, 0));
  const most = $derived(Math.max(60, ...days.map((d) => d.minutes)));
  const dayName = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(localeTag(), { weekday: 'short' });
  const hours = (minutes: number) => t('wb_hm', '{h} sa {m} dk', { h: Math.floor(minutes / 60), m: minutes % 60 });
</script>

<div class="settings-card" aria-labelledby="wellbeing-title" data-testid="wellbeing-card">
  <h3 id="wellbeing-title">{t('wb_title', 'Dijital denge')}</h3>
  <p class="field-note">{t('wb_desc', 'Yalnızca bu cihazda. Hiçbiri sunucuya gönderilmez.')}</p>

  <h4>{t('wb_priority', 'Öncelikli kişiler')}</h4>
  <p class="field-note">{t('wb_priority_desc', 'Rahatsız etmeyin ve sessiz saatlerde bile bu kişilerin direkt mesajları, bahsetmeleri ve aramaları sana ulaşır.')}</p>
  {#each friends as friend (friend.id)}
    <label class="check"><input type="checkbox" checked={priority.includes(friend.id)} onchange={() => togglePriority(friend.id)} /> {friend.name}</label>
  {/each}
  {#if friendsNote}<p class="field-note">{friendsNote}</p>{/if}

  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('wb_summaries', 'Sessiz zaman bitince özet')}</span>
      <span class="toggle-desc">{t('wb_summaries_desc', 'Rahatsız etmeyin ya da sessiz saatler bitince, bu arada kimden kaç mesaj, bahsetme ve arama geldiğini bir kez söyler.')}</span>
    </div>
    <button class="toggle-btn" class:on={prefs.summaries} type="button" role="switch" aria-checked={prefs.summaries}
      aria-label={t('wb_summaries', 'Sessiz zaman bitince özet')} onclick={() => keep({ ...prefs, summaries: !prefs.summaries })}><span class="toggle-knob"></span></button>
  </div>

  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('wb_usage', 'Kullanım bilgilerim')}</span>
      <span class="toggle-desc">{t('wb_usage_desc', 'Bridge önündeyken ve kullanırken her günün dakikalarını sayar. Kapatınca sayılanlar silinir.')}</span>
    </div>
    <button class="toggle-btn" class:on={prefs.usage} type="button" role="switch" aria-checked={prefs.usage}
      aria-label={t('wb_usage', 'Kullanım bilgilerim')} onclick={() => keep({ ...prefs, usage: !prefs.usage })}><span class="toggle-knob"></span></button>
  </div>
  {#if prefs.usage}
    <p class="field-note">{t('wb_usage_week', 'Son 7 gün: {total}', { total: hours(total) })}</p>
    <ul class="usage-days" aria-label={t('wb_usage_week_label', 'Son 7 günün kullanımı')}>
      {#each days as d (d.day)}
        <li><span class="usage-day">{dayName(d.day)}</span><span class="usage-bar" style:inline-size="{Math.round((d.minutes / most) * 100)}%"></span><span class="usage-min">{hours(d.minutes)}</span></li>
      {/each}
    </ul>
    <button type="button" class="secondary-btn" onclick={forgetUsage}>{t('wb_usage_clear', 'Kullanım bilgilerini sil')}</button>
  {/if}

  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('wb_breaks', 'Ara hatırlatması')}</span>
      <span class="toggle-desc">{t('wb_breaks_desc', 'Uzun süre aralıksız kullanınca bir kez hatırlatır. Görüşme sırasında beklenir.')}</span>
    </div>
    <button class="toggle-btn" class:on={prefs.breaks} type="button" role="switch" aria-checked={prefs.breaks}
      aria-label={t('wb_breaks', 'Ara hatırlatması')} onclick={() => keep({ ...prefs, breaks: !prefs.breaks })}><span class="toggle-knob"></span></button>
  </div>
  {#if prefs.breaks}
    <label class="check">{t('wb_break_after', 'Şu kadar dakikadan sonra')}
      <select value={String(prefs.breakMinutes)} onchange={(e) => keep({ ...prefs, breakMinutes: Number(e.currentTarget.value) })}>
        {#each BREAK_CHOICES as m (m)}<option value={String(m)}>{m}</option>{/each}
      </select>
    </label>
  {/if}
  {#if said}<p class="field-note" role="status">{said}</p>{/if}
</div>

<style>
  .settings-card { padding: 0 0 18px; margin-bottom: 18px; border-bottom: 1px solid var(--border-subtle); }
  .settings-card h3 { margin: 0 0 8px; font-size: var(--text-md); color: var(--text-primary); }
  .settings-card h4 { margin: 14px 0 4px; font-size: var(--text-base); color: var(--text-primary); }
  .check { display: flex; align-items: center; gap: 8px; padding: 4px 0; color: var(--text-primary); }
  .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 0; }
  .toggle-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .toggle-title { font-size: var(--text-base); font-weight: 600; color: var(--text-primary); }
  .toggle-desc, .field-note { font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted); margin: 4px 0 0; }
  .toggle-btn { position: relative; width: 44px; height: 24px; border: 0; border-radius: 999px; background: var(--bg-input); cursor: pointer; flex: 0 0 auto; }
  .toggle-btn.on { background: var(--brand); }
  .toggle-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: var(--text-on-solid); transition: transform var(--duration-fast) ease; }
  .toggle-btn.on .toggle-knob { transform: translateX(20px); }
  .secondary-btn { min-height: 34px; padding: 0 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm, 6px); background: var(--bg-3); color: var(--text-primary); cursor: pointer; }
  .usage-days { list-style: none; margin: 8px 0; padding: 0; display: grid; gap: 4px; }
  .usage-days li { display: grid; grid-template-columns: 4ch 1fr 9ch; align-items: center; gap: 8px; font-size: var(--text-sm); color: var(--text-secondary); }
  .usage-bar { block-size: 8px; border-radius: 4px; background: var(--brand); min-inline-size: 2px; }
  .usage-min { text-align: end; font-variant-numeric: tabular-nums; }
</style>
