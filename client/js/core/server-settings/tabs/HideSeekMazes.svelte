<!-- client/js/core/server-settings/tabs/HideSeekMazes.svelte — Hide & Seek mazes a community builds (D10-20-02).
     A maze is the seeker's place, the hiders' place and up to twenty-four walls in the garden, drawn from above and set
     by fields for a keyboard and a screen reader. The editor reads it with the game's own reader and names the first
     thing in the way, as the server would refuse it; every change can be undone and redone. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { refusalText, STEPS_KEPT } from '../../golf-course/golf-course.ts';
  import { isStillCurrentServer } from '../stores/serverSettingsStore.ts';
  import { ARENA, MAZE_LIMITS as L, WALLS, mazeProblem, parseHideSeekMaze } from '../../../../staging/bridge-core/activities/games/hideseek.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  type Place = { x: number; z: number };
  type Wall = { x: number; z: number; w: number; d: number };
  type Draft = { name: string; seeker: Place; hiders: Place; walls: Wall[] };
  type Row = { id: string; name: string; version: number; walls?: number };
  /** The piece chosen: a place, or a wall by its number. */
  type Piece = 'seeker' | 'hiders' | number;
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
  let piece = $state<Piece>('seeker');
  let draft = $state<Draft>({ name: '', seeker: { x: 20, z: 10 }, hiders: { x: 20, z: 23 }, walls: [] });
  let back = $state<Draft[]>([]);
  let ahead = $state<Draft[]>([]);
  const pieces = (d: Draft) => [{ kind: 'seeker', ...d.seeker }, { kind: 'hiders', ...d.hiders }, ...d.walls.map(w => ({ kind: 'wall', ...w }))];
  const problem = $derived(mazeProblem(draft.walls, draft.seeker, draft.hiders));
  const valid = $derived(!!parseHideSeekMaze({ name: draft.name, pieces: pieces(draft) }));
  const chosen = $derived(typeof piece === 'number' ? draft.walls[piece] : draft[piece]);
  const wall = $derived(typeof piece === 'number' ? draft.walls[piece] : undefined);
  const label = (p: Piece) => (p === 'seeker' ? t('hs_seeker') : p === 'hiders' ? t('hs_hiders') : t('hs_wall', undefined, { n: p + 1 }));
  const problemText = (why: NonNullable<typeof problem>): string => ({
    outside: t('hs_problem_outside'), seeker: t('hs_problem_seeker'), hiders: t('hs_problem_hiders'), apart: t('hs_problem_apart'),
  })[why];

  function begin(name: string, from: Omit<Draft, 'name'>, key = '', revision = 0) {
    draft = { name, ...from };
    piece = 'seeker'; id = key; version = revision; back = []; ahead = [];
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
    draft = previous;
    if (typeof piece === 'number' && piece >= draft.walls.length) piece = 'seeker';
    saved = false; error = '';
  }
  /** A new wall, two units square, in the middle of the garden. */
  function add() {
    if (draft.walls.length >= L.walls) return;
    change(() => { draft.walls.push({ x: 19, z: 19, w: 2, d: 2 }); piece = draft.walls.length - 1; });
  }
  function set(key: 'x' | 'z' | 'w' | 'd', value: HTMLInputElement) {
    const target = chosen as Record<string, number> | undefined;
    if (!target) return;
    const old = target[key]!;
    if (value.value === '' || !Number.isFinite(value.valueAsNumber)) { value.value = String(old); return; }
    change(() => {
      const now = typeof piece === 'number' ? draft.walls[piece] : draft[piece];
      if (now) (now as Record<string, number>)[key] = value.valueAsNumber;
    });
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
    const data = await request('GET', '?game=hide-and-seek');
    if (!data) return;
    if (data.game !== 'hide-and-seek' || !Array.isArray(data.courses)) { error = t('gc_err_failed'); return; }
    rows = data.courses as Row[];
    may = (data.may as { change?: boolean } | undefined)?.change === true;
  }
  onMount(() => { void load(); });
  function read(data: Record<string, unknown>, expected?: string) {
    const maze = parseHideSeekMaze({ name: data.name, pieces: data.pieces });
    if (!maze || data.game !== 'hide-and-seek' || typeof data.id !== 'string' || !data.id ||
      (expected && data.id !== expected) || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1) {
      error = t('gc_err_failed'); return;
    }
    begin(maze.name, { seeker: { ...maze.seeker }, hiders: { ...maze.hiders }, walls: maze.walls.map(w => ({ x: w.x, z: w.z, w: w.w, d: w.d })) },
      data.id, data.version);
    return true;
  }
  async function open(row: Row) {
    const data = await request('GET', '/' + encodeURIComponent(row.id));
    if (data) read(data, row.id);
  }
  async function save() {
    if (!may || !valid || busy) return;
    const body = { game: 'hide-and-seek', name: draft.name.trim(), pieces: pieces($state.snapshot(draft)) };
    const data = id ? await request('PUT', '/' + encodeURIComponent(id), { ...body, version })
      : await request('POST', '', body);
    if (data && read(data, id)) { saved = true; await load(); }
  }
  async function remove(row: Row) {
    if (!may || busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    if (await request('DELETE', '/' + encodeURIComponent(row.id))) await load();
  }
</script>

<section data-testid="hide-seek-mazes">
  <h3>Hide & Seek 3D</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if saved}<p role="status">{t('gc_saved')}</p>{/if}
  {#if !drawing}
    {#if busy}<p role="status">{t('loading')}</p>
    {:else if error}<button type="button" class="btn" onclick={() => void load()}>{t('retry')}</button>
    {:else if !rows.length}<p>{t('gc_none')}</p>{/if}
    <!-- A new maze starts from the garden every server has. -->
    {#if may}<button type="button" class="btn btn-primary" disabled={busy || rows.length >= 25}
      onclick={() => begin('', { seeker: { x: 20, z: 10 }, hiders: { x: 20, z: 23 }, walls: WALLS.map(w => ({ x: w.x, z: w.z, w: w.w, d: w.d })) })}>{t('gc_new')}</button>{/if}
    {#each rows as row (row.id)}
      <div class="actions"><strong>{row.name}</strong>
        {#if typeof row.walls === 'number'}<small>{t('gc_walls', undefined, { count: row.walls, max: L.walls })}</small>{/if}
        <button type="button" class="btn" disabled={busy} onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
        {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
      </div>
    {/each}
  {:else if chosen}
    <label>{t('gc_name')}<input disabled={!may || busy} maxlength={L.name} value={draft.name}
      oninput={e => change(() => { draft.name = e.currentTarget.value; })} /></label>
    <svg viewBox="-1 -1 {ARENA.w + 2} {ARENA.d + 2}" role="img" aria-label={draft.name || 'Hide & Seek 3D'}>
      <rect x="0" y="0" width={ARENA.w} height={ARENA.d} class="garden" />
      {#each draft.walls as w, i (i)}
        <rect x={w.x} y={w.z} width={w.w} height={w.d} class="wall" stroke={piece === i ? 'var(--accent)' : 'none'} stroke-width="0.4" />
      {/each}
      <circle cx={draft.hiders.x} cy={draft.hiders.z} r="2.45" class="hiders" stroke={piece === 'hiders' ? 'var(--accent)' : 'none'} stroke-width="0.4" />
      <circle cx={draft.seeker.x} cy={draft.seeker.z} r="0.9" class="seeker" stroke={piece === 'seeker' ? 'var(--accent)' : 'none'} stroke-width="0.4" />
    </svg>
    <p class="hint">{t('hs_places')} {t('gc_walls', undefined, { count: draft.walls.length, max: L.walls })}</p>
    <div class="actions">
      {#each ['seeker', 'hiders', ...draft.walls.map((_w, i) => i)] as Piece[] as p (p)}
        <button type="button" class="btn" aria-pressed={piece === p} onclick={() => { piece = p; }}>{label(p)}</button>
      {/each}
    </div>
    <fieldset disabled={!may || busy}>
      <legend>{label(piece)}</legend>
      <div class="fields">
        <label>{t('gc_x')}<input type="number" min="0" max={ARENA.w} step="0.5" value={chosen.x} onchange={e => set('x', e.currentTarget)} /></label>
        <label>{t('gc_z')}<input type="number" min="0" max={ARENA.d} step="0.5" value={chosen.z} onchange={e => set('z', e.currentTarget)} /></label>
        {#if wall}
          <label>{t('gc_w')}<input type="number" min={L.thin} max={ARENA.w} step="0.5" value={wall.w} onchange={e => set('w', e.currentTarget)} /></label>
          <label>{t('gc_d')}<input type="number" min={L.thin} max={ARENA.d} step="0.5" value={wall.d} onchange={e => set('d', e.currentTarget)} /></label>
        {/if}
      </div>
      <div class="actions">
        <button type="button" class="btn" disabled={draft.walls.length >= L.walls} onclick={add}>{t('hs_add')}</button>
        {#if typeof piece === 'number'}
          <button type="button" class="btn" onclick={() => change(() => { draft.walls.splice(piece as number, 1); piece = 'seeker'; })}>{t('gc_remove')}</button>
        {/if}
      </div>
    </fieldset>
    {#if problem}<p role="status">{problemText(problem)}</p>{:else if !valid}<p role="status">{t('hs_invalid')}</p>{/if}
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
  svg { width:min(100%, 420px); aspect-ratio:1; background:var(--bg-2) }
  .garden { fill:color-mix(in srgb, var(--green) 25%, transparent) }
  .wall { fill:var(--text-muted) }
  .hiders { fill:color-mix(in srgb, var(--brand) 45%, transparent) }
  .seeker { fill:var(--danger) }
  .hint, small { color:var(--text-muted) }
  button[aria-pressed=true] { outline:2px solid currentColor; outline-offset:1px }
  strong { overflow-wrap:anywhere }
</style>
