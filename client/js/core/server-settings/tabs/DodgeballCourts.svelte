<!-- client/js/core/server-settings/tabs/DodgeballCourts.svelte — Dodgeball Arena courts a community builds (D10-20-02).
     A court is its length, its width and how many balls lie on its centre line, set by fields that also serve a keyboard
     and a screen reader and drawn from above as they change. The editor reads it with the game's own reader and names the first
     measure out of bounds, as the server would refuse it; every change can be undone and redone. -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { refusalText, STEPS_KEPT } from '../../golf-course/golf-course.ts';
  import { isStillCurrentServer } from '../stores/serverSettingsStore.ts';
  import { COURT, COURT_LIMITS as L, courtProblem, parseDodgeCourt } from '../../../../staging/bridge-core/activities/games/dodgeball.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  type Measure = 'length' | 'width' | 'balls';
  type Draft = { name: string; length: number; width: number; balls: number };
  type Row = { id: string; name: string; version: number; length?: number; width?: number; balls?: number };
  let { ask, serverId, drawing = $bindable(false) }: {
    ask: (method: string, path: string, body?: object) => Promise<Answer>;
    serverId: string;
    drawing: boolean;
  } = $props();

  /** The court every server has, which a new court starts from. */
  const USUAL: Omit<Draft, 'name'> = { length: COURT.hw * 2, width: COURT.hd * 2, balls: 5 };
  const RANGE: Record<Measure, readonly [number, number]> = { length: L.length, width: L.width, balls: L.balls };

  let rows = $state<Row[]>([]);
  let may = $state(false);
  let busy = $state(false);
  let error = $state('');
  let saved = $state(false);
  let id = $state('');
  let version = $state(0);
  let draft = $state<Draft>({ name: '', ...USUAL });
  let back = $state<Draft[]>([]);
  let ahead = $state<Draft[]>([]);
  const problem = $derived(courtProblem(draft.length, draft.width, draft.balls));
  const valid = $derived(!!parseDodgeCourt({ name: draft.name, court: [draft.length, draft.width, draft.balls] }));
  const label = (m: Measure) => ({ length: t('fp_length'), width: t('fp_width'), balls: t('dc_balls') })[m];
  const problemText = (why: Measure): string =>
    t(why === 'length' ? 'dc_problem_length' : why === 'width' ? 'dc_problem_width' : 'dc_problem_balls', undefined, { min: RANGE[why][0], max: RANGE[why][1] });
  /** Where the balls lie at the start, as the rules lay them along the centre line. */
  const spots = $derived(Array.from({ length: problem ? 0 : draft.balls }, (_, i) => ({ x: i % 2 === 0 ? -0.8 : 0.8, z: (i - (draft.balls - 1) / 2) * 2.2 })));
  // The drawing stays within the largest court, so a small one reads as small.
  const frame = { w: L.length[1] + 4, d: L.width[1] + 4 };

  function begin(name: string, from: Omit<Draft, 'name'>, key = '', revision = 0) {
    draft = { name, ...from };
    id = key; version = revision; back = []; ahead = [];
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
    saved = false; error = '';
  }
  function set(key: Measure, value: HTMLInputElement) {
    const old = draft[key];
    if (value.value === '' || !Number.isFinite(value.valueAsNumber)) { value.value = String(old); return; }
    if (value.valueAsNumber === old) return;
    change(() => { draft[key] = value.valueAsNumber; });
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
    const data = await request('GET', '?game=dodgeball-arena');
    if (!data) return;
    if (data.game !== 'dodgeball-arena' || !Array.isArray(data.courses)) { error = t('gc_err_failed'); return; }
    rows = data.courses as Row[];
    may = (data.may as { change?: boolean } | undefined)?.change === true;
  }
  onMount(() => { void load(); });
  function read(data: Record<string, unknown>, expected?: string) {
    const court = parseDodgeCourt({ name: data.name, court: data.court });
    if (!court || data.game !== 'dodgeball-arena' || typeof data.id !== 'string' || !data.id ||
      (expected && data.id !== expected) || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1) {
      error = t('gc_err_failed'); return;
    }
    const [length, width, balls] = court.court;
    begin(court.name, { length, width, balls }, data.id, data.version);
    return true;
  }
  async function open(row: Row) {
    const data = await request('GET', '/' + encodeURIComponent(row.id));
    if (data) read(data, row.id);
  }
  async function save() {
    if (!may || !valid || busy) return;
    const d = $state.snapshot(draft);
    const body = { game: 'dodgeball-arena', name: d.name.trim(), court: [d.length, d.width, d.balls] };
    const data = id ? await request('PUT', '/' + encodeURIComponent(id), { ...body, version })
      : await request('POST', '', body);
    if (data && read(data, id)) { saved = true; await load(); }
  }
  async function remove(row: Row) {
    if (!may || busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    if (await request('DELETE', '/' + encodeURIComponent(row.id))) await load();
  }
</script>

<section data-testid="dodgeball-courts">
  <h3>Dodgeball Arena</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if saved}<p role="status">{t('gc_saved')}</p>{/if}
  {#if !drawing}
    {#if busy}<p role="status">{t('loading')}</p>
    {:else if error}<button type="button" class="btn" onclick={() => void load()}>{t('retry')}</button>
    {:else if !rows.length}<p>{t('gc_none')}</p>{/if}
    {#if may}<button type="button" class="btn btn-primary" disabled={busy || rows.length >= 25}
      onclick={() => begin('', USUAL)}>{t('gc_new')}</button>{/if}
    {#each rows as row (row.id)}
      <div class="actions"><strong>{row.name}</strong>
        {#if typeof row.length === 'number'}<small>{t('dc_sizes', undefined, { length: row.length, width: row.width ?? '', balls: row.balls ?? '' })}</small>{/if}
        <button type="button" class="btn" disabled={busy} onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
        {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
      </div>
    {/each}
  {:else}
    <label>{t('gc_name')}<input disabled={!may || busy} maxlength={L.name} value={draft.name}
      oninput={e => change(() => { draft.name = e.currentTarget.value; })} /></label>
    <svg viewBox="{-frame.w / 2} {-frame.d / 2} {frame.w} {frame.d}" role="img"
      aria-label={`${draft.name || 'Dodgeball Arena'}: ${t('dc_sizes', undefined, { length: draft.length, width: draft.width, balls: draft.balls })}`}>
      {#if !problem}
        <rect x={-draft.length / 2} y={-draft.width / 2} width={draft.length / 2} height={draft.width} class="blue" />
        <rect x="0" y={-draft.width / 2} width={draft.length / 2} height={draft.width} class="orange" />
        <line x1="0" y1={-draft.width / 2} x2="0" y2={draft.width / 2} class="line" />
        {#each spots as b, i (i)}<circle cx={b.x} cy={b.z} r="0.3" class="ball" />{/each}
      {/if}
    </svg>
    <p class="hint">{t('dc_hint')}</p>
    <fieldset disabled={!may || busy}>
      <div class="fields">
        {#each ['length', 'width', 'balls'] as const as m (m)}
          <label>{label(m)}<input type="number" min={RANGE[m][0]} max={RANGE[m][1]} step={m === 'balls' ? 1 : 0.5} value={draft[m]}
            onchange={e => set(m, e.currentTarget)} /></label>
        {/each}
      </div>
    </fieldset>
    {#if problem}<p role="status">{problemText(problem)}</p>{:else if !valid}<p role="status">{t('dc_invalid')}</p>{/if}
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
  svg { width:min(100%, 520px); aspect-ratio:44 / 28; background:var(--bg-2) }
  .blue { fill:color-mix(in srgb, var(--brand) 30%, transparent) }
  .orange { fill:color-mix(in srgb, var(--danger) 25%, transparent) }
  .line { stroke:var(--text-muted); stroke-width:0.2 }
  .ball { fill:var(--danger) }
  .hint, small { color:var(--text-muted) }
  strong { overflow-wrap:anywhere }
</style>
