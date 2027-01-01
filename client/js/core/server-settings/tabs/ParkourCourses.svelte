<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../../product-dialog.ts';
  import { refusalText, STEPS_KEPT } from '../../golf-course/golf-course.ts';
  import { isStillCurrentServer } from '../stores/serverSettingsStore.ts';
  import { COURSE_LIMITS as L, parseParkourCourse, wirePlatform } from '../../../../staging/bridge-core/activities/games/parkour.ts';

  type Answer = { status: number; body: Record<string, unknown> };
  type Part = ReturnType<typeof wirePlatform>;
  type Draft = { name: string; platforms: Part[] };
  type Row = { id: string; name: string; version: number };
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
  let draft = $state<Draft>({ name: '', platforms: [] });
  let back = $state<Draft[]>([]);
  let ahead = $state<Draft[]>([]);
  const part = $derived(draft.platforms[selected]!);
  const valid = $derived(!!parseParkourCourse(draft));
  const bounds = $derived.by(() => {
    const all = draft.platforms;
    const x = Math.min(0, ...all.map(p => p.x)) - 2;
    const z = Math.min(0, ...all.map(p => p.z)) - 2;
    return [x, z, Math.max(10, ...all.map(p => p.x + p.w)) - x + 2,
      Math.max(6, ...all.map(p => p.z + p.d)) - z + 2].join(' ');
  });

  function begin(name: string, platforms: Part[], key = '', revision = 0) {
    draft = { name, platforms };
    selected = 0; id = key; version = revision; back = []; ahead = [];
    saved = false; error = ''; drawing = true;
  }
  function platform(x: number, kind: Part['kind']): Part {
    return { x, z: 0, w: 5, d: 4, top: 0, kind, move: null };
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
    draft = previous; selected = Math.min(selected, draft.platforms.length - 1);
    saved = false; error = '';
  }
  function add() {
    const last = draft.platforms[draft.platforms.length - 1];
    if (!last || draft.platforms.length >= L.platforms) return;
    change(() => {
      const next = platform(Math.min(L.maxX - 5, last.x + last.w + 2), 'finish');
      next.z = Math.min(last.z, L.maxZ - next.d); next.top = last.top;
      if (last.kind === 'finish') last.kind = 'plain';
      draft.platforms.push(next); selected = draft.platforms.length - 1;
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
    const data = await request('GET', '?game=parkour-party');
    if (!data) return;
    if (data.game !== 'parkour-party' || !Array.isArray(data.courses)) { error = t('gc_err_failed'); return; }
    rows = data.courses as Row[];
    may = (data.may as { change?: boolean } | undefined)?.change === true;
  }
  onMount(() => { void load(); });
  function read(data: Record<string, unknown>, expected?: string) {
    const course = parseParkourCourse({ name: data.name, platforms: data.platforms });
    if (!course || data.game !== 'parkour-party' || typeof data.id !== 'string' || !data.id ||
      (expected && data.id !== expected) || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1) {
      error = t('gc_err_failed'); return;
    }
    begin(course.name, course.platforms.map(wirePlatform), data.id, data.version);
    return true;
  }
  async function open(row: Row) {
    const data = await request('GET', '/' + encodeURIComponent(row.id));
    if (data) read(data, row.id);
  }
  async function save() {
    if (!may || !valid || busy) return;
    const body = { game: 'parkour-party', name: draft.name.trim(), platforms: draft.platforms };
    const data = id ? await request('PUT', '/' + encodeURIComponent(id), { ...body, version })
      : await request('POST', '', body);
    if (data && read(data, id)) { saved = true; await load(); }
  }
  async function remove(row: Row) {
    if (!may || busy || !await confirmProductAction({ title: t('gc_delete'), message: row.name, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    if (await request('DELETE', '/' + encodeURIComponent(row.id))) await load();
  }
</script>

<section data-testid="parkour-courses">
  <h3>Parkour Party</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if saved}<p role="status">{t('gc_saved')}</p>{/if}
  {#if !drawing}
    {#if busy}<p role="status">{t('loading')}</p>
    {:else if error}<button type="button" class="btn" onclick={() => void load()}>{t('retry')}</button>
    {:else if !rows.length}<p>{t('gc_none')}</p>{/if}
    {#if may}<button type="button" class="btn btn-primary" disabled={busy || rows.length >= 25}
      onclick={() => begin('', [platform(0, 'checkpoint'), platform(7, 'finish')])}>{t('gc_new')}</button>{/if}
    {#each rows as row (row.id)}
      <div class="actions"><strong>{row.name}</strong>
        <button type="button" class="btn" disabled={busy} onclick={() => void open(row)}>{may ? t('gc_edit') : t('gc_look')}</button>
        {#if may}<button type="button" class="btn btn-danger" disabled={busy} onclick={() => void remove(row)}>{t('msg_action_delete')}</button>{/if}
      </div>
    {/each}
  {:else if part}
    <label>{t('gc_name')}<input disabled={!may || busy} maxlength={L.name} value={draft.name}
      oninput={e => change(() => { draft.name = e.currentTarget.value; })} /></label>
    <svg viewBox={bounds} role="img" aria-label={draft.name || t('gc_tab')}>
      {#each draft.platforms as p, i}
        <rect x={p.x} y={p.z} width={Math.max(0,p.w)} height={Math.max(0,p.d)}
          fill={p.kind === 'finish' ? '#15803d' : p.kind === 'checkpoint' ? '#1d4ed8' : '#475569'}
          stroke={i === selected ? '#f59e0b' : 'none'} stroke-width="0.32" />
        <text x={p.x+p.w/2} y={p.z+p.d/2} dominant-baseline="middle" text-anchor="middle" font-size="1" fill="white">{i+1}</text>
      {/each}
    </svg>
    <div class="actions">
      {#each draft.platforms as p, i}
        <button type="button" class="btn" aria-pressed={selected === i} onclick={() => { selected = i; }}>{i+1} · {p.kind === 'finish' ? t('pc_finish') : p.kind === 'checkpoint' ? t('pc_check') : t('pc_plain')}</button>
      {/each}
    </div>
    <fieldset disabled={!may || busy}>
      <legend>{t('pc_plain')} {selected+1}</legend>
      <div class="fields">
        {#each ['x','z','w','d','top'] as k}
          {@const key = k as 'x'|'z'|'w'|'d'|'top'}
          <label>{key === 'x' ? t('gc_x') : key === 'z' ? t('gc_z') : key === 'w' ? t('gc_width') : key === 'd' ? t('gc_depth') : t('pc_top')}
            <input type="number" step="0.25" value={part[key]} onchange={e => numeric(e.currentTarget, n => { part[key] = n; }, part[key])} />
          </label>
        {/each}
        <label>{t('pc_kind')}<select disabled={selected === 0} value={part.kind}
          onchange={e => change(() => { part.kind = e.currentTarget.value as Part['kind']; })}>
          <option value="plain">{t('pc_plain')}</option><option value="checkpoint">{t('pc_check')}</option><option value="finish">{t('pc_finish')}</option>
        </select></label>
        <label>{t('pc_motion')}<select disabled={selected === 0} value={part.move?.axis ?? ''}
          onchange={e => change(() => { const axis = e.currentTarget.value;
            part.move = axis === 'x' || axis === 'z' ? { axis, amp: part.move?.amp ?? 2, period: part.move?.period ?? 4 } : null; })}>
          <option value="">—</option><option value="x">X</option><option value="z">Z</option>
        </select></label>
        {#if part.move}
          <label>{t('pc_amp')}<input type="number" min={L.minAmp} max={L.maxAmp} step="0.25" value={part.move.amp}
            onchange={e => numeric(e.currentTarget, n => { if (part.move) part.move.amp = n; }, part.move?.amp ?? 2)} /></label>
          <label>{t('pc_period')}<input type="number" min={L.minPeriod} max={L.maxPeriod} step="0.25" value={part.move.period}
            onchange={e => numeric(e.currentTarget, n => { if (part.move) part.move.period = n; }, part.move?.period ?? 4)} /></label>
        {/if}
      </div>
      <div class="actions">
        <button type="button" class="btn" disabled={draft.platforms.length >= L.platforms} onclick={add}>{t('pc_add')}</button>
        <button type="button" class="btn" disabled={selected === 0 || draft.platforms.length <= 2}
          onclick={() => change(() => { draft.platforms.splice(selected,1); selected--; })}>{t('gc_remove')}</button>
      </div>
    </fieldset>
    {#if !valid}<p role="status">{t('pc_invalid')}</p>{/if}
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
  fieldset,input,select { min-width:0; max-width:100%; color:inherit }
  input,select { padding:8px; background:var(--bg-2); border:1px solid var(--border); border-radius:6px }
  svg { width:100%; height:200px; background:var(--bg-2) }
  button[aria-pressed=true] { outline:2px solid currentColor; outline-offset:1px }
  strong { overflow-wrap:anywhere }
</style>
