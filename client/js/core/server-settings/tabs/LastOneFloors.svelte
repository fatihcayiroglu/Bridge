<!-- client/js/core/server-settings/tabs/LastOneFloors.svelte — Last One Standing floors a community builds (D10-20-02).
     A floor is a square of ten to twenty rows of tiles and gaps, drawn as a grid of cells that a pointer, a keyboard and a
     screen reader all use the same way. The editor reads it with the game's own reader and names the first thing in the
     way, as the server would refuse it; every change can be undone and redone. -->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { refusalText, STEPS_KEPT } from '../../golf-course/golf-course.ts';
  import { isStillCurrentServer } from '../stores/serverSettingsStore.ts';
  import { FLOOR_LIMITS as L, floorProblem, parseLastOneFloor } from '../../../../staging/bridge-core/activities/games/lastone.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  type Draft = { name: string; rows: string[] };
  type Row = { id: string; name: string; version: number; side?: number; tiles?: number };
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
  /** The cell that the keyboard is on. */
  let at = $state(0);
  let draft = $state<Draft>({ name: '', rows: [] });
  let back = $state<Draft[]>([]);
  let ahead = $state<Draft[]>([]);
  let grid = $state<HTMLElement | undefined>();
  const side = $derived(draft.rows.length);
  const tiles = $derived(draft.rows.join('').split('#').length - 1);
  const problem = $derived(floorProblem(draft.rows));
  const valid = $derived(!!parseLastOneFloor(draft));
  const problemText = (why: NonNullable<typeof problem>): string => ({
    size: t('lo_problem_size'), few: t('lo_problem_few'), apart: t('lo_problem_apart'),
  })[why];
  const square = (n: number): string[] => Array.from({ length: n }, () => '#'.repeat(n));

  function begin(name: string, floor: string[], key = '', revision = 0) {
    draft = { name, rows: floor };
    at = 0; id = key; version = revision; back = []; ahead = [];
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
    draft = previous; at = Math.min(at, side * side - 1);
    saved = false; error = '';
  }
  /** A tile becomes a gap, a gap a tile. */
  function flip(k: number) {
    change(() => {
      const j = Math.floor(k / side), i = k % side, row = draft.rows[j]!;
      draft.rows[j] = row.slice(0, i) + (row[i] === '#' ? '.' : '#') + row.slice(i + 1);
    });
  }
  /** Another size keeps what was drawn where it still fits; new cells are tiles. */
  function resize(value: HTMLInputElement) {
    const n = value.valueAsNumber;
    if (!Number.isInteger(n) || n < L.min || n > L.max) { value.value = String(side); return; }
    if (n === side) return;
    change(() => {
      draft.rows = Array.from({ length: n }, (_, j) => Array.from({ length: n }, (_, i) => draft.rows[j]?.[i] ?? '#').join(''));
      at = 0;
    });
  }
  async function move(e: KeyboardEvent, k: number) {
    const i = k % side, j = Math.floor(k / side);
    const to = ({ ArrowLeft: i > 0 ? k - 1 : k, ArrowRight: i < side - 1 ? k + 1 : k, ArrowUp: j > 0 ? k - side : k,
      ArrowDown: j < side - 1 ? k + side : k, Home: j * side, End: j * side + side - 1 } as Record<string, number>)[e.key];
    if (to === undefined) return;
    e.preventDefault();
    at = to;
    await tick();
    grid?.querySelector<HTMLButtonElement>(`[data-cell="${to}"]`)?.focus();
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
    const data = await request('GET', '?game=last-one-standing');
    if (!data) return;
    if (data.game !== 'last-one-standing' || !Array.isArray(data.courses)) { error = t('gc_err_failed'); return; }
    rows = data.courses as Row[];
    may = (data.may as { change?: boolean } | undefined)?.change === true;
  }
  onMount(() => { void load(); });
  function read(data: Record<string, unknown>, expected?: string) {
    const floor = parseLastOneFloor({ name: data.name, rows: data.rows });
    if (!floor || data.game !== 'last-one-standing' || typeof data.id !== 'string' || !data.id ||
      (expected && data.id !== expected) || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1) {
      error = t('gc_err_failed'); return;
    }
    begin(floor.name, [...floor.rows], data.id, data.version);
    return true;
  }
  async function open(row: Row) {
    const data = await request('GET', '/' + encodeURIComponent(row.id));
    if (data) read(data, row.id);
  }
  async function save() {
    if (!may || !valid || busy) return;
    const body = { game: 'last-one-standing', name: draft.name.trim(), rows: $state.snapshot(draft.rows) };
    const data = id ? await request('PUT', '/' + encodeURIComponent(id), { ...body, version })
      : await request('POST', '', body);
    if (data && read(data, id)) { saved = true; await load(); }
  }
  async function remove(row: Row) {
    if (!may || busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    if (await request('DELETE', '/' + encodeURIComponent(row.id))) await load();
  }
</script>

<section data-testid="last-one-floors">
  <h3>Last One Standing</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if saved}<p role="status">{t('gc_saved')}</p>{/if}
  {#if !drawing}
    {#if busy}<p role="status">{t('loading')}</p>
    {:else if error}<button type="button" class="btn" onclick={() => void load()}>{t('retry')}</button>
    {:else if !rows.length}<p>{t('gc_none')}</p>{/if}
    <!-- A new floor starts as a plain square of twelve rows. -->
    {#if may}<button type="button" class="btn btn-primary" disabled={busy || rows.length >= 25}
      onclick={() => begin('', square(12))}>{t('gc_new')}</button>{/if}
    {#each rows as row (row.id)}
      <div class="actions"><strong>{row.name}</strong>
        {#if typeof row.tiles === 'number'}<small>{row.side} × {row.side} · {t('lo_tiles', undefined, { n: row.tiles })}</small>{/if}
        <button type="button" class="btn" disabled={busy} onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
        {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
      </div>
    {/each}
  {:else}
    <div class="fields">
      <label>{t('gc_name')}<input disabled={!may || busy} maxlength={L.name} value={draft.name}
        oninput={e => change(() => { draft.name = e.currentTarget.value; })} /></label>
      <label>{t('lo_side')}<input type="number" disabled={!may || busy} min={L.min} max={L.max} step="1" value={side}
        onchange={e => resize(e.currentTarget)} /></label>
    </div>
    <p id="lo-keys" class="hint">{t('lo_keys')}</p>
    <div class="grid" role="group" aria-label={t('lo_floor')} aria-describedby="lo-keys" bind:this={grid} style:--side={side}>
      {#each draft.rows as row, j (j)}
        {#each [...row] as cell, i (i)}
          {@const k = j * side + i}
          <button type="button" class:gap={cell === '.'} data-cell={k} tabindex={k === at ? 0 : -1} disabled={!may || busy}
            aria-pressed={cell === '#'} aria-label={t(cell === '#' ? 'lo_tile' : 'lo_gap', undefined, { r: j + 1, c: i + 1 })}
            onclick={() => { at = k; flip(k); }} onkeydown={e => void move(e, k)}></button>
        {/each}
      {/each}
    </div>
    <p>{side} × {side} · {t('lo_tiles', undefined, { n: tiles })}</p>
    {#if problem}<p role="status">{problemText(problem)}</p>{:else if !valid}<p role="status">{t('lo_invalid')}</p>{/if}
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
  .fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr)); gap:10px }
  label { display:grid; gap:4px; min-width:0 }
  input { min-width:0; max-width:100%; color:inherit; padding:8px; background:var(--bg-2); border:1px solid var(--border); border-radius:6px }
  .grid { display:grid; grid-template-columns:repeat(var(--side), minmax(0, 1fr)); gap:2px; width:min(100%, 420px); aspect-ratio:1; background:var(--bg-2); padding:2px }
  .grid button { min-width:0; min-height:0; padding:0; border:0; border-radius:2px; background:var(--text-muted); cursor:pointer }
  .grid button.gap { background:transparent; outline:1px dashed var(--border); outline-offset:-1px }
  .grid button:focus-visible { outline:2px solid var(--accent); outline-offset:1px; z-index:1 }
  .grid button:disabled { cursor:default }
  .hint, small { color:var(--text-muted) }
  strong { overflow-wrap:anywhere }
</style>
