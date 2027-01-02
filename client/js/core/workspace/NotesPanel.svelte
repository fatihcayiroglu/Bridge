<!-- client/js/core/workspace/NotesPanel.svelte — a person's own notes (server/routes/notes.ts; D10-11-02, D10-12-01/03).
     Only they read them. What is being written is kept encrypted on this device until it is saved (local-first/page-drafts),
     and a change names the version it was made from, so that another device of theirs is never written over unseen.
     The list and the notes read here are kept encrypted too (local-first/note-cache), and read without a connection. -->
<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { focusTrap } from '../a11y/focusTrap.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { closeExclusivePeers } from '../exclusive-surface.ts';
  import { confirmProductAction } from '../product-dialog.ts';
  import { dropPageDraft, keepPageDraft, readPageDraft, type PageDraft } from '../local-first/page-drafts.ts';
  import { dropCachedNote, keepNote, keepNoteList, readCachedNote, readNoteList } from '../local-first/note-cache.ts';
  import LinkGraph from './LinkGraph.svelte';
  import { parseTags, showTags } from './tags.ts';

  interface Head { id: string; title: string; tags: string[]; version: number; updatedAt: number; snippet?: string }
  interface Note extends Head { body: string }
  interface Graph { nodes: Array<{ id: string; title: string; tags: string[] }>; edges: Array<{ from: string; to: string }>; missing: Array<{ from: string; title: string }> }

  /** Where a draft of a note is kept on the device: one, like one of a channel. */
  const DRAFT_KEY = 'personal-notes';

  let visible = $state(false);
  let notes = $state<Head[]>([]);
  let note = $state<Note | null>(null);
  let draft = $state<PageDraft | null>(null);
  let theirs = $state<Note | null>(null);
  let backlinks = $state<Head[]>([]);
  let versions = $state<Array<{ version: number; title: string; savedAt: number }> | null>(null);
  let graph = $state<Graph | null>(null);
  let query = $state('');
  let error = $state('');
  let busy = $state(false);
  let loading = $state(false);
  /** When what is shown was read, if it comes from this device because there is no connection. */
  let keptAt = $state<number | null>(null);
  let owner = '';
  let keepTimer: ReturnType<typeof setTimeout> | undefined;
  let returnFocus: HTMLElement | null = null;

  const me = (): string => {
    const who = BridgeRegistry.has('getMe') ? BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe') : null;
    return who?._id ?? who?.id ?? '';
  };
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);
  const wasOf = (title: string, body: string, tags: string): string => `${title}\n${body}${tags ? `\n\u0001${tags}` : ''}`;
  const written = (d: PageDraft): string => wasOf(d.title, d.body, d.tags ?? '');

  type Answer = { status: number; body: Record<string, unknown> };
  async function ask(method: string, path: string, body?: object): Promise<Answer> {
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher || !owner || me() !== owner) return { status: 0, body: {} };
    try {
      const r = await fetcher(`/api/notes${path}`, body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
      return { status: [502, 503, 504].includes(r.status) ? 0 : r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
  function why(a: Answer): string {
    if (a.status === 0) return t('ui_offline_waiting');
    if (a.body.code === 'TITLE_TAKEN') return t('nt_taken', 'Bu başlıkta bir notun var.');
    if (a.body.code === 'FULL') return t('nt_full', 'Daha fazla not için yer yok.');
    if (a.status === 404) return t('nt_gone', 'Bu not artık yok.');
    if (a.status === 429) return t('ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene');
    return t('nt_failed', 'Olmadı. Yeniden dene.');
  }

  async function load(): Promise<void> {
    loading = true;
    const text = query.trim();
    const asked = !text ? '' : text.startsWith('#') ? `?tag=${encodeURIComponent(text.slice(1))}` : `?q=${encodeURIComponent(text)}`;
    const a = await ask('GET', asked);
    loading = false;
    if (ok(a)) {
      notes = a.body.notes as Head[]; error = ''; keptAt = null;
      // Only the whole list is the list: what a search found is not.
      if (!asked) void keepNoteList(owner, notes);
      return;
    }
    error = why(a);
    if (a.status === 0 && !asked) {
      const who = owner;
      const kept = await readNoteList(who);
      if (kept && visible && who === owner && !query.trim()) { notes = kept.list; keptAt = kept.at; error = ''; }
    }
  }
  async function show(id: string): Promise<void> {
    if (!await leaveDraft()) return;
    versions = null; graph = null;
    const a = await ask('GET', `/${encodeURIComponent(id)}`);
    if (a.status === 0) {
      // Read here before: shown as it was then.
      const who = owner;
      const kept = await readCachedNote(who, id);
      if (kept && visible && who === owner && !draft) { note = kept.note; keptAt = kept.at; error = ''; backlinks = []; return; }
    }
    if (a.status === 404) void dropCachedNote(owner, id);
    if (!ok(a)) { error = why(a); note = null; void load(); return; }
    note = a.body as unknown as Note; error = ''; keptAt = null;
    void keepNote(owner, note);
    backlinks = [];
    const b = await ask('GET', `/${encodeURIComponent(id)}/backlinks`);
    if (ok(b) && note?.id === id) backlinks = b.body.notes as Head[];
  }
  /** A new note, or a change of one; `text` puts other words in it (an earlier version) over what it holds now. */
  function write(from: Note | null, title = '', text?: { title: string; body: string }): void {
    error = ''; versions = null; theirs = null; graph = null;
    const tags = showTags(from?.tags);
    const start = from ? { id: from.id, title: from.title, body: from.body, version: from.version } : { id: null, title, body: '', version: 0 };
    draft = { ...start, ...text, tags, tagsWas: tags, was: wasOf(start.title, start.body, tags) };
    if (text) keep();
  }
  function keep(): void {
    clearTimeout(keepTimer);
    if (!draft) return;
    if (written(draft) === draft.was) void dropPageDraft(owner, DRAFT_KEY);
    else void keepPageDraft(owner, '', DRAFT_KEY, $state.snapshot(draft));
  }
  const keepSoon = (): void => { clearTimeout(keepTimer); keepTimer = setTimeout(keep, 300); };
  function endWriting(): void { clearTimeout(keepTimer); draft = null; theirs = null; void dropPageDraft(owner, DRAFT_KEY); }
  async function leaveDraft(): Promise<boolean> {
    if (draft && written(draft) !== draft.was && !await confirmProductAction({
      title: t('pg_discard'), message: draft.title || t('nt_new', 'Yeni not'), confirmLabel: t('pg_discard_yes'), tone: 'danger',
    })) return false;
    if (draft) endWriting();
    return true;
  }
  async function save(): Promise<void> {
    if (!draft || busy) return;
    if (!draft.title.trim()) { error = t('pg_needs_title'); return; }
    busy = true; error = '';
    keep();
    const tagsChanged = (draft.tags ?? '') !== (draft.tagsWas ?? '');
    const words = { title: draft.title, body: draft.body, ...(tagsChanged || !draft.id ? { tags: parseTags(draft.tags ?? '').tags } : {}) };
    const a = draft.id ? await ask('PUT', `/${encodeURIComponent(draft.id)}`, { ...words, version: draft.version }) : await ask('POST', '', words);
    busy = false;
    if (!draft) return;
    if (ok(a)) { note = a.body as unknown as Note; keptAt = null; void keepNote(owner, note); endWriting(); void load(); backlinks = []; return; }
    if (a.body.code === 'CHANGED') { theirs = a.body.current as Note; error = t('nt_changed', 'Bu not başka bir cihazında değişti.'); return; }
    error = why(a);
  }
  const takeTheirs = (): void => { note = theirs; endWriting(); error = ''; };
  const keepMine = (): void => { if (draft && theirs) { draft.version = theirs.version; theirs = null; void save(); } };
  async function remove(from: Note): Promise<void> {
    if (!await confirmProductAction({ title: t('pg_delete_ask'), message: from.title, confirmLabel: t('msg_action_delete'), tone: 'danger' })) return;
    const a = await ask('DELETE', `/${encodeURIComponent(from.id)}`);
    if (ok(a) || a.status === 404) void dropCachedNote(owner, from.id);
    if (ok(a)) { note = null; void load(); } else error = why(a);
  }
  async function showVersions(from: Note): Promise<void> {
    if (versions) { versions = null; return; }
    const a = await ask('GET', `/${encodeURIComponent(from.id)}/versions`);
    if (ok(a)) versions = a.body.versions as typeof versions; else error = why(a);
  }
  async function bringBack(from: Note, version: number): Promise<void> {
    const a = await ask('GET', `/${encodeURIComponent(from.id)}/versions/${version}`);
    if (!ok(a)) { error = why(a); return; }
    write(from, '', { title: String(a.body.title), body: String(a.body.body) });
  }
  async function showGraph(): Promise<void> {
    if (graph) { graph = null; return; }
    const a = await ask('GET', '/graph');
    if (ok(a)) graph = a.body as unknown as Graph; else error = why(a);
  }
  /** A link in the text: the note of that title, or a new one with it. */
  function follow(title: string): void {
    const to = notes.find((n) => n.title.toLowerCase() === title.trim().toLowerCase());
    if (to) void show(to.id); else write(null, title.trim());
  }

  function open(): void {
    closeExclusivePeers('notes');
    returnFocus = document.activeElement as HTMLElement | null;
    owner = me();
    notes = []; note = null; draft = null; theirs = null; versions = null; graph = null; error = ''; query = ''; backlinks = []; keptAt = null;
    visible = true;
    void load();
    void (async () => {
      const kept = await readPageDraft(owner, DRAFT_KEY);
      if (kept && visible && !draft) draft = kept;
    })();
  }
  function close(restore = true): void {
    if (visible) keep();
    visible = false; draft = null; theirs = null;
    if (restore && returnFocus?.isConnected) queueMicrotask(() => returnFocus?.focus());
    returnFocus = null;
  }
  const leave = async (): Promise<void> => { if (await leaveDraft()) close(); };
  const onSessionEnded = (): void => { close(false); notes = []; note = null; };

  onMount(() => {
    BridgeRegistry.register('openNotes', open); BridgeRegistry.register('closeNotes', close);
    window.addEventListener('pagehide', keep);
    document.addEventListener('bridge:auth-logout', onSessionEnded, { capture: true });
  });
  onDestroy(() => {
    BridgeRegistry.unregister('openNotes'); BridgeRegistry.unregister('closeNotes');
    window.removeEventListener('pagehide', keep);
    document.removeEventListener('bridge:auth-logout', onSessionEnded, true);
    clearTimeout(keepTimer);
  });
</script>

{#if visible}
<div class="nt-overlay" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) void leave(); }}>
  <div class="nt-panel" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="nt-title" use:focusTrap={{ initialFocus: '.nt-close' }} onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); void leave(); } }}>
    <header>
      <h2 id="nt-title">{t('nt_title', 'Notlarım')} <span>{t('nt_private', 'yalnız sen görürsün')}</span></h2>
      <button class="nt-close" type="button" onclick={() => void leave()} aria-label={t('close')}>✕</button>
    </header>
    <div class="nt-body">
      {#if error}<p class="nt-error" role="alert">{error}</p>{/if}
      {#if draft}
        <form oninput={keepSoon} onsubmit={(e) => { e.preventDefault(); void save(); }}>
          <label>{t('forum_title')}<input maxlength="120" bind:value={draft.title} /></label>
          <label>{t('pg_text')}<textarea rows="12" maxlength="50000" bind:value={draft.body}></textarea></label>
          <label>{t('ws_tags', 'Etiketler')}<input bind:value={draft.tags} placeholder={t('ws_tags_hint', 'virgülle ayır: rehber, kurallar')} /></label>
          {#if draft.tags && parseTags(draft.tags).dropped}<p class="nt-muted">{t('ws_tags_dropped', 'En fazla 10 etiket; harf, rakam, - ve _ kullanılabilir. Uymayanlar kaydedilmez.')}</p>{/if}
          <p class="nt-muted">{t('nt_hint', 'Başka bir notuna [[başlığını]] yazarak bağlan.')}</p>
          {#if theirs}
            <section aria-label={t('pg_theirs')}><h3>{t('pg_theirs')}: {theirs.title}</h3><pre>{theirs.body}</pre></section>
            <div class="nt-row"><button type="button" onclick={takeTheirs}>{t('pg_take')}</button><button type="button" class="main" disabled={busy} onclick={keepMine}>{t('pg_keep')}</button></div>
          {:else}
            <div class="nt-row"><button type="button" onclick={() => void leaveDraft()}>{t('cancel')}</button><button type="submit" class="main" disabled={busy}>{busy ? t('ui_saving') : t('save')}</button></div>
          {/if}
        </form>
      {:else if note}
        <article>
          <button type="button" onclick={() => { note = null; versions = null; error = ''; }}>← {t('nt_title', 'Notlarım')}</button>
          <h3>{note.title}</h3>
          <p class="nt-muted">{t('pg_version', undefined, { version: note.version, date: when(note.updatedAt) })}</p>
          {#if keptAt}<p class="nt-muted" role="status" data-testid="note-kept">{t('pg_kept_at', undefined, { date: when(keptAt) })}</p>{/if}
          {#if note.tags.length}<p class="nt-tags">{#each note.tags as tag (tag)}<button type="button" onclick={() => { note = null; query = `#${tag}`; void load(); }}>#{tag}</button>{/each}</p>{/if}
          <div class="nt-text">{#each note.body.split(/\[\[([^[\]\n|]{1,120})\]\]/) as piece, at (at)}{#if at % 2}<button type="button" class="nt-link" onclick={() => follow(piece)}>{piece}</button>{:else}{piece}{/if}{/each}</div>
          {#if backlinks.length}
            <h4>{t('ws_linked_from', 'Buraya bağlananlar')}</h4>
            <ul>{#each backlinks as one (one.id)}<li><button type="button" class="nt-open" onclick={() => void show(one.id)}>{one.title}</button></li>{/each}</ul>
          {/if}
          <div class="nt-row">
            {#if note.version > 1}<button type="button" aria-expanded={!!versions} onclick={() => note && void showVersions(note)}>{t('pg_versions')}</button>{/if}
            <button type="button" class="danger" onclick={() => note && void remove(note)}>{t('msg_action_delete')}</button>
            <button type="button" class="main" onclick={() => note && write(note)}>{t('pg_edit')}</button>
          </div>
          {#if versions}
            <ul>{#each versions as one (one.version)}<li><span>{one.title} <small>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}</small></span><button type="button" onclick={() => note && void bringBack(note, one.version)}>{t('pg_bring_back')}</button></li>{/each}</ul>
          {/if}
        </article>
      {:else}
        <form class="nt-search" role="search" onsubmit={(e) => { e.preventDefault(); void load(); }}>
          <input type="search" bind:value={query} maxlength="101" aria-label={t('nt_search', 'Notlarda ara')} placeholder={t('ws_search_hint', 'Kelime ya da #etiket')} />
          <button type="submit">{t('ws_search_go', 'Ara')}</button>
        </form>
        <div class="nt-row">
          <button type="button" aria-pressed={!!graph} onclick={() => void showGraph()}>{t('ws_graph', 'Bağlantı haritası')}</button>
          <button type="button" class="main" onclick={() => write(null)}>{t('nt_new', 'Yeni not')}</button>
        </div>
        {#if graph}<LinkGraph nodes={graph.nodes} edges={graph.edges} missing={graph.missing} onOpen={(id) => void show(id)} />{/if}
        {#if keptAt}<p class="nt-muted" role="status" data-testid="notes-kept">{t('pg_kept_at', undefined, { date: when(keptAt) })}</p>{/if}
        {#if loading && !notes.length}<p class="nt-muted" role="status">{t('loading')}</p>
        {:else if !notes.length}<p class="nt-muted">{query.trim() ? t('ws_no_hits', 'Bulunamadı.') : t('nt_none', 'Henüz notun yok.')}</p>{/if}
        <ul>{#each notes as one (one.id)}<li><button type="button" class="nt-open" onclick={() => void show(one.id)}>{one.title}<small>{when(one.updatedAt)}{#if one.tags.length} · {one.tags.map((x) => `#${x}`).join(' ')}{/if}</small></button></li>{/each}</ul>
      {/if}
    </div>
  </div>
</div>
{/if}

<style>
.nt-overlay{position:fixed;inset:0;z-index:var(--layer-modal);display:grid;place-items:center;padding:24px;background:color-mix(in srgb,var(--bg-0) 82%,transparent)}
.nt-panel{width:min(760px,100%);height:min(720px,calc(min(var(--bridge-visual-viewport-height,100dvh),100dvh) - 48px));display:flex;flex-direction:column;overflow:hidden;color:var(--text-primary);background:var(--bg-2);border:1px solid var(--border-strong);border-radius:var(--radius-modal);box-shadow:var(--shadow-xl)}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--border)}
h2{margin:0;font-size:var(--text-lg)}
h2 span,small,.nt-muted{color:var(--text-muted);font-size:var(--text-sm);font-weight:400}
.nt-body{flex:1;padding:16px 18px 20px;overflow:auto}
button,input,textarea{font:inherit;color:var(--text-primary);border:1px solid var(--border);border-radius:var(--radius-control)}
button{min-height:32px;padding:6px 11px;background:var(--bg-3);cursor:pointer}
button[aria-pressed='true']{color:var(--brand-ink);background:var(--brand-bg);font-weight:700}
.main{color:var(--text-on-solid);background:var(--brand-ink);border-color:transparent;font-weight:700}
.danger{color:var(--danger-text);background:var(--danger-bg)}
button:disabled{opacity:.55;cursor:not-allowed}
button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
input,textarea{padding:7px 9px;background:var(--bg-input);min-width:0;box-sizing:border-box}
label{display:grid;gap:5px;margin-bottom:12px;color:var(--text-secondary);font-size:var(--text-sm)}
textarea{resize:vertical;line-height:1.5}
.nt-row{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin:12px 0}
.nt-search{display:flex;gap:8px}
.nt-search input{flex:1}
ul{display:grid;gap:7px;margin:0;padding:0;list-style:none}
li{display:flex;align-items:center;gap:8px;justify-content:space-between;min-width:0}
li small{display:block}
.nt-open{flex:1;min-width:0;padding:10px 12px;text-align:start;overflow-wrap:anywhere}
.nt-text{margin:12px 0;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.nt-link{display:inline;min-height:24px;padding:0 3px;color:var(--brand-ink);background:none;border:0;text-decoration:underline}
.nt-tags{display:flex;flex-wrap:wrap;gap:6px}
.nt-tags button{min-height:26px;padding:2px 8px;font-size:var(--text-sm)}
pre{margin:6px 0;padding:10px;white-space:pre-wrap;background:var(--bg-1);border-radius:var(--radius-control);max-height:200px;overflow:auto}
.nt-error{margin:0 0 12px;padding:9px 11px;color:var(--danger-text);background:var(--danger-bg);border-radius:var(--radius-control)}
@media(max-width:620px){.nt-overlay{padding:0}.nt-panel{height:min(var(--bridge-visual-viewport-height,100dvh),100dvh);border:0;border-radius:0}button{min-height:44px}}
</style>
