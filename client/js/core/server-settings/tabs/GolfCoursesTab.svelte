<!-- client/js/core/server-settings/tabs/GolfCoursesTab.svelte — Mini Golf courses a community draws (D10-10-20, D10-20-02).
     Every member sees the courses, which the host of a round chooses from; whoever may manage the community draws them
     (server/routes/gameCourses.ts). A hole is drawn from above: the tee and the cup are put with a click, a wall or a
     slope is drawn by dragging from one corner to the other, and every part has fields of its own, which also serve a
     keyboard and a screen reader. The editor reads a hole as the server does and names the first thing in the way; every
     change can be undone and redone, and earlier versions can be brought back. -->
<script lang="ts">
  import ParkourCourses from './ParkourCourses.svelte';
  import KartTracks from './KartTracks.svelte';
  import LastOneFloors from './LastOneFloors.svelte';
  import HideSeekMazes from './HideSeekMazes.svelte';
  import FootballPitches from './FootballPitches.svelte';
  import DodgeballCourts from './DodgeballCourts.svelte';
  import { onMount } from 'svelte';
  import { apiFetch } from '../../api-fetch.ts';
  import { getAPI } from '../../globals.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { localeTag, t } from '../../i18n/reactive.svelte.ts';
  import { isStillCurrentServer, type ServerSettingsStore } from '../stores/serverSettingsStore.ts';
  import {
    COURSE_LIMITS, NO_STEPS, boxBetween, copyCourse, draftOf, newCourse, newHole, playable, problemOf, problemText, redo,
    refusalText, remember, snap, undo, type CourseRow, type Draft, type DraftHole, type Spot, type Steps,
  } from '../../golf-course/golf-course.ts';

  let { store }: { store: ServerSettingsStore } = $props();

  type Tool = 'tee' | 'cup' | 'wall' | 'slope';
  type Answer = { status: number; body: Record<string, unknown> };
  type Earlier = { version: number; name: string; holes: number; savedAt: number };

  const serverId = $derived(String(store.serverId || ''));
  /** Whose courses are shown: Mini Golf's here, or those of another game in its own editor. */
  let game = $state<'golf' | 'parkour' | 'kart' | 'lastone' | 'hideseek' | 'football' | 'dodgeball'>('golf');
  let otherDrawing = $state(false);
  let courses = $state<CourseRow[]>([]);
  let may = $state(false);
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let said = $state('');
  /** The course being drawn: its id and version on the server (none while it is new). */
  let editing = $state<{ id: string | null; version: number; course: Draft } | null>(null);
  let hole = $state(0);
  let tool = $state<Tool>('wall');
  let steps = $state<Steps>(NO_STEPS);
  let versions = $state<Earlier[] | null>(null);
  /** The corner a wall or a slope is being drawn from. */
  let from = $state<Spot | null>(null);
  let to = $state<Spot | null>(null);

  const shown = $derived(editing ? editing.course.holes[Math.min(hole, editing.course.holes.length - 1)] ?? null : null);
  const problems = $derived(editing ? editing.course.holes.map(problemOf) : []);
  const nameMissing = $derived(!!editing && (!editing.course.name.trim() || editing.course.name.length > COURSE_LIMITS.name));
  const ready = $derived(!!editing && !nameMissing && problems.every((p) => p === null) && playable(editing.course));
  /** Pixels per unit, so that the longer side of a hole fills the drawing. */
  const VIEW = 480;
  const scale = $derived(shown ? VIEW / Math.max(shown.w, shown.d) : 1);

  async function ask(method: string, path: string, body?: object): Promise<Answer> {
    try {
      const res = await apiFetch(`${getAPI()}/api/servers/${encodeURIComponent(serverId)}/game-courses${path}`, body
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error' } : { method, redirect: 'error' });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;

  async function load(): Promise<void> {
    if (!serverId || !isStillCurrentServer(serverId)) { loading = false; return; }
    const a = await ask('GET', '');
    loading = false;
    if (!ok(a)) { error = refusalText(a.status, a.body.code); return; }
    courses = Array.isArray(a.body.courses) ? a.body.courses as CourseRow[] : [];
    may = (a.body.may as { change?: unknown } | undefined)?.change === true;
  }
  onMount(() => { void load(); });

  function begin(id: string | null, version: number, course: Draft): void {
    editing = { id, version, course };
    hole = 0; steps = NO_STEPS; versions = null; from = null; to = null; error = ''; said = '';
  }
  async function open(row: CourseRow): Promise<void> {
    error = ''; said = '';
    const a = await ask('GET', `/${encodeURIComponent(row.id)}`);
    if (!ok(a)) { error = refusalText(a.status, a.body.code); return; }
    begin(row.id, Number(a.body.version) || row.version, draftOf(a.body));
  }

  /** Every change goes through here, so that it can be undone. */
  function change(apply: (course: Draft) => void): void {
    if (!editing || !may) return;
    steps = remember(steps, editing.course);
    const next = copyCourse(editing.course);
    apply(next);
    editing.course = next;
    said = '';
  }
  const changeHole = (apply: (h: DraftHole) => void): void => change((c) => { const h = c.holes[hole]; if (h) apply(h); });
  function step(way: 'back' | 'ahead'): void {
    if (!editing || !may) return;
    const moved = way === 'back' ? undo(steps, editing.course) : redo(steps, editing.course);
    if (!moved) return;
    steps = moved.steps;
    editing.course = moved.course;
    hole = Math.min(hole, moved.course.holes.length - 1);
    said = '';
  }

  const number = (value: string, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const field = (e: Event): string => (e.currentTarget as HTMLInputElement).value;
  const label = (k: 'x' | 'z' | 'w' | 'd' | 'ax' | 'az'): string => {
    switch (k) {
      case 'x': return t('gc_x');
      case 'z': return t('gc_z');
      case 'w': return t('gc_w');
      case 'd': return t('gc_d');
      case 'ax': return t('gc_ax');
      default: return t('gc_az');
    }
  };

  function addHole(): void {
    if (!editing || editing.course.holes.length >= COURSE_LIMITS.holes) return;
    const n = editing.course.holes.length + 1;
    change((c) => { c.holes.push(newHole(n)); });
    hole = n - 1;
  }
  function removeHole(i: number): void {
    if (!editing || editing.course.holes.length <= 1) return;
    change((c) => { c.holes.splice(i, 1); });
    hole = Math.min(hole, (editing?.course.holes.length ?? 1) - 1);
  }
  function moveHole(i: number, by: -1 | 1): void {
    const j = i + by;
    if (!editing || j < 0 || j >= editing.course.holes.length) return;
    change((c) => { const [h] = c.holes.splice(i, 1); if (h) c.holes.splice(j, 0, h); });
    hole = j;
  }

  /** Where on the hole a pointer is, on the quarter grid. */
  function spotOf(e: PointerEvent): Spot | null {
    if (!shown) return null;
    const svg = (e.currentTarget as SVGSVGElement);
    const box = svg.getBoundingClientRect();
    const w = shown.w * scale, d = shown.d * scale;
    const x = (e.clientX - box.left) / box.width * w / scale;
    const z = (e.clientY - box.top) / box.height * d / scale;
    return { x: snap(Math.max(0, Math.min(shown.w, x))), z: snap(Math.max(0, Math.min(shown.d, z))) };
  }
  function down(e: PointerEvent): void {
    if (!may || !shown) return;
    const at = spotOf(e);
    if (!at) return;
    if (tool === 'tee' || tool === 'cup') { changeHole((h) => { h[tool as 'tee' | 'cup'] = at; }); return; }
    from = at; to = at;
    (e.currentTarget as SVGSVGElement).setPointerCapture?.(e.pointerId);
  }
  function moveTo(e: PointerEvent): void { if (from) to = spotOf(e); }
  function up(): void {
    if (!from || !to || !shown) { from = null; to = null; return; }
    const box = boxBetween(from, to, shown);
    from = null; to = null;
    if (!box) return;
    if (tool === 'wall' && shown.walls.length < COURSE_LIMITS.walls) changeHole((h) => { h.walls.push(box); });
    if (tool === 'slope' && shown.slopes.length < COURSE_LIMITS.slopes) changeHole((h) => { h.slopes.push({ ...box, ax: 0, az: 1 }); });
  }
  const drawing = $derived(from && to && shown ? boxBetween(from, to, shown) : null);

  async function save(): Promise<void> {
    if (!editing || !may || busy || !ready) return;
    busy = true; error = ''; said = '';
    const { id, version, course } = editing;
    const a = id === null
      ? await ask('POST', '', { name: course.name, holes: course.holes })
      : await ask('PUT', `/${encodeURIComponent(id)}`, { name: course.name, holes: course.holes, version });
    busy = false;
    if (ok(a)) {
      editing = { id: String(a.body.id), version: Number(a.body.version), course: draftOf(a.body) };
      said = t('gc_saved');
      await load();
      return;
    }
    error = refusalText(a.status, a.body.code);
    // Somebody else kept it first: theirs is shown, and the steps of this one would undo theirs.
    if (a.status === 409 && a.body.current && typeof a.body.current === 'object') {
      const current = a.body.current as Record<string, unknown>;
      editing = { id, version: Number(current.version), course: draftOf(current) };
      steps = NO_STEPS;
      hole = 0;
    }
  }

  async function remove(row: CourseRow): Promise<void> {
    if (busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    busy = true;
    const a = await ask('DELETE', `/${encodeURIComponent(row.id)}`);
    busy = false;
    if (!ok(a)) { error = refusalText(a.status, a.body.code); return; }
    if (editing?.id === row.id) editing = null;
    await load();
  }

  async function showVersions(): Promise<void> {
    if (!editing?.id) return;
    if (versions) { versions = null; return; }
    const a = await ask('GET', `/${encodeURIComponent(editing.id)}/versions`);
    if (!ok(a)) { error = refusalText(a.status, a.body.code); return; }
    versions = Array.isArray(a.body.versions) ? a.body.versions as Earlier[] : [];
  }
  /** That version in the editor, as a step that can be undone; kept only when saved, as any change. */
  async function bringBack(version: number): Promise<void> {
    if (!editing?.id || !may) return;
    const a = await ask('GET', `/${encodeURIComponent(editing.id)}/versions/${version}`);
    if (!ok(a)) { error = refusalText(a.status, a.body.code); return; }
    const earlier = draftOf(a.body);
    change((c) => { c.name = earlier.name; c.holes = earlier.holes; });
    hole = 0; versions = null;
    said = t('gc_version_back');
  }
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);

  function onKeydown(e: KeyboardEvent): void {
    if (!editing) return;
    // In a field its own undo is the field's.
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) { e.preventDefault(); step('back'); } else if ((key === 'z' && e.shiftKey) || key === 'y') { e.preventDefault(); step('ahead'); }
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#if !editing}
  <div class="gc-head">
    {#each [['golf', 'Mini Golf'], ['parkour', 'Parkour Party'], ['kart', 'Mini Kart Racing'], ['lastone', 'Last One Standing'], ['hideseek', 'Hide & Seek 3D'], ['football', 'Mini Football'], ['dodgeball', 'Dodgeball Arena']] as const as [which, name] (which)}
      <button type="button" class="btn" disabled={busy || (otherDrawing && game !== which)} aria-pressed={game === which}
        onclick={() => { game = which; }}>{name}</button>
    {/each}
  </div>
{/if}
{#if game === 'parkour'}
  {#key serverId}
    <ParkourCourses {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else if game === 'kart'}
  {#key serverId}
    <KartTracks {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else if game === 'lastone'}
  {#key serverId}
    <LastOneFloors {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else if game === 'hideseek'}
  {#key serverId}
    <HideSeekMazes {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else if game === 'football'}
  {#key serverId}
    <FootballPitches {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else if game === 'dodgeball'}
  {#key serverId}
    <DodgeballCourts {ask} {serverId} bind:drawing={otherDrawing} />
  {/key}
{:else}
<section class="gc" data-testid="golf-courses">
  <header class="gc-head">
    <div>
      <h3>{t('gc_title')}</h3>
      <p class="gc-hint">{may ? t('gc_hint_manage') : t('gc_hint_member')}</p>
    </div>
    {#if may && !editing}
      <button type="button" class="btn btn-primary" disabled={courses.length >= 25} onclick={() => begin(null, 0, newCourse())}>{t('gc_new')}</button>
    {/if}
  </header>

  {#if loading}
    <p class="gc-status" role="status">{t('loading')}</p>
  {:else if !editing}
    {#if !courses.length}
      <p class="gc-status">{t('gc_none')}</p>
    {:else}
      <ul class="gc-list">
        {#each courses as row (row.id)}
          <li>
            <span><strong>{row.name}</strong> <small>{t('gc_row', undefined, { holes: row.holes, par: row.pars })}</small></span>
            <span class="gc-actions">
              <button type="button" class="btn" onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
              {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="gc-editor">
      <label class="gc-row">{t('gc_name')}
        <input type="text" maxlength={COURSE_LIMITS.name} value={editing.course.name} disabled={!may}
          aria-invalid={nameMissing} onchange={(e) => change((c) => { c.name = field(e); })} />
      </label>
      <div class="gc-holes" role="tablist" aria-label={t('gc_holes')}>
        {#each editing.course.holes as _hole, i (i)}
          <button type="button" role="tab" aria-selected={hole === i} class:gc-bad={problems[i]} onclick={() => { hole = i; }}>
            {t('gc_hole_n', undefined, { n: i + 1 })}{problems[i] ? ' !' : ''}
          </button>
        {/each}
        {#if may && editing.course.holes.length < COURSE_LIMITS.holes}
          <button type="button" class="btn" onclick={addHole}>{t('gc_add_hole')}</button>
        {/if}
      </div>

      {#if shown}
        <div class="gc-fields">
          <label>{t('gc_hole_name')}<input type="text" maxlength={COURSE_LIMITS.name} value={shown.name} disabled={!may}
            onchange={(e) => changeHole((h) => { h.name = field(e); })} /></label>
          <label>{t('gc_width')}<input type="number" step="0.5" min={COURSE_LIMITS.minSide} max={COURSE_LIMITS.maxSide} value={shown.w} disabled={!may}
            onchange={(e) => changeHole((h) => { h.w = number(field(e), h.w); })} /></label>
          <label>{t('gc_depth')}<input type="number" step="0.5" min={COURSE_LIMITS.minSide} max={COURSE_LIMITS.maxSide} value={shown.d} disabled={!may}
            onchange={(e) => changeHole((h) => { h.d = number(field(e), h.d); })} /></label>
          <label>{t('gc_par')}<input type="number" step="1" min={COURSE_LIMITS.minPar} max={COURSE_LIMITS.maxPar} value={shown.par} disabled={!may}
            onchange={(e) => changeHole((h) => { h.par = number(field(e), h.par); })} /></label>
          {#if may}
            <span class="gc-actions">
              <button type="button" class="btn" disabled={hole === 0} onclick={() => moveHole(hole, -1)}>{t('gc_earlier')}</button>
              <button type="button" class="btn" disabled={hole >= editing.course.holes.length - 1} onclick={() => moveHole(hole, 1)}>{t('gc_later')}</button>
              <button type="button" class="btn" disabled={editing.course.holes.length <= 1} onclick={() => removeHole(hole)}>{t('gc_remove_hole')}</button>
            </span>
          {/if}
        </div>

        {#if may}
          <fieldset class="gc-tools">
            <legend>{t('gc_tool_hint')}</legend>
            <label><input type="radio" name="gc-tool" value="wall" bind:group={tool} />{t('gc_tool_wall')}</label>
            <label><input type="radio" name="gc-tool" value="slope" bind:group={tool} />{t('gc_tool_slope')}</label>
            <label><input type="radio" name="gc-tool" value="tee" bind:group={tool} />{t('gc_tool_tee')}</label>
            <label><input type="radio" name="gc-tool" value="cup" bind:group={tool} />{t('gc_tool_cup')}</label>
          </fieldset>
        {/if}

        <svg class="gc-map" viewBox="0 0 {shown.w * scale} {shown.d * scale}" role="img" aria-label={t('gc_map', undefined, { name: shown.name })}
          onpointerdown={down} onpointermove={moveTo} onpointerup={up} onpointercancel={() => { from = null; to = null; }}>
          <rect x="0" y="0" width={shown.w * scale} height={shown.d * scale} class="gc-green" />
          {#each shown.slopes as s, i (i)}
            <rect x={s.x * scale} y={s.z * scale} width={s.w * scale} height={s.d * scale} class="gc-slope" />
            <line x1={(s.x + s.w / 2) * scale} y1={(s.z + s.d / 2) * scale} x2={(s.x + s.w / 2 + s.ax / 2) * scale} y2={(s.z + s.d / 2 + s.az / 2) * scale} class="gc-pull" />
          {/each}
          {#each shown.walls as b, i (i)}
            <rect x={b.x * scale} y={b.z * scale} width={b.w * scale} height={b.d * scale} class="gc-wall" />
          {/each}
          {#if drawing}
            <rect x={drawing.x * scale} y={drawing.z * scale} width={drawing.w * scale} height={drawing.d * scale} class="gc-drawing" />
          {/if}
          <circle cx={shown.tee.x * scale} cy={shown.tee.z * scale} r={0.35 * scale} class="gc-tee" />
          <circle cx={shown.cup.x * scale} cy={shown.cup.z * scale} r={0.42 * scale} class="gc-cup" />
        </svg>
        <p class="gc-legend"><span class="gc-key gc-tee-key"></span>{t('gc_tool_tee')} <span class="gc-key gc-cup-key"></span>{t('gc_tool_cup')}
          <span class="gc-key gc-wall-key"></span>{t('gc_tool_wall')} <span class="gc-key gc-slope-key"></span>{t('gc_tool_slope')}</p>
        {#if problems[hole]}<p class="gc-problem" role="status">{problemText(problems[hole]!)}</p>{/if}

        <div class="gc-spots">
          {#each ['tee', 'cup'] as const as which (which)}
            <span>{which === 'tee' ? t('gc_tool_tee') : t('gc_tool_cup')}
              <label>{t('gc_x')}<input type="number" step="0.25" min="0" max={shown.w} value={shown[which].x} disabled={!may}
                onchange={(e) => changeHole((h) => { h[which] = { ...h[which], x: snap(number(field(e), h[which].x)) }; })} /></label>
              <label>{t('gc_z')}<input type="number" step="0.25" min="0" max={shown.d} value={shown[which].z} disabled={!may}
                onchange={(e) => changeHole((h) => { h[which] = { ...h[which], z: snap(number(field(e), h[which].z)) }; })} /></label>
            </span>
          {/each}
        </div>

        <h4>{t('gc_walls', undefined, { count: shown.walls.length, max: COURSE_LIMITS.walls })}</h4>
        <ol class="gc-parts">
          {#each shown.walls as b, i (i)}
            <li>
              {#each ['x', 'z', 'w', 'd'] as const as k (k)}
                <label>{label(k)}<input type="number" step="0.25" value={b[k]} disabled={!may}
                  onchange={(e) => changeHole((h) => { const one = h.walls[i]; if (one) one[k] = snap(number(field(e), one[k])); })} /></label>
              {/each}
              {#if may}<button type="button" class="btn" onclick={() => changeHole((h) => { h.walls.splice(i, 1); })}>{t('gc_remove')}</button>{/if}
            </li>
          {/each}
        </ol>
        <h4>{t('gc_slopes', undefined, { count: shown.slopes.length, max: COURSE_LIMITS.slopes })}</h4>
        <ol class="gc-parts">
          {#each shown.slopes as s, i (i)}
            <li>
              {#each ['x', 'z', 'w', 'd'] as const as k (k)}
                <label>{label(k)}<input type="number" step="0.25" value={s[k]} disabled={!may}
                  onchange={(e) => changeHole((h) => { const one = h.slopes[i]; if (one) one[k] = snap(number(field(e), one[k])); })} /></label>
              {/each}
              {#each ['ax', 'az'] as const as k (k)}
                <label>{label(k)}<input type="number" step="0.1" min={-COURSE_LIMITS.maxPull} max={COURSE_LIMITS.maxPull} value={s[k]} disabled={!may}
                  onchange={(e) => changeHole((h) => { const one = h.slopes[i]; if (one) one[k] = number(field(e), one[k]); })} /></label>
              {/each}
              {#if may}<button type="button" class="btn" onclick={() => changeHole((h) => { h.slopes.splice(i, 1); })}>{t('gc_remove')}</button>{/if}
            </li>
          {/each}
        </ol>
      {/if}

      {#if versions}
        <section class="gc-versions" aria-label={t('pg_versions')} data-testid="golf-course-versions">
          {#if !versions.length}<p class="gc-status">{t('gc_no_versions')}</p>{/if}
          <ul>
            {#each versions as one (one.version)}
              <li>
                <span>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}
                  <small>{t('gc_version_row', undefined, { name: one.name, holes: one.holes })}</small></span>
                {#if may}<button type="button" class="btn" onclick={() => void bringBack(one.version)}>{t('pg_bring_back')}</button>{/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  {/if}

  {#if error}<p class="gc-error" role="alert">{error}</p>{/if}
  {#if said}<p class="gc-said" role="status">{said}</p>{/if}

  {#if editing}
    <footer class="gc-footer">
      <button type="button" class="btn" onclick={() => { editing = null; error = ''; said = ''; }}>{t('close')}</button>
      {#if editing.id}<button type="button" class="btn" aria-expanded={!!versions} onclick={() => void showVersions()}>{t('pg_versions')}</button>{/if}
      {#if may}
        <button type="button" class="btn" disabled={!steps.back.length} aria-keyshortcuts="Control+Z Meta+Z" onclick={() => step('back')}>{t('wr_undo')}</button>
        <button type="button" class="btn" disabled={!steps.ahead.length} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onclick={() => step('ahead')}>{t('wr_redo')}</button>
        <button type="button" class="btn btn-primary" disabled={busy || !ready} onclick={() => void save()}>{busy ? t('ui_saving') : t('save')}</button>
      {/if}
    </footer>
  {/if}
</section>
{/if}

<style>
  .gc { display: flex; flex-direction: column; gap: var(--space-3); }
  .gc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); flex-wrap: wrap; }
  .gc-head h3 { margin: 0; }
  .gc-hint { margin: 4px 0 0; color: var(--text-muted); font-size: var(--text-sm); }
  .gc-status { color: var(--text-muted); }
  .gc-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .gc-list li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap;
    padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md, 8px); }
  .gc-list small { color: var(--text-muted); }
  .gc-actions { display: inline-flex; gap: 6px; flex-wrap: wrap; }
  .gc-editor { display: flex; flex-direction: column; gap: var(--space-3); }
  .gc-row, .gc-fields label, .gc-spots label, .gc-parts label { display: inline-flex; align-items: center; gap: 4px; }
  .gc-row input[type="text"] { flex: 1; }
  .gc-holes { display: flex; flex-wrap: wrap; gap: 6px; }
  .gc-holes [role="tab"] { cursor: pointer; padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: transparent; color: var(--text-primary); }
  .gc-holes [role="tab"][aria-selected="true"] { background: var(--surface-hover, color-mix(in srgb, var(--text-primary) 10%, transparent)); font-weight: 600; }
  .gc-holes .gc-bad { border-color: var(--danger); }
  .gc-fields, .gc-spots { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
  .gc-fields input[type="number"], .gc-spots input, .gc-parts input { width: 4.5rem; }
  .gc-tools { display: flex; flex-wrap: wrap; gap: 6px 12px; margin: 0; padding: 0; border: 0; }
  .gc-tools legend { margin-bottom: 6px; font-size: var(--text-sm); color: var(--text-2); }
  .gc-tools label { display: flex; align-items: center; gap: 4px; min-height: 32px; cursor: pointer; }
  .gc-map { width: 100%; max-height: 60vh; border-radius: var(--radius-md, 8px); cursor: crosshair; touch-action: none; }
  .gc-green { fill: var(--world-garden, #3a9e4d); }
  .gc-slope { fill: color-mix(in srgb, var(--world-leaf, #4caf50) 70%, white); }
  .gc-pull { stroke: var(--text-primary); stroke-width: 2; }
  .gc-wall { fill: var(--world-wood, #8a5a33); stroke: var(--world-wood-edge, #5c3a1e); }
  .gc-drawing { fill: none; stroke: var(--focus-ring); stroke-width: 2; stroke-dasharray: 6 4; }
  .gc-tee { fill: white; stroke: var(--text-primary); }
  .gc-cup { fill: black; stroke: var(--danger); stroke-width: 2; }
  .gc-legend { margin: 0; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: var(--text-sm); color: var(--text-muted); }
  .gc-key { display: inline-block; width: 12px; height: 12px; border-radius: 3px; }
  .gc-tee-key { background: white; border: 1px solid var(--text-primary); border-radius: 50%; }
  .gc-cup-key { background: black; border-radius: 50%; }
  .gc-wall-key { background: var(--world-wood, #8a5a33); }
  .gc-slope-key { background: color-mix(in srgb, var(--world-leaf, #4caf50) 70%, white); }
  h4 { margin: 0; font-size: var(--text-sm); }
  .gc-parts { margin: 0; padding-left: 1.25rem; display: flex; flex-direction: column; gap: 6px; }
  .gc-parts li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  .gc-versions ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .gc-versions li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
  .gc-versions small { display: block; color: var(--text-muted); }
  .gc-problem, .gc-error { color: var(--danger); margin: 0; font-size: var(--text-sm); }
  .gc-said { color: var(--text-2); margin: 0; font-size: var(--text-sm); }
  .gc-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); padding-top: var(--space-3); border-top: 1px solid var(--border); }
  .gc-holes [role="tab"]:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  @media (max-width: 700px) { .gc-footer button, .gc-tools label { min-height: 44px; } }
</style>
