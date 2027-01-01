<script lang="ts">
  // client/js/core/workspace/FormsPart.svelte — the forms of a channel (D10-20-06): the list, making or changing one,
  // answering it, and what came of it for its maker. Each view asks the server; what may be done comes from it. Each
  // change of what a form asks keeps it as it was (D10-20-10); an earlier version comes back into the editor, kept when saved.
  import { localeTag, t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.js';
  import { confirmProductAction } from '../product-dialog.ts';
  import { editHistory, undoKeys } from '../undo/edit-history.svelte.ts';
  import {
    KINDS, answersToSend, blankDraft, blankQuestion, draftOf, hasOptions, kindName, refusalOf, toSend,
    type Answer, type Draft, type Form, type FormRow, type Kind, type Result,
  } from './forms.ts';

  interface Props { channelId: string; changed: number }
  let { channelId, changed }: Props = $props();

  type Reply = { status: number; body: Record<string, unknown> };
  let rows = $state<FormRow[]>([]);
  let may = $state({ write: false, moderate: false });
  let loaded = $state(false);
  let view = $state<'list' | 'edit' | 'answer' | 'results'>('list');
  let draft = $state<Draft | null>(null);
  let form = $state<Form | null>(null);
  let given = $state<Record<string, Answer | undefined>>({});
  let results = $state<{ anonymous: boolean; responses: number; questions: Result[] } | null>(null);
  let busy = $state(false);
  let problem = $state('');
  let said = $state('');
  // Every change of the form being made can be undone and redone (D10-20-09).
  const history = editHistory(() => draft, (was) => { draft = was; });
  const onKeydown = undoKeys(history);
  function edit(d: Draft): void { draft = d; view = 'edit'; versions = null; history.reset(); }
  type Earlier = { version: number; title: string; questions: number; savedAt: number };
  /** The earlier versions of the form being changed, when they are shown. */
  let versions = $state<Earlier[] | null>(null);
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);

  const base = (): string => `/api/channels/${encodeURIComponent(channelId)}/forms`;
  async function ask(method: string, path = '', body?: object): Promise<Reply> {
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher) return { status: 0, body: {} };
    try {
      const r = await fetcher(`${base()}${path}`, body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
      return { status: [502, 503, 504].includes(r.status) ? 0 : r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (r: Reply): boolean => r.status >= 200 && r.status < 300;
  const fail = (r: Reply, questions: Array<{ id: string; label: string }> = []): void => { said = ''; problem = refusalOf(r.status, r.body.code, r.body.at, questions); };

  async function list(): Promise<void> {
    const r = await ask('GET');
    loaded = true;
    if (!ok(r)) return fail(r);
    rows = (r.body.forms as FormRow[]) ?? [];
    may = (r.body.may as typeof may) ?? may;
  }
  // The list again when somebody changed a form here, or another channel is open.
  $effect(() => { void channelId; void changed; if (view === 'list') void list(); });

  // The list is read again by the effect above once the view is the list.
  function back(): void { view = 'list'; draft = null; form = null; results = null; given = {}; problem = ''; }

  async function openForm(id: string, then: 'answer' | 'edit'): Promise<void> {
    problem = ''; said = '';
    const r = await ask('GET', `/${encodeURIComponent(id)}`);
    if (!ok(r)) return fail(r);
    form = r.body as unknown as Form;
    if (then === 'edit') { edit(draftOf(form)); return; }
    given = { ...(form.mine?.answers ?? {}) };
    view = 'answer';
  }

  async function save(): Promise<void> {
    if (!draft) return;
    busy = true; problem = '';
    const body = toSend(draft);
    const r = draft.id ? await ask('PUT', `/${encodeURIComponent(draft.id)}`, body) : await ask('POST', '', body);
    busy = false;
    if (!ok(r)) return fail(r, body.questions);
    said = t('fm_saved', 'Form kaydedildi.');
    back();
  }

  async function showVersions(): Promise<void> {
    if (!draft?.id) return;
    if (versions) { versions = null; return; }
    const r = await ask('GET', `/${encodeURIComponent(draft.id)}/versions`);
    if (!ok(r)) return fail(r);
    versions = Array.isArray(r.body.versions) ? r.body.versions as Earlier[] : [];
  }
  /** That version in the editor, as a step that can be undone; kept only when saved, as any change. */
  async function bringBack(version: number): Promise<void> {
    if (!draft?.id) return;
    const id = draft.id;
    const r = await ask('GET', `/${encodeURIComponent(id)}/versions/${version}`);
    if (!ok(r)) return fail(r);
    if (draft?.id !== id) return;
    const was = r.body as unknown as Pick<Form, 'title' | 'description' | 'anonymous' | 'questions'>;
    draft = draftOf({ id, closed: false, runs: true, mine: null, title: String(was.title ?? ''), description: String(was.description ?? ''), anonymous: was.anonymous === true, questions: Array.isArray(was.questions) ? was.questions : [] });
    versions = null; problem = '';
    said = t('fm_version_back');
  }

  async function answer(): Promise<void> {
    if (!form) return;
    busy = true; problem = '';
    const r = await ask('PUT', `/${encodeURIComponent(form.id)}/response`, { answers: answersToSend(form.questions, given) });
    busy = false;
    if (!ok(r)) return fail(r, form.questions);
    said = t('fm_answered', 'Yanıtın kaydedildi. Form açık kaldıkça değiştirebilirsin.');
    form = { ...form, mine: { answers: r.body.answers as Record<string, Answer> } };
  }

  async function withdraw(): Promise<void> {
    if (!form) return;
    const r = await ask('DELETE', `/${encodeURIComponent(form.id)}/response`);
    if (!ok(r)) return fail(r);
    form = { ...form, mine: null }; given = {};
    said = t('fm_withdrawn', 'Yanıtın geri alındı.');
  }

  async function setClosed(row: FormRow, closed: boolean): Promise<void> {
    const r = await ask('PUT', `/${encodeURIComponent(row.id)}`, { closed });
    if (!ok(r)) return fail(r);
    said = closed ? t('fm_closed_now', 'Form kapandı; yeni yanıt alınmıyor.') : t('fm_opened_now', 'Form yeniden açıldı.');
    void list();
  }

  async function remove(row: FormRow): Promise<void> {
    const sure = await confirmProductAction({
      title: t('fm_remove_title', 'Form silinsin mi?'),
      message: t('fm_remove_body', '{title} formu ve verilen bütün yanıtlar silinecek. Bu geri alınamaz.', { title: row.title }),
      confirmLabel: t('fm_remove', 'Formu sil'), tone: 'danger',
    });
    if (!sure) return;
    const r = await ask('DELETE', `/${encodeURIComponent(row.id)}`);
    if (!ok(r)) return fail(r);
    said = t('fm_removed', 'Form silindi.');
    void list();
  }

  async function showResults(row: FormRow): Promise<void> {
    problem = '';
    const r = await ask('GET', `/${encodeURIComponent(row.id)}/results`);
    if (!ok(r)) return fail(r);
    results = r.body as unknown as typeof results;
    form = { id: row.id, title: row.title, description: row.description, questions: [], anonymous: row.anonymous, closed: row.closed, runs: true, mine: null };
    view = 'results';
  }

  /** The answers as a table, saved on this device. */
  async function download(): Promise<void> {
    if (!form) return;
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    const r = await fetcher?.(`${base()}/${encodeURIComponent(form.id)}/results.csv`, { method: 'GET' }).catch(() => null);
    if (!r?.ok) return fail({ status: r?.status ?? 0, body: {} });
    const href = URL.createObjectURL(await r.blob());
    const link = Object.assign(document.createElement('a'), { href, download: `${form.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'form'}.csv` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  function moveQuestion(i: number, by: -1 | 1): void {
    if (!draft) return;
    const j = i + by;
    const qs = [...draft.questions];
    [qs[i], qs[j]] = [qs[j]!, qs[i]!];
    draft.questions = qs;
  }
  function toggleChoice(qid: string, option: string, on: boolean): void {
    const now = Array.isArray(given[qid]) ? given[qid] as string[] : [];
    given[qid] = on ? [...now, option] : now.filter((o) => o !== option);
  }
  const share = (n: number, of: number): string => (of ? `${Math.round((n / of) * 100)}%` : '0%');
</script>

<svelte:window onkeydown={(e) => { if (view === 'edit') onKeydown(e); }} />

<section class="fm" aria-label={t('fm_title', 'Formlar')}>
  {#if problem}<p class="fm-problem" role="alert">{problem}</p>{/if}
  <p class="fm-said" role="status" aria-live="polite">{said}</p>

  {#if view === 'list'}
    {#if may.write}<div class="fm-row"><button type="button" class="main" onclick={() => { edit(blankDraft()); problem = ''; said = ''; }}>{t('fm_new', '+ Yeni form')}</button></div>{/if}
    {#if loaded && !rows.length}<p class="fm-muted">{t('fm_none', 'Bu kanalda henüz form yok.')}</p>{/if}
    <ul class="fm-list">
      {#each rows as row (row.id)}
        <li>
          <div><strong>{row.title}</strong>
            <small>{t('fm_count', '{n} soru · {m} yanıt', { n: String(row.questionCount), m: String(row.responses) })}{#if row.closed} · {t('fm_closed', 'Kapalı')}{/if}{#if row.anonymous} · {t('fm_anonymous_short', 'İsimsiz')}{/if}{#if row.answered} · {t('fm_you_answered', 'Yanıtladın')}{/if}</small></div>
          <div class="fm-row">
            <button type="button" onclick={() => void openForm(row.id, 'answer')}>{row.closed || !may.write ? t('fm_look', 'Gör') : row.answered ? t('fm_change_answer', 'Yanıtını değiştir') : t('fm_answer', 'Yanıtla')}{" "}<span class="fm-sr">{row.title}</span></button>
            {#if row.runs}
              <button type="button" onclick={() => void showResults(row)}>{t('fm_results', 'Sonuçlar')}{" "}<span class="fm-sr">{row.title}</span></button>
              <button type="button" onclick={() => void openForm(row.id, 'edit')}>{t('fm_edit', 'Düzenle')}{" "}<span class="fm-sr">{row.title}</span></button>
              <button type="button" onclick={() => void setClosed(row, !row.closed)}>{row.closed ? t('fm_reopen', 'Yeniden aç') : t('fm_close', 'Kapat')}{" "}<span class="fm-sr">{row.title}</span></button>
              <button type="button" class="danger" onclick={() => void remove(row)}>{t('fm_delete', 'Sil')}{" "}<span class="fm-sr">{row.title}</span></button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>

  {:else if view === 'edit' && draft}
    <form class="fm-edit" onsubmit={(e) => { e.preventDefault(); void save(); }}>
      <label>{t('fm_form_title', 'Formun adı')}<input bind:value={draft.title} maxlength="120" required /></label>
      <label>{t('fm_description', 'Açıklama')}<textarea bind:value={draft.description} maxlength="2000" rows="2"></textarea></label>
      <label class="fm-check"><input type="checkbox" bind:checked={draft.anonymous} />{t('fm_anonymous', 'Kim yanıtladı gösterilmesin')}</label>
      <p class="fm-muted">{t('fm_anonymous_help', 'İsimsiz formda sonuçlarda ve tabloda ad ve saat yer almaz. Birisi yanıtladıktan sonra sorular ve bu seçim değiştirilemez.')}</p>
      <ol class="fm-questions">
        {#each draft.questions as q, i (q.id)}
          <li>
            <fieldset>
              <legend>{t('fm_question_n', 'Soru {n}', { n: String(i + 1) })}</legend>
              <label>{t('fm_question', 'Soru')}<input bind:value={q.label} maxlength="200" /></label>
              <label>{t('fm_kind', 'Yanıt türü')}<select bind:value={q.kind}>{#each KINDS as k (k)}<option value={k}>{kindName(k as Kind)}</option>{/each}</select></label>
              {#if hasOptions(q.kind)}<label>{t('fm_options', 'Seçenekler (her satıra bir tane)')}<textarea bind:value={q.optionsText} rows="3"></textarea></label>{/if}
              <label class="fm-check"><input type="checkbox" bind:checked={q.required} />{t('fm_required', 'Yanıtlanması gerekli')}</label>
              <div class="fm-row">
                <button type="button" disabled={i === 0} onclick={() => moveQuestion(i, -1)}>{t('fm_up', 'Yukarı')}{" "}<span class="fm-sr">{i + 1}</span></button>
                <button type="button" disabled={i === draft.questions.length - 1} onclick={() => moveQuestion(i, 1)}>{t('fm_down', 'Aşağı')}{" "}<span class="fm-sr">{i + 1}</span></button>
                <button type="button" class="danger" disabled={draft.questions.length === 1} onclick={() => { draft!.questions = draft!.questions.filter((x) => x.id !== q.id); }}>{t('fm_remove_question', 'Soruyu çıkar')}{" "}<span class="fm-sr">{i + 1}</span></button>
              </div>
            </fieldset>
          </li>
        {/each}
      </ol>
      {#if versions}
        <section class="fm-versions" aria-label={t('pg_versions')} data-testid="form-versions">
          {#if !versions.length}<p class="fm-muted">{t('gc_no_versions')}</p>{/if}
          <ul>
            {#each versions as one (one.version)}
              <li>
                <span>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}
                  <small>{t('fm_version_row', undefined, { title: one.title, n: one.questions })}</small></span>
                <button type="button" onclick={() => void bringBack(one.version)}>{t('pg_bring_back')}</button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      <div class="fm-row">
        <button type="button" disabled={draft.questions.length >= 30} onclick={() => { draft!.questions = [...draft!.questions, blankQuestion()]; }}>{t('fm_add_question', '+ Soru ekle')}</button>
        <button type="button" onclick={back}>{t('cancel')}</button>
        {#if draft.id}<button type="button" aria-expanded={!!versions} onclick={() => void showVersions()}>{t('pg_versions')}</button>{/if}
        <button type="button" disabled={!history.canUndo} aria-keyshortcuts="Control+Z Meta+Z" onclick={() => history.undo()}>{t('wr_undo')}</button>
        <button type="button" disabled={!history.canRedo} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onclick={() => history.redo()}>{t('wr_redo')}</button>
        <button type="submit" class="main" disabled={busy || !draft.title.trim()}>{t('fm_save', 'Formu kaydet')}</button>
      </div>
    </form>

  {:else if view === 'answer' && form}
    <form class="fm-edit" onsubmit={(e) => { e.preventDefault(); void answer(); }}>
      <h3>{form.title}</h3>
      {#if form.description}<p class="fm-description">{form.description}</p>{/if}
      {#if form.anonymous}<p class="fm-muted">{t('fm_anonymous_note', 'Bu formda kim yanıtladı gösterilmez.')}</p>{:else}<p class="fm-muted">{t('fm_named_note', 'Formu yapan ve mesajları yönetenler yanıtını adınla görür.')}</p>{/if}
      {#if form.closed}<p class="fm-muted">{t('fm_closed_note', 'Bu form kapandı.')}</p>{/if}
      {#each form.questions as q (q.id)}
        <fieldset disabled={form.closed || !may.write}>
          <legend>{q.label}{#if q.required} <span aria-hidden="true">*</span><span class="fm-sr">{t('fm_required', 'Yanıtlanması gerekli')}</span>{/if}</legend>
          {#if q.kind === 'short'}<input aria-label={q.label} maxlength="300" value={typeof given[q.id] === 'string' ? given[q.id] : ''} oninput={(e) => { given[q.id] = (e.currentTarget as HTMLInputElement).value; }} />
          {:else if q.kind === 'long'}<textarea aria-label={q.label} maxlength="4000" rows="3" value={typeof given[q.id] === 'string' ? given[q.id] as string : ''} oninput={(e) => { given[q.id] = (e.currentTarget as HTMLTextAreaElement).value; }}></textarea>
          {:else if q.kind === 'choice'}{#each q.options as o (o)}<label class="fm-check"><input type="radio" name={`fm-${q.id}`} checked={given[q.id] === o} onchange={() => { given[q.id] = o; }} />{o}</label>{/each}
          {:else if q.kind === 'choices'}{#each q.options as o (o)}<label class="fm-check"><input type="checkbox" checked={Array.isArray(given[q.id]) && (given[q.id] as string[]).includes(o)} onchange={(e) => toggleChoice(q.id, o, (e.currentTarget as HTMLInputElement).checked)} />{o}</label>{/each}
          {:else}<div class="fm-scale" role="radiogroup" aria-label={q.label}>{#each [1, 2, 3, 4, 5] as n (n)}<label class="fm-check"><input type="radio" name={`fm-${q.id}`} checked={given[q.id] === n} onchange={() => { given[q.id] = n; }} />{n}</label>{/each}</div>{/if}
        </fieldset>
      {/each}
      <div class="fm-row">
        <button type="button" onclick={back}>{t('fm_back', 'Formlara dön')}</button>
        {#if form.mine && !form.closed}<button type="button" class="danger" onclick={() => void withdraw()}>{t('fm_withdraw', 'Yanıtımı geri al')}</button>{/if}
        {#if !form.closed && may.write}<button type="submit" class="main" disabled={busy}>{form.mine ? t('fm_send_again', 'Yanıtı güncelle') : t('fm_send', 'Yanıtı gönder')}</button>{/if}
      </div>
    </form>

  {:else if view === 'results' && results && form}
    <h3>{form.title}</h3>
    <p class="fm-muted">{t('fm_responses', '{n} yanıt', { n: String(results.responses) })}{#if results.anonymous} · {t('fm_anonymous_short', 'İsimsiz')}{/if}</p>
    {#each results.questions as r (r.id)}
      <section class="fm-result" aria-label={r.label}>
        <h4>{r.label}</h4>
        {#if 'counts' in r}
          <ul>{#each Object.entries(r.counts) as [o, c] (o)}<li><span>{o}</span><meter min="0" max={results.responses || 1} value={c}></meter><span>{c} · {share(c, results.responses)}</span></li>{/each}</ul>
          {#if r.kind === 'scale' && r.average !== null}<p>{t('fm_average', 'Ortalama: {n}', { n: String(r.average) })}</p>{/if}
        {:else}
          {#if !r.texts.length}<p class="fm-muted">{t('fm_no_texts', 'Henüz yazılı yanıt yok.')}</p>{/if}
          <ul>{#each r.texts as x, i (i)}<li>{x.text}{#if x.by}<small>{" "}— {x.by}</small>{/if}</li>{/each}</ul>
        {/if}
      </section>
    {/each}
    <div class="fm-row">
      <button type="button" onclick={back}>{t('fm_back', 'Formlara dön')}</button>
      <button type="button" class="main" onclick={() => void download()}>{t('fm_download', 'Tablo olarak indir (CSV)')}</button>
    </div>
  {/if}
</section>

<style>
  .fm { display: grid; gap: 10px; }
  .fm-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .fm-list li { display: grid; gap: 6px; padding: 8px; border: 1px solid var(--border); border-radius: var(--radius-control); }
  .fm-list small, .fm-muted { display: block; color: var(--text-muted); font-size: var(--text-sm); margin: 0; }
  .fm-row { display: flex; flex-wrap: wrap; gap: 6px; }
  .fm-versions ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .fm-versions li { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
  .fm-versions small { display: block; color: var(--text-muted); }
  .fm-edit { display: grid; gap: 10px; }
  label { display: grid; gap: 4px; color: var(--text-secondary); font-size: var(--text-sm); }
  .fm-check { display: flex; gap: 6px; align-items: center; color: var(--text-primary); }
  input:not([type='checkbox']):not([type='radio']), textarea, select, button { font: inherit; color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-control); }
  input:not([type='checkbox']):not([type='radio']), textarea, select { padding: 6px 8px; background: var(--bg-input); min-width: 0; }
  button { min-height: 32px; padding: 5px 11px; background: var(--bg-3); cursor: pointer; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .main { color: var(--text-on-solid); background: var(--brand-ink); border-color: transparent; font-weight: 700; }
  .danger { color: var(--danger-text); background: var(--danger-bg); }
  .fm-questions { margin: 0; padding-left: 20px; display: grid; gap: 8px; }
  fieldset { display: grid; gap: 8px; margin: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-control); }
  legend { font-weight: 700; padding: 0 4px; }
  .fm-scale { display: flex; gap: 10px; }
  .fm-description { white-space: pre-wrap; margin: 0; }
  .fm-result ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .fm-result li { display: grid; grid-template-columns: minmax(80px, 1fr) 2fr auto; gap: 8px; align-items: center; font-size: var(--text-sm); overflow-wrap: anywhere; }
  .fm-result h4 { margin: 6px 0; }
  meter { width: 100%; }
  .fm-problem { color: var(--danger-text); margin: 0; }
  .fm-said { margin: 0; font-size: var(--text-sm); }
  .fm-said:empty { display: none; }
  .fm-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
