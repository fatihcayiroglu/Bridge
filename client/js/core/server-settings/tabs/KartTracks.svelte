<!-- client/js/core/server-settings/tabs/KartTracks.svelte — Mini Kart Racing tracks a community builds (D10-20-02).
     A track is the corners of a closed centre line, drawn from above and set by fields for a keyboard and a screen
     reader. The editor reads it with the game's own reader and names the first thing in the way, as the server would
     refuse it; every change can be undone and redone, and earlier versions are the server's. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { refusalText, STEPS_KEPT } from '../../golf-course/golf-course.ts';
  import { isStillCurrentServer } from '../stores/serverSettingsStore.ts';
  import { TRACK, TRACK_HALF_WIDTH, TRACK_LIMITS as L, parseKartTrack, trackProblem } from '../../../../staging/bridge-core/activities/games/kart.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  type Corner = { x: number; z: number };
  type Draft = { name: string; points: Corner[] };
  type Row = { id: string; name: string; version: number; points?: number; lap?: number };
  let { ask, serverId, drawing = $bindable(false) }: {
    ask: (method: string, path: string, body?: object) => Promise<Answer>;
    serverId: string;
    drawing: boolean;
  } = $props();

  let rows = $state<Row[]>([]);
  let may = $state(false);
  let busy = $state(false);
  let error = $state('');
  let saved = $state(false);
  let id = $state('');
  let version = $state(0);
  let selected = $state(0);
  let draft = $state<Draft>({ name: '', points: [] });
  let back = $state<Draft[]>([]);
  let ahead = $state<Draft[]>([]);
  const corner = $derived(draft.points[selected]);
  const problem = $derived(trackProblem(draft.points));
  const valid = $derived(!!parseKartTrack(draft));
  const lap = $derived(Math.round(draft.points.reduce((sum, p, i) => {
    const q = draft.points[(i + 1) % draft.points.length]!;
    return sum + Math.hypot(q.x - p.x, q.z - p.z);
  }, 0)));
  const bounds = $derived.by(() => {
    const all = draft.points;
    const pad = TRACK_HALF_WIDTH + 4;
    const x = Math.min(...all.map(p => p.x)) - pad, z = Math.min(...all.map(p => p.z)) - pad;
    return [x, z, Math.max(...all.map(p => p.x)) + pad - x, Math.max(...all.map(p => p.z)) + pad - z].join(' ');
  });
  const line = $derived(draft.points.map(p => `${p.x},${p.z}`).join(' '));
  const problemText = (why: NonNullable<typeof problem>): string => ({
    points: t('kt_problem_points'), short: t('kt_problem_short'), long: t('kt_problem_long'),
    start: t('kt_problem_start'), sharp: t('kt_problem_sharp'), close: t('kt_problem_close'),
  })[why];

  function begin(name: string, points: Corner[], key = '', revision = 0) {
    draft = { name, points };
    selected = 0; id = key; version = revision; back = []; ahead = [];
    saved = false; error = ''; drawing = true;
  }
  function change(fn: () => void) {
    if (!may || busy) return;
    back = [...back, $state.snapshot(draft)].slice(-STEPS_KEPT);
    ahead = []; error = ''; saved = false;
    fn();
  }
  function step(undo: boolean) {
    const previous = (undo ? back : ahead).pop();
    if (!previous) return;
    (undo ? ahead : back).push($state.snapshot(draft));
    draft = previous; selected = Math.min(selected, draft.points.length - 1);
    saved = false; error = '';
  }
  /** A corner halfway to the next one, after the one chosen. */
  function add() {
    if (draft.points.length >= L.points) return;
    change(() => {
      const a = draft.points[selected]!, b = draft.points[(selected + 1) % draft.points.length]!;
      draft.points.splice(selected + 1, 0, { x: Math.round((a.x + b.x) / 2), z: Math.round((a.z + b.z) / 2) });
      selected++;
    });
  }
  function numeric(value: HTMLInputElement, set: (n: number) => void, old: number) {
    if (value.value === '' || !Number.isFinite(value.valueAsNumber)) { value.value = String(old); return; }
    change(() => set(value.valueAsNumber));
  }
  async function request(method: string, path: string, body?: object) {
    if (busy || !isStillCurrentServer(serverId)) return;
    busy = true; error = '';
    try {
      const a = await ask(method, path, body);
      if (!isStillCurrentServer(serverId)) return;
      if (a.status >= 200 && a.status < 300) return a.body;
      error = a.status === 409 && a.body.code === 'CHANGED' ? t('pc_conflict') : refusalText(a.status, a.body.code);
    } finally { busy = false; }
  }
  async function load() {
    const data = await request('GET', '?game=mini-kart-racing');
    if (!data) return;
    if (data.game !== 'mini-kart-racing' || !Array.isArray(data.courses)) { error = t('gc_err_failed'); return; }
    rows = data.courses as Row[];
    may = (data.may as { change?: boolean } | undefined)?.change === true;
  }
  onMount(() => { void load(); });
  function read(data: Record<string, unknown>, expected?: string) {
    const track = parseKartTrack({ name: data.name, points: data.points });
    if (!track || data.game !== 'mini-kart-racing' || typeof data.id !== 'string' || !data.id ||
      (expected && data.id !== expected) || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1) {
      error = t('gc_err_failed'); return;
    }
    begin(track.name, track.points.map(p => ({ x: p.x, z: p.z })), data.id, data.version);
    return true;
  }
  async function open(row: Row) {
    const data = await request('GET', '/' + encodeURIComponent(row.id));
    if (data) read(data, row.id);
  }
  async function save() {
    if (!may || !valid || busy) return;
    const body = { game: 'mini-kart-racing', name: draft.name.trim(), points: $state.snapshot(draft.points) };
    const data = id ? await request('PUT', '/' + encodeURIComponent(id), { ...body, version })
      : await request('POST', '', body);
    if (data && read(data, id)) { saved = true; await load(); }
  }
  async function remove(row: Row) {
    if (!may || busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    if (await request('DELETE', '/' + encodeURIComponent(row.id))) await load();
  }
</script>

<section data-testid="kart-tracks">
  <h3>Mini Kart Racing</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if saved}<p role="status">{t('gc_saved')}</p>{/if}
  {#if !drawing}
    {#if busy}<p role="status">{t('loading')}</p>
    {:else if error}<button type="button" class="btn" onclick={() => void load()}>{t('retry')}</button>
    {:else if !rows.length}<p>{t('gc_none')}</p>{/if}
    <!-- A new track starts from the circuit every server has. -->
    {#if may}<button type="button" class="btn btn-primary" disabled={busy || rows.length >= 25}
      onclick={() => begin('', TRACK.map(p => ({ x: p.x, z: p.z })))}>{t('gc_new')}</button>{/if}
    {#each rows as row (row.id)}
      <div class="actions"><strong>{row.name}</strong>
        {#if typeof row.lap === 'number'}<small>{t('kt_lap', undefined, { n: row.lap })}</small>{/if}
        <button type="button" class="btn" disabled={busy} onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
        {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
      </div>
    {/each}
  {:else if corner}
    <label>{t('gc_name')}<input disabled={!may || busy} maxlength={L.name} value={draft.name}
      oninput={e => change(() => { draft.name = e.currentTarget.value; })} /></label>
    <svg viewBox={bounds} role="img" aria-label={draft.name || 'Mini Kart Racing'}>
      <polygon points={line} class="road" stroke-width={TRACK_HALF_WIDTH * 2} />
      <polygon points={line} class="centre" />
      {#each draft.points as p, i (i)}
        <circle cx={p.x} cy={p.z} r="1.6" class={i === 0 ? 'start' : 'corner'} stroke={i === selected ? 'var(--accent)' : 'none'} stroke-width="0.6" />
        <text x={p.x} y={p.z} dominant-baseline="middle" text-anchor="middle" font-size="1.6" fill="var(--text-on-solid)">{i + 1}</text>
      {/each}
    </svg>
    <p>{t('kt_lap', undefined, { n: lap })}</p>
    <div class="actions">
      {#each draft.points as _p, i (i)}
        <button type="button" class="btn" aria-pressed={selected === i} onclick={() => { selected = i; }}>{i === 0 ? t('kt_start') : t('kt_corner', undefined, { n: i + 1 })}</button>
      {/each}
    </div>
    <fieldset disabled={!may || busy}>
      <legend>{selected === 0 ? t('kt_start') : t('kt_corner', undefined, { n: selected + 1 })}</legend>
      <div class="fields">
        <label>{t('gc_x')}<input type="number" min={L.min} max={L.max} step="1" value={corner.x}
          onchange={e => numeric(e.currentTarget, n => { draft.points[selected]!.x = n; }, corner.x)} /></label>
        <label>{t('gc_z')}<input type="number" min={L.min} max={L.max} step="1" value={corner.z}
          onchange={e => numeric(e.currentTarget, n => { draft.points[selected]!.z = n; }, corner.z)} /></label>
      </div>
      <div class="actions">
        <button type="button" class="btn" disabled={draft.points.length >= L.points} onclick={add}>{t('kt_add')}</button>
        <button type="button" class="btn" disabled={draft.points.length <= L.minPoints}
          onclick={() => change(() => { draft.points.splice(selected, 1); selected = Math.max(0, selected - 1); })}>{t('gc_remove')}</button>
      </div>
    </fieldset>
    {#if problem}<p role="status">{problemText(problem)}</p>{:else if !valid}<p role="status">{t('kt_invalid')}</p>{/if}
    <div class="actions">
      <button type="button" class="btn" disabled={busy} onclick={() => { drawing = false; error = ''; saved = false; }}>{t('close')}</button>
      {#if may}
        <button type="button" class="btn" disabled={busy || !back.length} onclick={() => step(true)}>{t('wr_undo')}</button>
        <button type="button" class="btn" disabled={busy || !ahead.length} onclick={() => step(false)}>{t('wr_redo')}</button>
        <button type="button" class="btn btn-primary" disabled={busy || !valid} onclick={() => void save()}>{busy ? t('ui_saving') : t('save')}</button>
      {/if}
    </div>
  {/if}
</section>

<style>
  section { display:grid; gap:12px; min-width:0 }
  .actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center }
  .fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,120px),1fr)); gap:10px; margin-bottom:12px }
  label { display:grid; gap:4px; min-width:0 }
  fieldset,input { min-width:0; max-width:100%; color:inherit }
  input { padding:8px; background:var(--bg-2); border:1px solid var(--border); border-radius:6px }
  svg { width:100%; height:240px; background:var(--bg-2) }
  .road { fill:none; stroke:var(--text-muted); stroke-linejoin:round }
  .centre { fill:none; stroke:var(--text-primary); stroke-width:0.3; stroke-dasharray:1 1 }
  .corner { fill:var(--brand) }
  .start { fill:var(--green) }
  small { color:var(--text-muted) }
  button[aria-pressed=true] { outline:2px solid currentColor; outline-offset:1px }
  strong { overflow-wrap:anywhere }
</style>
