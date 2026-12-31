<!-- client/js/core/world-room/WorldRoomEditor.svelte -->
<!--
  The room of a voice channel's world (D10-09-03, D10-09-09, D10-20-04): its colours and the things in the central
  square, for whoever may manage the channel. The square is drawn from above; a thing is put on it by choosing its kind
  and then a place, or moved with the fields of its row, which also serve a keyboard and a screen reader. The server
  checks the whole room when it is kept and shows it at once to everyone in that world.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { localeTag, t } from '../i18n/reactive.svelte.ts';
  import { focusTrap } from '../a11y/focusTrap.ts';
  import { apiFetch } from '../api-fetch.js';
  import { getAPI } from '../globals.js';
  import {
    FIXED, INSIDE, KIND_NAMES, MAX_ITEMS, NO_STEPS, SPAWNS, SQUARE, THEMES, footprint, kindName, problemOf, redo, refusalText,
    remember, roomOf, snap, themeName, undo, type Item, type Kind, type Room, type Steps, type Theme,
  } from './world-room.ts';

  let { channelId, channelName, onClose }: { channelId: string; channelName: string; onClose: () => void } = $props();

  let loading = $state(true);
  let saving = $state(false);
  let error = $state('');
  let said = $state('');
  let room = $state<Room>({ theme: 'classic', items: [], version: 0 });
  let may = $state(false);
  let chosen = $state<Kind>('bench');
  let selected = $state<number | null>(null);
  /** Every change to the room can be undone and redone until the editor closes; keeping it is a change too. */
  let steps = $state<Steps>(NO_STEPS);
  /** The earlier versions the server keeps, when asked for (D10-20-10). */
  type Earlier = { version: number; theme: Theme; items: number; savedAt: number };
  let versions = $state<Earlier[] | null>(null);

  /** Pixels per metre on the drawing. */
  const SCALE = 12;
  const SIDE = SQUARE * 2 * SCALE;
  const px = (v: number): number => (v + SQUARE) * SCALE;
  const url = (): string => `${getAPI()}/api/channels/${encodeURIComponent(channelId)}/world-room`;
  const problems = $derived(room.items.map((_, i) => problemOf(room.items, i)));

  async function load(): Promise<void> {
    loading = true; error = '';
    try {
      const res = await apiFetch(url());
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) { error = refusalText(body.code); return; }
      room = roomOf(body);
      may = (body.may as { change?: unknown } | undefined)?.change === true;
    } catch { error = refusalText(null); } finally { loading = false; }
  }
  onMount(() => { void load(); });

  function put(event: MouseEvent): void {
    if (!may || room.items.length >= MAX_ITEMS) return;
    const svg = event.currentTarget as SVGSVGElement;
    const box = svg.getBoundingClientRect();
    const x = snap((event.clientX - box.left) / box.width * SQUARE * 2 - SQUARE);
    const z = snap((event.clientY - box.top) / box.height * SQUARE * 2 - SQUARE);
    if (Math.abs(x) > INSIDE || Math.abs(z) > INSIDE) return;
    steps = remember(steps, room);
    room.items = [...room.items, { kind: chosen, x, z, turned: false }];
    selected = room.items.length - 1;
    said = '';
  }
  function change(index: number, part: Partial<Item>): void {
    steps = remember(steps, room);
    room.items = room.items.map((item, i) => (i === index ? { ...item, ...part } : item));
    said = '';
  }
  function remove(index: number): void {
    steps = remember(steps, room);
    room.items = room.items.filter((_, i) => i !== index);
    selected = null;
    said = '';
  }
  function retheme(theme: Theme): void {
    if (theme === room.theme) return;
    steps = remember(steps, room);
    room.theme = theme;
    said = '';
  }
  function step(way: 'back' | 'ahead'): void {
    if (!may) return;
    const moved = way === 'back' ? undo(steps, room) : redo(steps, room);
    if (!moved) return;
    steps = moved.steps;
    room = moved.room;
    selected = null;
    said = '';
  }
  const place = (value: string): number => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(-INSIDE, Math.min(INSIDE, snap(n))) : 0;
  };

  async function save(): Promise<void> {
    if (!may || saving) return;
    saving = true; error = ''; said = '';
    try {
      const res = await apiFetch(url(), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: room.theme, items: room.items, version: room.version }),
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (res.ok) { room = roomOf(body); said = t('wr_saved'); return; }
      error = refusalText(body.code);
      // Somebody else kept it first: their room is shown, and the steps of this one would undo theirs.
      if (res.status === 409 && body.current) { room = roomOf(body.current as Record<string, unknown>); steps = NO_STEPS; }
    } catch { error = refusalText(null); } finally { saving = false; }
  }

  async function showVersions(): Promise<void> {
    if (versions) { versions = null; return; }
    error = '';
    try {
      const res = await apiFetch(`${url()}/versions`);
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) { error = refusalText(body.code); return; }
      versions = Array.isArray(body.versions) ? body.versions as Earlier[] : [];
    } catch { error = refusalText(null); }
  }
  /** That version in the editor, as a step that can be undone; kept only when saved, as any change. */
  async function bringBack(version: number): Promise<void> {
    if (!may) return;
    error = '';
    try {
      const res = await apiFetch(`${url()}/versions/${version}`);
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) { error = refusalText(body.code); return; }
      const earlier = roomOf({ ...body, version: room.version });
      steps = remember(steps, room);
      room = earlier;
      selected = null;
      versions = null;
      said = t('wr_version_back');
    } catch { error = refusalText(null); }
  }
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);

  function onKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') { onClose(); return; }
    // In a field its own undo is the field's.
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) { e.preventDefault(); step('back'); } else if ((key === 'z' && e.shiftKey) || key === 'y') { e.preventDefault(); step('ahead'); }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="wr-overlay" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
  <div class="wr-card" role="dialog" aria-modal="true" aria-labelledby="wr-title" use:focusTrap data-testid="world-room">
    <header class="wr-header">
      <h2 id="wr-title">{t('wr_title', undefined, { channel: channelName })}</h2>
      <button type="button" class="wr-close" aria-label={t('close')} onclick={onClose}>✕</button>
    </header>
    {#if loading}
      <p class="wr-status" role="status">{t('loading')}</p>
    {:else if error && !room.version && !may}
      <p class="wr-error" role="alert">{error}</p>
    {:else}
      <div class="wr-body">
        <label class="wr-row">{t('wr_theme')}
          <select value={room.theme} disabled={!may} onchange={(e) => retheme((e.currentTarget as HTMLSelectElement).value as Theme)}>
            {#each THEMES as theme (theme)}<option value={theme}>{themeName(theme)}</option>{/each}
          </select>
        </label>
        {#if may}
          <fieldset class="wr-kinds">
            <legend>{t('wr_add_hint')}</legend>
            {#each KIND_NAMES as kind (kind)}
              <label><input type="radio" name="wr-kind" value={kind} bind:group={chosen} />{kindName(kind)}</label>
            {/each}
          </fieldset>
        {/if}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <svg class="wr-map wr-{room.theme}" viewBox="0 0 {SIDE} {SIDE}" role="img" aria-label={t('wr_map')} onclick={put}>
          <rect x={px(-INSIDE)} y={px(-INSIDE)} width={INSIDE * 2 * SCALE} height={INSIDE * 2 * SCALE} class="wr-inside" />
          {#each FIXED as b, i (i)}<rect x={px(b.minX)} y={px(b.minZ)} width={(b.maxX - b.minX) * SCALE} height={(b.maxZ - b.minZ) * SCALE} class="wr-fixed" />{/each}
          {#each SPAWNS as p, i (i)}<circle cx={px(p.x)} cy={px(p.z)} r={SCALE * 0.35} class="wr-spawn" />{/each}
          {#each room.items as item, i (i)}
            {@const b = footprint(item)}
            <rect x={px(b.minX)} y={px(b.minZ)} width={(b.maxX - b.minX) * SCALE} height={(b.maxZ - b.minZ) * SCALE}
              class="wr-item wr-{item.kind}" class:wr-bad={problems[i]} class:wr-selected={selected === i} />
          {/each}
        </svg>
        <p class="wr-legend"><span class="wr-key wr-fixed-key"></span>{t('wr_fixed')} <span class="wr-key wr-spawn-key"></span>{t('wr_spawn')}</p>
        <h3>{t('wr_items', undefined, { count: room.items.length, max: MAX_ITEMS })}</h3>
        <ol class="wr-list">
          {#each room.items as item, i (i)}
            <li class:wr-selected={selected === i}>
              <button type="button" class="wr-name" onclick={() => { selected = i; }}>{kindName(item.kind)}</button>
              <label>{t('wr_x')}<input type="number" step="0.5" min={-INSIDE} max={INSIDE} value={item.x} disabled={!may}
                onchange={(e) => change(i, { x: place((e.currentTarget as HTMLInputElement).value) })} /></label>
              <label>{t('wr_z')}<input type="number" step="0.5" min={-INSIDE} max={INSIDE} value={item.z} disabled={!may}
                onchange={(e) => change(i, { z: place((e.currentTarget as HTMLInputElement).value) })} /></label>
              {#if may}
                <button type="button" aria-pressed={item.turned} onclick={() => change(i, { turned: !item.turned })}>{t('wr_turn')}</button>
                <button type="button" onclick={() => remove(i)}>{t('wr_remove')}</button>
              {/if}
              {#if problems[i]}<small class="wr-problem">{refusalText(problems[i])}</small>{/if}
            </li>
          {/each}
        </ol>
      </div>
      {#if versions}
        <section class="wr-versions" aria-label={t('pg_versions')} data-testid="world-room-versions">
          {#if !versions.length}<p class="wr-status">{t('wr_no_versions')}</p>{/if}
          <ul>
            {#each versions as one (one.version)}
              <li>
                <span>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}
                  <small>{t('wr_version_items', undefined, { theme: themeName(one.theme), count: one.items })}</small></span>
                <button type="button" class="btn" onclick={() => void bringBack(one.version)}>{t('pg_bring_back')}</button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {#if error}<p class="wr-error" role="alert">{error}</p>{/if}
      {#if said}<p class="wr-said" role="status">{said}</p>{/if}
      <footer class="wr-footer">
        <button type="button" class="btn" onclick={onClose}>{t('close')}</button>
        {#if may}
          <button type="button" class="btn" aria-expanded={!!versions} onclick={() => void showVersions()}>{t('pg_versions')}</button>
          <button type="button" class="btn" disabled={!steps.back.length} aria-keyshortcuts="Control+Z Meta+Z" onclick={() => step('back')}>{t('wr_undo')}</button>
          <button type="button" class="btn" disabled={!steps.ahead.length} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onclick={() => step('ahead')}>{t('wr_redo')}</button>
          <button type="button" class="btn btn-primary" disabled={saving || problems.some(Boolean)} onclick={() => void save()}>
            {saving ? t('ui_saving') : t('save')}
          </button>
        {/if}
      </footer>
    {/if}
  </div>
</div>

<style>
  .wr-overlay {
    position: fixed; inset: 0; z-index: var(--layer-modal);
    display: flex; align-items: center; justify-content: center; padding: var(--space-4);
    background: color-mix(in srgb, var(--bg-0) 82%, transparent); backdrop-filter: blur(6px);
  }
  .wr-card {
    width: min(560px, 100%); max-height: 100%; display: flex; flex-direction: column;
    background: var(--surface-content); border: 1px solid var(--border); border-radius: var(--radius-modal); box-shadow: var(--shadow-lg);
  }
  .wr-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-4); border-bottom: 1px solid var(--border); }
  .wr-header h2 { margin: 0; font-size: var(--text-lg); overflow-wrap: anywhere; }
  .wr-close { width: 32px; height: 32px; flex: none; cursor: pointer; color: var(--text-2); background: transparent; border: 1px solid var(--border); border-radius: var(--radius-pill); }
  .wr-body { display: flex; flex-direction: column; gap: var(--space-3); padding: var(--space-4); overflow: auto; }
  .wr-status { padding: var(--space-6) var(--space-4); color: var(--text-muted); text-align: center; }
  .wr-row { display: flex; align-items: center; gap: var(--space-2); }
  .wr-kinds { display: flex; flex-wrap: wrap; gap: 6px 12px; margin: 0; padding: 0; border: 0; }
  .wr-kinds legend { margin-bottom: 6px; font-size: var(--text-sm); color: var(--text-2); }
  .wr-kinds label { display: flex; align-items: center; gap: 4px; min-height: 32px; cursor: pointer; }
  .wr-map { width: 100%; aspect-ratio: 1; border-radius: var(--radius-md, 8px); cursor: crosshair; background: var(--world-classic); }
  .wr-night { background: var(--world-night); } .wr-garden { background: var(--world-garden); } .wr-festival { background: var(--world-festival); } .wr-winter { background: var(--world-winter); }
  .wr-inside { fill: none; stroke: color-mix(in srgb, var(--text-primary) 35%, transparent); stroke-dasharray: 6 6; }
  .wr-fixed { fill: color-mix(in srgb, var(--text-primary) 40%, transparent); }
  .wr-spawn { fill: color-mix(in srgb, var(--accent, #4fd1c5) 70%, transparent); }
  .wr-item { fill: var(--world-wood); stroke: var(--world-wood-edge); }
  .wr-rug { fill: var(--world-rug); } .wr-flowers { fill: var(--world-flowers); } .wr-tree, .wr-plant { fill: var(--world-leaf); } .wr-lamp { fill: var(--world-lamp); }
  .wr-item.wr-bad { stroke: var(--danger); stroke-width: 3; }
  .wr-item.wr-selected { stroke: var(--focus-ring); stroke-width: 3; }
  .wr-legend { margin: 0; font-size: var(--text-xs, var(--text-sm)); color: var(--text-muted); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .wr-key { display: inline-block; width: 12px; height: 12px; border-radius: 3px; }
  .wr-fixed-key { background: color-mix(in srgb, var(--text-primary) 40%, transparent); }
  .wr-spawn-key { background: color-mix(in srgb, var(--accent, #4fd1c5) 70%, transparent); border-radius: 50%; }
  h3 { margin: 0; font-size: var(--text-sm); }
  .wr-versions { padding: 0 var(--space-4); max-height: 30vh; overflow: auto; }
  .wr-versions ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .wr-versions li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
  .wr-versions small { display: block; color: var(--text-muted); }
  .wr-list { margin: 0; padding-left: 1.25rem; display: flex; flex-direction: column; gap: 6px; }
  .wr-list li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .wr-list li.wr-selected .wr-name { font-weight: 600; }
  .wr-list input { width: 5rem; margin-left: 4px; }
  .wr-name { background: none; border: 0; color: var(--text-primary); cursor: pointer; padding: 0; }
  .wr-problem, .wr-error { color: var(--danger); }
  .wr-error, .wr-said { margin: 0 var(--space-4) var(--space-2); font-size: var(--text-sm); }
  .wr-said { color: var(--text-2); }
  .wr-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); padding: var(--space-4); border-top: 1px solid var(--border); }
  .wr-close:focus-visible, .wr-name:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  @media (max-width: 700px) {
    .wr-overlay { padding: 0; align-items: flex-end; }
    .wr-card { width: 100%; border-radius: var(--radius-modal) var(--radius-modal) 0 0; }
    .wr-footer { padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom)); }
    .wr-footer button, .wr-kinds label { min-height: 44px; }
  }
</style>
