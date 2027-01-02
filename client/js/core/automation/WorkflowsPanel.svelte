<script lang="ts">
  // Workflows of a community (D10-15): list, block editor, test, history, versions, templates, import and export.
  // The server checks everything again (routes/automation.ts); this panel only helps to make something it accepts.
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { onMount } from 'svelte';
  import { apiFetch } from '../api-fetch.js';
  import { getAPI } from '../globals.js';
  import { confirmProductAction } from '../product-dialog.ts';
  import StepList from './StepList.svelte';
  import { editHistory, undoKeys } from '../undo/edit-history.svelte.ts';
  import { blankDefinition, cleanTrigger, countSteps, freshIds, TRIGGERS, FIELDS, type Definition, type RunView, type Workflow } from './workflow-model';

  interface Row { _id: string; name?: string }
  interface Props { serverId: string; channels: Row[]; roles: Row[] }
  let { serverId, channels, roles }: Props = $props();

  let list = $state<Workflow[]>([]); let limit = $state(25); let loading = $state(true);
  let templates = $state<Array<{ key: string; name: string; definition: Definition }>>([]);
  /** Templates come from the server in English; their names are shown in the person's language. */
  function templateName(tp: { key: string; name: string }): string {
    switch (tp.key) {
      case 'welcome': return t('wf_tpl_welcome', 'Yeni üyeleri karşıla');
      case 'keyword-reply': return t('wf_tpl_keyword_reply', 'Bir soruyu yanıtla');
      case 'command-bot': return t('wf_tpl_command_bot', 'Bir komutu yanıtla (bot)');
      case 'role-on-join': return t('wf_tpl_role_on_join', 'Katılınca rol ver');
      case 'daily-reminder': return t('wf_tpl_daily_reminder', 'Günlük hatırlatma');
      case 'react-to-announcements': return t('wf_tpl_react_announcements', 'Duyurulara tepki ver');
      default: return tp.name;
    }
  }
  let error = $state(''); let notice = $state(''); let busy = $state(false);
  // The workflow being edited: null id is a new one.
  // The workflow being edited (a null id is a new one). It stays set when the editor closes, so that nothing in the
  // closing editor reads a workflow that is gone; `editorOpen` says whether it is shown.
  let editing = $state<{ id: string | null; name: string; version: number; definition: Definition }>({ id: null, name: '', version: 0, definition: blankDefinition() });
  let editorOpen = $state(false);
  let vars = $state<Array<{ k: string; v: string }>>([]);
  let runs = $state<RunView[] | null>(null); let runsOf = $state('');
  let versions = $state<Array<{ version: number; name: string; savedAt: number }> | null>(null);
  let result = $state<RunView | null>(null);
  let sampleText = $state(''); let sampleName = $state('');
  let importText = $state('');
  // Every change in the editor can be undone and redone (D10-20-09); saving keeps what is shown.
  const history = editHistory(
    () => ({ name: editing.name, definition: editing.definition, vars }),
    (was) => { editing = { ...editing, name: was.name, definition: was.definition }; vars = was.vars; },
  );
  const onKeydown = undoKeys(history);

  const base = (): string => `${getAPI()}/api/servers/${encodeURIComponent(serverId)}/automation`;
  const json = (method: string, body?: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  function errorText(code: unknown): string {
    switch (code) {
      case 'NO_PERMISSION': return t('wf_err_permission');
      case 'CHANNEL_NOT_FOUND': case 'CHANNEL_INVALID': return t('wf_err_channel');
      case 'CHANNEL_HERE_INVALID': return t('wf_err_here', 'Mesajın yazıldığı kanal yalnız bir mesaj ya da tepkiyle başlayan iş akışında seçilebilir.');
      case 'ROLE_NOT_FOUND': case 'ROLE_INVALID': return t('wf_err_role');
      case 'ROLE_ABOVE_YOU': case 'ROLE_ABOVE_AUTHOR': return t('wf_err_role_above');
      case 'MEMBER_ABOVE_AUTHOR': return t('wf_err_member_above');
      case 'TOO_MANY_WORKFLOWS': return t('wf_err_too_many');
      case 'VERSION_CONFLICT': return t('wf_err_conflict');
      case 'SPAM_LIMIT': case 'DUPLICATE_TEXT': case 'RATE_LIMITED': return t('wf_err_spam');
      case 'TEXT_INVALID': case 'TEXT_EMPTY': return t('wf_err_text');
      case 'CONTENT_REFUSED': return t('wf_err_content');
      case 'AUTHOR_LOST_RIGHTS': return t('wf_err_author');
      case 'FORMAT_INVALID': return t('wf_err_format');
      case 'SCHEDULE_INVALID': return t('wf_err_schedule');
      case 'FAILURES': return t('wf_err_failures');
      default: return t('wf_err_other', undefined, { code: String(code ?? '?') });
    }
  }
  function triggerName(type: string): string {
    switch (type) {
      case 'message.created': return t('wf_tr_message');
      case 'member.joined': return t('wf_tr_join');
      case 'reaction.added': return t('wf_tr_reaction');
      case 'schedule': return t('wf_tr_schedule');
      default: return t('wf_tr_manual');
    }
  }
  function statusName(s: string): string {
    switch (s) {
      case 'done': return t('wf_run_done');
      case 'failed': return t('wf_run_failed');
      case 'waiting': return t('wf_run_waiting');
      case 'cancelled': return t('wf_run_cancelled');
      default: return t('wf_run_running');
    }
  }

  async function call<T>(url: string, init?: RequestInit): Promise<T | null> {
    busy = true; error = '';
    try {
      const res = await apiFetch(url, init);
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) { error = errorText(body.error); return null; }
      return body as T;
    } catch { error = t('wf_err_other', undefined, { code: 'NETWORK' }); return null; }
    finally { busy = false; }
  }

  // Only the first load shows the loading line; a reload after a change keeps the list or the editor in view.
  async function load(): Promise<void> {
    const [w, tp] = await Promise.all([
      call<{ workflows: Workflow[]; limit: number }>(`${base()}/workflows`),
      call<{ templates: typeof templates }>(`${base()}/templates`),
    ]);
    if (w) { list = w.workflows; limit = w.limit; }
    if (tp) templates = tp.templates;
    loading = false;
  }

  function open(w: { id: string | null; name: string; version?: number; definition: Definition }): void {
    const d = structuredClone($state.snapshot(w.definition)) as Definition;
    editing = { id: w.id, name: w.name, version: w.version ?? 0, definition: { ...d, steps: w.id ? d.steps : freshIds(d.steps) } };
    vars = Object.entries(d.variables ?? {}).map(([k, v]) => ({ k, v }));
    result = null; versions = null; notice = ''; editorOpen = true;
    history.reset();
  }

  function definitionOf(e: typeof editing): Definition {
    const variables: Record<string, string> = {};
    for (const { k, v } of vars) if (k.trim()) variables[k.trim()] = v;
    return { trigger: cleanTrigger(e.definition.trigger), variables, steps: $state.snapshot(e.definition.steps) as Definition['steps'] };
  }

  async function save(): Promise<void> {
    const body = { name: editing.name.trim(), definition: definitionOf(editing), version: editing.version || undefined };
    const out = editing.id
      ? await call<{ workflow: Workflow }>(`${base()}/workflows/${encodeURIComponent(editing.id)}`, json('PUT', body))
      : await call<{ workflow: Workflow }>(`${base()}/workflows`, json('POST', body));
    if (!out) return;
    notice = editing.id ? t('wf_saved_version', undefined, { version: out.workflow.version }) : t('wf_made_paused');
    editing = { id: out.workflow.id, name: out.workflow.name, version: out.workflow.version, definition: editing.definition };
    await load();
  }

  async function test(): Promise<void> {
    if (!editing.id) return;
    const out = await call<{ run: RunView }>(`${base()}/workflows/${encodeURIComponent(editing.id)}/run`,
      json('POST', { test: true, sample: { 'message.content': sampleText, 'member.name': sampleName } }));
    if (out) result = out.run;
  }

  async function runNow(w: Workflow): Promise<void> {
    const out = await call<{ run: RunView }>(`${base()}/workflows/${encodeURIComponent(w.id)}/run`, json('POST', {}));
    if (out) notice = `${w.name}: ${statusName(out.run.status)}${out.run.code ? ` · ${errorText(out.run.code)}` : ''}`;
  }

  async function setPaused(w: Workflow, paused: boolean): Promise<void> {
    if (await call(`${base()}/workflows/${encodeURIComponent(w.id)}/pause`, json('POST', { paused }))) await load();
  }

  async function remove(w: Workflow): Promise<void> {
    if (!await confirmProductAction({ title: t('wf_delete_title'), message: t('wf_delete_body', undefined, { name: w.name }), confirmLabel: t('delete'), tone: 'danger' })) return;
    if (await call(`${base()}/workflows/${encodeURIComponent(w.id)}`, json('DELETE'))) { if (editing.id === w.id) editorOpen = false; await load(); }
  }

  async function showRuns(w: Workflow): Promise<void> {
    const out = await call<{ runs: RunView[] }>(`${base()}/workflows/${encodeURIComponent(w.id)}/runs`);
    if (out) { runs = out.runs; runsOf = w.id; }
  }

  async function cancelRun(id: string): Promise<void> {
    if (await call(`${base()}/workflows/${encodeURIComponent(runsOf)}/runs/${encodeURIComponent(id)}/cancel`, json('POST'))) {
      const w = list.find((x) => x.id === runsOf); if (w) await showRuns(w);
    }
  }

  async function showVersions(): Promise<void> {
    if (!editing.id) return;
    const out = await call<{ versions: Array<{ version: number; name: string; savedAt: number }> }>(`${base()}/workflows/${encodeURIComponent(editing.id)}/versions`);
    if (out) versions = out.versions;
  }

  async function restore(version: number): Promise<void> {
    if (!editing.id) return;
    const out = await call<{ workflow: Workflow }>(`${base()}/workflows/${encodeURIComponent(editing.id)}/restore`, json('POST', { version }));
    if (out) { open(out.workflow); notice = t('wf_saved_version', undefined, { version: out.workflow.version }); await load(); }
  }

  async function exportOne(w: Workflow): Promise<void> {
    const doc = await call<unknown>(`${base()}/workflows/${encodeURIComponent(w.id)}/export`);
    if (!doc) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${w.name.replace(/[^\w-]+/g, '_').slice(0, 40) || 'workflow'}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  async function importDoc(): Promise<void> {
    let doc: unknown;
    try { doc = JSON.parse(importText); } catch { error = errorText('FORMAT_INVALID'); return; }
    if (await call(`${base()}/import`, json('POST', doc))) { importText = ''; notice = t('wf_made_paused'); await load(); }
  }

  function toggleChannel(id: string, on: boolean): void {
    const set = new Set(editing.definition.trigger.channelIds ?? []);
    if (on) set.add(id); else set.delete(id);
    editing.definition.trigger.channelIds = [...set];
  }

  onMount(() => { void load(); });
</script>

<svelte:window onkeydown={(e) => { if (editorOpen) onKeydown(e); }} />

<article class="wf" aria-labelledby="wf-heading">
  <h3 id="wf-heading">{t('wf_title')}</h3>
  <p class="state">{t('wf_about')}</p>
  {#if error}<p class="state error" role="alert">{error}</p>{/if}
  {#if notice}<p class="state success" role="status">{notice}</p>{/if}
  {#if loading}<p class="state" aria-live="polite">{t('sp_loading')}</p>{:else if !editorOpen}
    <div class="list">
      {#each list as w (w.id)}
        <div class="item">
          <span><strong>{w.name}</strong><small>{triggerName(w.definition.trigger.type)} · {w.paused ? `${t('wf_paused')}${w.pauseReason && w.pauseReason !== 'BY_PERSON' ? ` · ${errorText(w.pauseReason)}` : ''}` : t('wf_on')} · v{w.version}</small></span>
          <span class="actions">
            <button disabled={busy} onclick={() => open(w)}>{t('edit')}</button>
            <button disabled={busy} onclick={() => void setPaused(w, !w.paused)}>{w.paused ? t('wf_turn_on') : t('wf_pause')}</button>
            {#if w.definition.trigger.type === 'manual' && !w.paused}<button disabled={busy} onclick={() => void runNow(w)}>{t('cmd_run')}</button>{/if}
            <button disabled={busy} onclick={() => void showRuns(w)}>{t('wf_history')}</button>
            <button disabled={busy} onclick={() => void exportOne(w)}>{t('wf_export')}</button>
            <button class="danger" disabled={busy} onclick={() => void remove(w)}>{t('delete')}</button>
          </span>
          {#if runs && runsOf === w.id}
            <ol class="runs" aria-label={t('wf_history')}>
              {#each runs as r (r.id)}
                <li><strong>{statusName(r.status)}</strong>{#if r.test}{' · '}{t('wf_test')}{/if}{#if r.startedAt}{' · '}{new Date(r.startedAt).toLocaleString(localeTag())}{/if}{#if r.code}{' · '}{errorText(r.code)}{/if}
                  {#if r.status === 'waiting'}<button disabled={busy} onclick={() => void cancelRun(r.id)}>{t('cancel')}</button>{/if}
                  <small>{r.log.map((l) => `${l.stepId}:${l.detail}`).join(' → ')}</small></li>
              {:else}<li>{t('wf_no_runs')}</li>{/each}
            </ol>
          {/if}
        </div>
      {:else}<p class="state">{t('wf_none')}</p>{/each}
    </div>
    {#if list.length < limit}
      <div class="form row">
        <button disabled={busy} onclick={() => open({ id: null, name: t('wf_new_name'), definition: blankDefinition() })}>+ {t('wf_new')}</button>
        {#each templates as tp (tp.key)}<button disabled={busy} onclick={() => open({ id: null, name: templateName(tp), definition: tp.definition })}>{templateName(tp)}</button>{/each}
      </div>
      <details><summary>{t('wf_import')}</summary><div class="form"><textarea bind:value={importText} rows="4" aria-label={t('wf_import')} placeholder={'{"format":"bridge.automation/1", …}'}></textarea><button disabled={busy || !importText.trim()} onclick={() => void importDoc()}>{t('wf_import')}</button></div></details>
    {:else}<p class="state">{t('wf_err_too_many')}</p>{/if}
  {:else}
    <div class="editor">
      <label>{t('wf_name')}<input bind:value={editing.name} maxlength="80" /></label>
      <fieldset><legend>{t('wf_when')}</legend>
        <select bind:value={editing.definition.trigger.type} aria-label={t('wf_when')}>{#each TRIGGERS as tr}<option value={tr}>{triggerName(tr)}</option>{/each}</select>
        {#if editing.definition.trigger.type === 'message.created' || editing.definition.trigger.type === 'reaction.added'}
          <div class="events"><small>{t('wf_only_channels')}</small>{#each channels as c (c._id)}<label><input type="checkbox" checked={(editing.definition.trigger.channelIds ?? []).includes(c._id)} onchange={(e) => toggleChannel(c._id, (e.currentTarget as HTMLInputElement).checked)} />#{c.name ?? c._id}</label>{/each}</div>
        {/if}
        {#if editing.definition.trigger.type === 'reaction.added'}<input bind:value={editing.definition.trigger.emoji} maxlength="32" aria-label={t('emoji')} placeholder={t('wf_any_emoji')} />{/if}
        {#if editing.definition.trigger.type === 'schedule'}
          <div class="form row">
            <label>{t('wf_every_minutes')}<input type="number" min="15" max="10080" bind:value={editing.definition.trigger.everyMinutes} oninput={() => { editing.definition.trigger.dailyAt = undefined; }} /></label>
            <label>{t('wf_daily_utc')}<input type="time" bind:value={editing.definition.trigger.dailyAt} oninput={() => { editing.definition.trigger.everyMinutes = undefined; }} /></label>
          </div>
        {/if}
      </fieldset>
      <fieldset><legend>{t('wf_variables')}</legend>
        {#each vars as row, i (i)}<div class="form row"><input bind:value={row.k} maxlength="24" aria-label={t('wf_var_name')} /><input bind:value={row.v} maxlength="500" aria-label={t('wf_var_value')} /><button class="danger" onclick={() => (vars = vars.filter((_, j) => j !== i))} aria-label={t('delete')}>×</button></div>{/each}
        <button onclick={() => (vars = [...vars, { k: '', v: '' }])}>+ {t('wf_variables')}</button>
        <small>{t('wf_fields', undefined, { fields: FIELDS.map((f) => `{{${f}}}`).join(' ') })}</small>
      </fieldset>
      <fieldset><legend>{t('wf_do')} ({countSteps(editing.definition.steps)} / 60)</legend>
        <StepList bind:steps={editing.definition.steps} {channels} {roles} here={editing.definition.trigger.type === 'message.created' || editing.definition.trigger.type === 'reaction.added'} label={t('wf_do')} />
      </fieldset>
      <div class="actions">
        <button class="primary" disabled={busy || !editing.name.trim()} onclick={() => void save()}>{t('save')}</button>
        <button disabled={busy} onclick={() => { editorOpen = false; versions = null; }}>{t('back')}</button>
        <button disabled={busy || !history.canUndo} aria-keyshortcuts="Control+Z Meta+Z" onclick={() => history.undo()}>{t('wr_undo')}</button>
        <button disabled={busy || !history.canRedo} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onclick={() => history.redo()}>{t('wr_redo')}</button>
        {#if editing.id}<button disabled={busy} onclick={() => void showVersions()}>{t('wf_versions')}</button>{/if}
      </div>
      {#if editing.id}
        <fieldset><legend>{t('wf_test')}</legend>
          <p class="state">{t('wf_test_about')}</p>
          <div class="form row"><input bind:value={sampleText} maxlength="2000" aria-label={t('message')} placeholder={t('message')} /><input bind:value={sampleName} maxlength="80" aria-label={t('wf_sample_name')} placeholder={t('wf_sample_name')} /><button disabled={busy} onclick={() => void test()}>{t('wf_test')}</button></div>
          {#if result}<ol class="runs" aria-live="polite">{#each result.log as l, i (i)}<li class:fail={!l.ok}>{l.stepId} · {l.kind} · {l.ok ? l.detail : errorText(l.detail)}</li>{/each}<li><strong>{statusName(result.status)}</strong>{#if result.code}{' · '}{errorText(result.code)}{/if}</li></ol>{/if}
        </fieldset>
      {/if}
      {#if versions}<ol class="runs" aria-label={t('wf_versions')}>{#each versions as v (v.version)}<li>v{v.version} · {v.name} · {new Date(v.savedAt).toLocaleString(localeTag())} {#if v.version !== editing.version}<button disabled={busy} onclick={() => void restore(v.version)}>{t('wf_restore')}</button>{/if}</li>{/each}</ol>{/if}
    </div>
  {/if}
</article>

<style>
  .wf{display:grid;gap:10px;padding:12px;border:1px solid var(--border-subtle);border-radius:var(--radius-control);background:var(--surface-1)}
  h3{margin:0}.state{margin:0;color:var(--text-2);font-size:var(--type-body-sm)}.error{color:var(--danger)}.success{color:var(--success)}
  .list,.editor{display:grid;gap:8px}.item{display:grid;gap:6px;padding:8px 10px;border:1px solid var(--border-subtle);border-radius:var(--radius-control)}
  .item>span:first-child{display:grid;gap:2px}.item small,.runs small{color:var(--text-muted);overflow-wrap:anywhere}
  .actions,.row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.form{display:grid;gap:6px}
  .runs{margin:0;padding-left:18px;display:grid;gap:4px;font-size:var(--type-caption)}.runs li{display:grid;gap:2px}.fail{color:var(--danger)}
  .events{display:flex;flex-wrap:wrap;gap:6px 12px;color:var(--text-2);font-size:var(--type-caption)}.events label{display:flex;align-items:center;gap:5px}
  fieldset{border:1px solid var(--border-subtle);border-radius:var(--radius-control);padding:8px;display:grid;gap:6px}legend{padding:0 4px;color:var(--text-2)}
  label{display:grid;gap:3px;color:var(--text-2);font-size:var(--type-caption)}
  input,select,textarea,button{min-height:34px;border:1px solid var(--border-subtle);border-radius:var(--radius-control);background:var(--surface-2);color:var(--text-primary);padding:5px 9px;font:inherit}
  button{cursor:pointer}button:disabled{opacity:.5;cursor:not-allowed}.danger{color:var(--danger)}.primary{background:var(--brand);color:var(--text-on-solid)}
  button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
</style>
