<!-- client/js/core/calendar/MyCalendarPanel.svelte — a person's own calendar across their communities (D10-11-05).
     What they said they go to or are interested in, or every event of the communities they are in, from
     GET /api/account/calendar (server/routes/myCalendar.ts), grouped by day in their own time. The same can be taken
     to another calendar app as one .ics file. Opened from the command palette; loaded only then. -->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { apiFetch } from '../api-fetch.ts';
  import { getAPI } from '../globals.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { focusTrap } from '../a11y/focusTrap.ts';
  import { localeTag, t } from '../i18n/reactive.svelte.ts';

  interface CalendarEvent {
    id: string; serverId: string; serverName: string; title: string; location: string | null;
    nextAt: string; endsAt: string | null; repeats: string | null; myRsvp: string | null;
  }

  let open = $state(false);
  let all = $state(false);
  let days = $state(31);
  let loading = $state(false);
  let error = $state('');
  let events = $state<CalendarEvent[]>([]);
  let full = $state(false);
  let reads = 0;

  const query = (): string => {
    const from = new Date();
    const until = new Date(from.getTime() + days * 86_400_000);
    return `from=${encodeURIComponent(from.toISOString())}&until=${encodeURIComponent(until.toISOString())}${all ? '&all=1' : ''}`;
  };

  async function load(): Promise<void> {
    const mine = ++reads;
    loading = true; error = '';
    try {
      const res = await apiFetch(`${getAPI()}/api/account/calendar?${query()}`, { method: 'GET', cache: 'no-store', redirect: 'error' });
      if (mine !== reads) return;
      if (!res.ok) { error = t('cal_failed'); events = []; return; }
      const body = (await res.json().catch(() => ({}))) as { events?: CalendarEvent[]; max?: number };
      if (mine !== reads) return;
      events = Array.isArray(body.events) ? body.events : [];
      full = typeof body.max === 'number' && events.length >= body.max;
    } catch { if (mine === reads) { error = t('cal_failed'); events = []; } }
    finally { if (mine === reads) loading = false; }
  }

  async function download(): Promise<void> {
    error = '';
    try {
      const res = await apiFetch(`${getAPI()}/api/account/calendar/ics?${query()}`, { method: 'GET', cache: 'no-store', redirect: 'error' });
      if (!res.ok) { error = t('cal_download_failed'); return; }
      const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/calendar' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'bridge-calendar.ics'; a.rel = 'noopener';
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch { error = t('cal_download_failed'); }
  }

  export function openMyCalendar(): void { open = true; void load(); }
  export function closeMyCalendar(): void { open = false; }

  const dayKey = (iso: string): string => { const d = new Date(iso); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  const groups = $derived.by(() => {
    const out: Array<{ key: string; label: string; items: CalendarEvent[] }> = [];
    for (const event of events) {
      const key = dayKey(event.nextAt);
      let group = out.find((g) => g.key === key);
      if (!group) {
        group = { key, label: new Date(event.nextAt).toLocaleDateString(localeTag(), { weekday: 'long', day: 'numeric', month: 'long' }), items: [] };
        out.push(group);
      }
      group.items.push(event);
    }
    return out;
  });
  const timeOf = (iso: string): string => new Date(iso).toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' });
  const answerOf = (rsvp: string | null): string => (rsvp === 'going' ? t('cal_going') : rsvp === 'interested' ? t('cal_interested') : '');
  const repeatOf = (freq: string | null): string => (freq === 'daily' ? t('cal_repeats_daily') : freq === 'weekly' ? t('cal_repeats_weekly')
    : freq === 'monthly' ? t('cal_repeats_monthly') : '');

  function onKey(event: KeyboardEvent): void { if (open && event.key === 'Escape') { event.stopPropagation(); closeMyCalendar(); } }

  onMount(() => {
    BridgeRegistry.register('openMyCalendar', openMyCalendar);
    BridgeRegistry.register('closeMyCalendar', closeMyCalendar);
  });
  onDestroy(() => {
    BridgeRegistry.unregister('openMyCalendar');
    BridgeRegistry.unregister('closeMyCalendar');
  });
</script>

{#if open}
<div class="cal-overlay" data-testid="my-calendar">
  <div class="cal" role="dialog" aria-modal="true" aria-labelledby="cal-title" use:focusTrap onkeydown={onKey} tabindex="-1">
    <header class="cal-head">
      <h2 id="cal-title">{t('cal_title')}</h2>
      <button type="button" class="btn btn-sm" onclick={closeMyCalendar} aria-label={t('close')}>✕</button>
    </header>
    <div class="cal-bar">
      <fieldset class="cal-which">
        <legend class="sr-only">{t('cal_which')}</legend>
        <label><input type="radio" name="cal-which" checked={!all} onchange={() => { all = false; void load(); }} /> {t('cal_mine')}</label>
        <label><input type="radio" name="cal-which" checked={all} onchange={() => { all = true; void load(); }} /> {t('cal_all')}</label>
      </fieldset>
      <label>{t('cal_range')}
        <select value={days} onchange={(e) => { days = Number((e.currentTarget as HTMLSelectElement).value); void load(); }}>
          <option value={7}>{t('cal_days', undefined, { n: 7 })}</option>
          <option value={31}>{t('cal_days', undefined, { n: 31 })}</option>
          <option value={92}>{t('cal_days', undefined, { n: 92 })}</option>
        </select>
      </label>
      <button type="button" class="btn btn-sm" onclick={download} disabled={loading}>{t('cal_download')}</button>
    </div>
    {#if error}<p class="cal-error" role="alert">{error}</p>{/if}
    {#if loading}<p class="cal-muted" aria-live="polite">{t('loading')}</p>
    {:else if !events.length && !error}<p class="cal-muted">{all ? t('cal_none_all') : t('cal_none_mine')}</p>
    {:else}
      {#each groups as group (group.key)}
        <section class="cal-day" aria-label={group.label}>
          <h3>{group.label}</h3>
          <ul>
            {#each group.items as event (event.id)}
              <li class="cal-event">
                <time datetime={event.nextAt}>{timeOf(event.nextAt)}</time>
                <div>
                  <strong>{event.title}</strong>
                  <span class="cal-muted">{[event.serverName, event.location].filter(Boolean).join(' · ')}</span>
                  {#if repeatOf(event.repeats) || answerOf(event.myRsvp)}
                    <span class="cal-muted">{[repeatOf(event.repeats), answerOf(event.myRsvp)].filter(Boolean).join(' · ')}</span>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
      {#if full}<p class="cal-muted">{t('cal_more')}</p>{/if}
    {/if}
    <p class="cal-muted cal-note">{t('cal_note')}</p>
  </div>
</div>
{/if}

<style>
  .cal-overlay { position: fixed; inset: 0; z-index: var(--z-modal, 300); display: grid; place-items: center; padding: var(--space-4, 16px); background: color-mix(in srgb, var(--bg-0) 70%, transparent); }
  .cal { width: min(640px, 100%); max-height: min(86vh, 900px); overflow: auto; background: var(--bg-2); color: var(--text-normal); border: 1px solid var(--border-strong); border-radius: var(--radius-lg, 12px); padding: var(--space-4, 16px); display: grid; gap: var(--space-3, 12px); }
  .cal-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .cal-head h2 { margin: 0; font-size: var(--text-lg, 18px); }
  .cal-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3, 12px); }
  .cal-which { display: flex; gap: var(--space-3, 12px); border: 0; padding: 0; margin: 0; }
  .cal-day h3 { margin: 0 0 6px; font-size: var(--text-md, 15px); }
  .cal-day ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .cal-event { display: grid; grid-template-columns: 4.5em 1fr; gap: 10px; padding: 8px 10px; border-radius: var(--radius-md, 8px); background: var(--bg-1); }
  .cal-event div { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
  .cal-event time { font-variant-numeric: tabular-nums; color: var(--text-muted); }
  .cal-muted { color: var(--text-muted); margin: 0; }
  .cal-error { color: var(--danger); margin: 0; }
  .cal-note { font-size: var(--text-sm, 13px); }
</style>
