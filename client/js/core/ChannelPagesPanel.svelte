<!-- client/js/core/ChannelPagesPanel.svelte
     Notes, a wiki and tasks of a channel (server/routes/channelPages.ts). The server decides who may do what and says so with
     every list. A change names the version it was made from: what somebody else wrote meanwhile is never lost unseen. -->
<script lang="ts">
  import FormsPart from './workspace/FormsPart.svelte';
  import PlaylistsPart from './media/PlaylistsPart.svelte';
  import { onMount, onDestroy } from 'svelte';
  import { t, localeTag } from './i18n/reactive.svelte.ts';
  import { focusTrap } from './a11y/focusTrap.ts';
  import { BridgeRegistry } from './bridge-registry.ts';
  import { closeExclusivePeers } from './exclusive-surface.ts';
  import { formatMessage, type FormatNode } from './messages/message-format.ts';
  import { confirmProductAction } from './product-dialog.ts';
  import { dropPageDraft, keepPageDraft, readPageDraft, type PageDraft } from './local-first/page-drafts.ts';
  import { dropChannelPages, keepPage, keepPageList, readCachedPage, readPageList } from './local-first/page-cache.ts';
  import { alreadyChanged, dropChannelTasks, dropWaitingTask, keepWaitingTask, madeMeanwhile, readWaitingTasks, sameTitled, withWaiting, type TaskChange, type WaitingStep } from './local-first/task-wait.ts';
  import LinkGraph from './workspace/LinkGraph.svelte';
  import { parseTags, showTags } from './workspace/tags.ts';
  import { pageFromFile, pageToMarkdown } from './workspace/page-files.ts';
  import { createLivePage, type LivePage, type LiveStatus } from './workspace/live-page.ts';
  import { createCarets, type Carets, type OtherCaret } from './workspace/page-carets.ts';

  interface Head { id: string; title: string; version: number; updatedAt: number; tags?: string[] }
  interface Page extends Head { body: string; createdBy: string | null }
  interface Hit extends Head { snippet: string; channelId: string; channelName?: string }
  interface Graph { nodes: Array<{ id: string; title: string; tags: string[] }>; edges: Array<{ from: string; to: string }>; missing: Array<{ from: string; title: string }> }
  interface SharedFile { messageId: string; channelName: string; url: string; name: string; type: string; from: string; at: number }
  type TaskStatus = 'todo' | 'doing' | 'done';
  interface Version { version: number; title: string; savedAt: number }
  interface Task { id: string; title: string; done: boolean; status?: TaskStatus; assigneeId: string | null; dueAt: number | null; version: number; createdBy: string | null }
  interface Person { id: string; name: string }
  interface SocketLike { on(event: string, handler: (payload: unknown) => void): unknown; off?(event: string, handler: (payload: unknown) => void): unknown }

  let visible = $state(false);
  let tab = $state<'pages' | 'tasks' | 'files' | 'forms' | 'playlists'>('pages');
  /** Counts what changed in the forms of this channel, so that their tab reads them again (D10-20-06). */
  let formsChanged = $state(0);
  let playlistsChanged = $state(0);
  let loading = $state(false);
  let busy = $state(false);
  let error = $state('');
  let channelId = $state('');
  let channelName = $state('');
  let may = $state({ write: false, moderate: false });
  let pages = $state<Head[]>([]);
  let page = $state<Page | null>(null);
  let versions = $state<Version[] | null>(null);
  let draft = $state<PageDraft | null>(null);
  let theirs = $state<Page | null>(null);
  let tasks = $state<Task[]>([]);
  /** What was added or changed here without a connection, oldest first; it is sent once there is one. */
  let waitingSteps = $state<WaitingStep[]>([]);
  const shownTasks = $derived(withWaiting(tasks, waitingSteps));
  const waitingAdds = $derived(waitingSteps.filter((s): s is Extract<WaitingStep, { kind: 'add' }> => s.kind === 'add'));
  let flushing: object | null = null;
  let people = $state<Person[]>([]);
  let newTask = $state('');
  // D10-11, D10-12: search, tags, backlinks, the link graph, the board and the files of the community.
  let query = $state('');
  let everywhere = $state(false);
  let hits = $state<Hit[] | null>(null);
  let graph = $state<Graph | null>(null);
  let backlinks = $state<Head[]>([]);
  let board = $state(false);
  let asking = $state(false);
  let files = $state<SharedFile[] | null>(null);
  // D10-19-07: a page from a Markdown or text file opens as an unsaved draft; nothing is written until Save.
  let pageFileInput = $state<HTMLInputElement | null>(null);
  const COLUMNS: TaskStatus[] = ['todo', 'doing', 'done'];
  const statusOf = (task: Task): TaskStatus => task.status ?? (task.done ? 'done' : 'todo');
  const columnName = (c: TaskStatus): string => c === 'todo' ? t('ws_todo', 'Yapılacak') : c === 'doing' ? t('ws_doing', 'Sürüyor') : t('ws_done', 'Bitti');
  /** What is written is sent once the connection is back. */
  let waiting = $state(false);
  /** How long Done waits for an answer before it says that the words wait for a connection. */
  const DONE_WAIT_MS = 4000;
  let owner = '';
  let serverId = $state('');
  let loads = 0;
  let viewEpoch = 0;
  let sessionEpoch = 0;
  let keepTimer: ReturnType<typeof setTimeout> | undefined;
  let returnFocus: HTMLElement | null = null;
  let socket: SocketLike | null = null;
  // D10-11-11, D10-12-11: a page that is there already is typed together: what is typed goes as one types, and what
  // others type comes in. Without it (an older server, no connection when it opened) the page is saved whole.
  let live: LivePage | null = null;
  let liveStatus = $state<LiveStatus | null>(null);
  // D10-04-05: where the others typing in this page are, by line; and where this device's caret is, for them.
  let carets: Carets | null = null;
  let others = $state<OtherCaret[]>([]);
  let caretsTimer: ReturnType<typeof setInterval> | undefined;
  const lookAgain = (): void => { others = carets?.others() ?? []; };
  // D10-11-10, D10-11-13: what is shown was kept on this device, as it was then; null: as the server says now.
  let keptAt = $state<number | null>(null);
  let bodyArea = $state<HTMLTextAreaElement | null>(null);
  let titleField = $state<HTMLInputElement | null>(null);
  let tagsField = $state<HTMLInputElement | null>(null);

  const me = (): string => {
    const who = BridgeRegistry.has('getMe') ? BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe') : null;
    return who?._id ?? who?.id ?? '';
  };
  // A pending request or confirmation belongs to the view and login that started it, not the next one.
  const scope = () => ({ owner, serverId, channelId, viewEpoch, sessionEpoch });
  type Scope = ReturnType<typeof scope>;
  const sameLogin = (at: Scope): boolean => !!at.owner && at.owner === me() && at.sessionEpoch === sessionEpoch;
  const current = (at: Scope): boolean => visible && sameLogin(at) && at.viewEpoch === viewEpoch &&
    at.owner === owner && at.serverId === serverId && at.channelId === channelId;
  /** What is written, tags included (D10-12-06): a change of the tags alone is something to save too. */
  const written = (d: PageDraft): string => `${d.title}\n${d.body}${d.tags ? `\n\u0001${d.tags}` : ''}`;
  const wasOf = (title: string, body: string, tags: string): string => `${title}\n${body}${tags ? `\n\u0001${tags}` : ''}`;
  const when = (at: number): string => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);
  /** The day of a due time for the date field, and back: the end of that day where the person is. */
  const dayOf = (at: number | null): string => {
    if (!at) return '';
    const d = new Date(at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const endOf = (day: string): number | null => { const at = day ? new Date(`${day}T23:59:00`).getTime() : NaN; return Number.isFinite(at) ? at : null; };

  type Answer = { status: number; body: Record<string, unknown> };
  async function ask(method: string, path: string, body?: object, at = scope()): Promise<Answer> {
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher || !current(at)) return { status: 0, body: {} };
    try {
      const url = path.startsWith('/') ? `/api${path}` : `/api/channels/${encodeURIComponent(at.channelId)}/${path}`;
      const response = await fetcher(url, body
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method });
      // Without a connection `apiFetch` answers 503 itself; a proxy says the same of a server that is away.
      return { status: [502, 503, 504].includes(response.status) ? 0 : response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: {} }; }
  }
  const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
  /** `waits`: it is asked again by itself once there is a connection. */
  function why(a: Answer, waits = false): string {
    if (a.status === 0) return t(waits ? 'ui_offline_waiting' : 'pg_failed');
    if (a.body.code === 'TITLE_TAKEN') return t('pg_taken');
    if (a.body.code === 'FULL') return t('pg_full');
    if (a.body.code === 'CHANNEL_ENCRYPTED') return t('pg_encrypted');
    if (a.status === 422) return t('pg_refused');
    if (a.status === 403) return t('ui_bu_kanalda_bu_islem_icin_yetkin_yok');
    if (a.status === 404) return t('pg_gone');
    if (a.status === 429) return t('ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene');
    return t('pg_failed');
  }

  function shut(): void { pages = []; tasks = []; page = null; versions = null; theirs = null; hits = null; graph = null; backlinks = []; files = null; may = { write: false, moderate: false }; }
  /** The list of the open tab. What was asked for another channel meanwhile is not shown in this one. */
  async function load(): Promise<void> {
    const [asked, what, at] = [++loads, tab, scope()] as const;
    loading = true;
    if (what === 'forms' || what === 'playlists') { loading = false; return; } // these tabs read their own lists
    if (what === 'files') {
      const f = await ask('GET', `/servers/${encodeURIComponent(serverId)}/workspace/files`);
      if (asked !== loads || !current(at)) return;
      loading = false;
      if (ok(f)) files = f.body.files as SharedFile[]; else error = why(f, true);
      return;
    }
    // What waits here is read beside the list, so the list comes no later for it.
    if (what === 'tasks') {
      void readWaitingTasks(at.owner, at.channelId).then((steps) => { if (current(at) && asked === loads) waitingSteps = steps; });
    }
    const a = await ask('GET', what);
    if (asked !== loads || !current(at)) return;
    loading = false;
    if (!ok(a)) {
      error = why(a, true);
      // Nothing is left on the screen of what one may no longer see, nor on this device. One's own words stay.
      if (a.status === 403 || a.status === 404) { shut(); void dropChannelPages(owner, channelId); void dropChannelTasks(owner, channelId); waitingSteps = []; }
      // Without a connection the list is the one read last here, and says so.
      if (a.status === 0 && what === 'pages') {
        const kept = await readPageList(at.owner, at.channelId);
        if (kept && asked === loads && current(at)) { pages = kept.list as Head[]; keptAt = kept.at; }
      }
      return;
    }
    may = a.body.may as typeof may;
    if (what === 'pages') { pages = a.body.pages as Head[]; keptAt = null; void keepPageList(owner, serverId, channelId, pages); }
    else {
      tasks = a.body.tasks as Task[];
      void sendWaitingTasks();
    }
  }
  async function show(id: string, again = false): Promise<void> {
    const at = scope();
    if (!await leaveDraft() || !current(at)) return;
    if (!again) { error = ''; versions = null; }
    const channel = channelId;
    const a = await ask('GET', `pages/${encodeURIComponent(id)}`);
    if (!current(at) || (again && (draft || page?.id !== id))) return;
    if (again && a.status === 0) return;
    if (ok(a)) { page = a.body as unknown as Page; keptAt = null; void keepPage(owner, serverId, channel, page); if (!again) void loadBacklinks(id); return; }
    if (a.status === 0) {
      // Read here before: shown as it was then.
      const kept = await readCachedPage(at.owner, channel, id);
      if (!current(at)) return;
      if (kept && !draft) { page = kept.page as Page; keptAt = kept.at; error = ''; return; }
    }
    error = why(a); page = null; void load();
  }
  /** Whether what is written may go: nothing changed, or the person says so. */
  async function leaveDraft(): Promise<boolean> {
    const at = scope();
    const leaving = draft;
    // Typed together, what was written is sent already, or now.
    if (draft && live) { await live.flush(); if (!current(at) || draft !== leaving) return false; if (live && !live.pending) draft.was = written(draft); }
    if (draft && written(draft) !== draft.was && !await confirmProductAction({
      title: t('pg_discard'), message: draft.title || t('pg_new'), confirmLabel: t('pg_discard_yes'), tone: 'danger',
    })) return false;
    if (!current(at) || draft !== leaving) return false;
    if (draft) endWriting();
    return true;
  }
  function endWriting(): void {
    clearTimeout(keepTimer);
    stopLive();
    draft = null; theirs = null; waiting = false;
    void dropPageDraft(owner, channelId);
  }
  /** Kept on this device a moment after the last key, and at once when the page is left. */
  function keep(): void {
    clearTimeout(keepTimer);
    if (!draft) return;
    if (written(draft) === draft.was && !(live && draft.id)) void dropPageDraft(owner, channelId);
    else void keepPageDraft(owner, serverId, channelId, $state.snapshot(draft));
  }
  const keepSoon = (): void => { clearTimeout(keepTimer); keepTimer = setTimeout(keep, 300); };
  function write(from: Page | null, title = '', body = ''): void {
    error = ''; versions = null; theirs = null;
    const start = from ? { id: from.id, title: from.title, body: from.body, version: from.version } : { id: null, title, body, version: 0 };
    const tags = showTags(from?.tags);
    draft = { ...start, tags, tagsWas: tags, was: wasOf(start.title, start.body, tags) };
    if (from) void goLive(from.id);
  }
  function liveLabel(status: LiveStatus): string {
    if (status === 'loading') return t('pg_live_loading');
    if (status === 'saved') return t('pg_live_saved');
    if (status === 'sending') return t('pg_live_sending');
    if (status === 'offline') return t('pg_live_offline');
    if (status === 'too_long') return t('pg_live_too_long');
    if (status === 'gone') return t('pg_gone');
    return t('pg_live_error');
  }
  /** Typing together has begun: the shared text is there. */
  const liveReady = (): boolean => !!live && !!liveStatus && liveStatus !== 'loading';
  function stopLive(): void {
    carets?.stop(); carets = null; others = []; clearInterval(caretsTimer);
    live?.stop(); live = null; liveStatus = null;
  }
  /** The caret of the page being written moved (typing, a click, the arrow keys). */
  function caretMoved(): void { if (bodyArea && document.activeElement === bodyArea) carets?.moved(bodyArea.selectionEnd ?? null); }
  function onCaret(payload: unknown): void {
    const what = payload as { channelId?: unknown; id?: unknown } | null;
    if (!visible || !carets || what?.channelId !== channelId || !draft || what.id !== draft.id) return;
    carets.heard(payload);
    lookAgain();
  }
  async function goLive(id: string): Promise<void> {
    stopLive();
    const at = scope();
    // Until the shared text is there and what was typed meanwhile is on top of it, "saved" says nothing about this draft.
    let begun = false;
    const made = createLivePage({
      pageId: id,
      ask: (method, path, body) => ask(method, path, body, at),
      onStatus: (status) => {
        if (!current(at) || live !== made) return;
        liveStatus = status;
        // Sent: kept here as a page being written, so that a reload goes on writing it, with nothing of its own left.
        if (status === 'saved' && draft && begun) { draft.was = written(draft); keep(); if (waiting) void done(); }
        if (status === 'refused') error = t('pg_refused');
        else if (status === 'too_long') error = t('pg_live_too_long');
        else if (status === 'title_taken') error = t('pg_taken');
        else if (status === 'gone') { error = t('pg_gone'); stopLive(); }
        else if (status === 'saved' || status === 'sending') error = '';
      },
      onText: (text, caret) => {
        if (!current(at) || live !== made || !draft) return;
        // While the shared text is still on its way, what the person types here is kept: it goes on top of it once it
        // is there (below), and is not put out of the field by it.
        if (liveStatus === 'loading' && written(draft) !== draft.was) return;
        draft.body = text;
        lookAgain();
        if (caret !== null && bodyArea && document.activeElement === bodyArea) {
          const position = caret;
          queueMicrotask(() => { if (current(at) && live === made && bodyArea) { bodyArea.selectionStart = position; bodyArea.selectionEnd = position; } });
        }
      },
      onMeta: (meta) => {
        if (!current(at) || live !== made || !draft) return;
        draft.version = meta.version;
        // What the person is changing right now stays theirs.
        if (document.activeElement !== titleField) draft.title = meta.title;
        if (document.activeElement !== tagsField) { draft.tags = showTags(meta.tags); draft.tagsWas = draft.tags; }
      },
    });
    live = made;
    const started = await made.start();
    if (!current(at) || live !== made) return;
    if (!started) { stopLive(); return; }
    // What was typed while it was loading goes on top of the shared text.
    // A draft kept from before a reload has nothing of its own when all of it was sent: it takes the shared text, which
    // others may have changed since, and never puts an older text over theirs.
    if (draft && draft.id === id && draft.body !== made.text) {
      if (written(draft) !== draft.was) made.edit(draft.body, bodyArea?.selectionStart ?? null);
      else { draft.body = made.text; draft.was = written(draft); }
    }
    begun = true;
    if (draft && !made.pending) { draft.was = written(draft); keep(); }
    carets = createCarets({ live: made, send: (body) => { void ask('POST', `pages/${encodeURIComponent(id)}/caret`, body, at); } });
    caretsTimer = setInterval(lookAgain, 5_000);
    caretMoved();
  }
  // Read from the fields themselves: the binding may not have written the draft yet when these run.
  function typed(e: Event): void {
    const area = e.currentTarget as HTMLTextAreaElement;
    live?.edit(area.value, area.selectionStart ?? null);
    carets?.moved(area.selectionEnd ?? null);
    lookAgain();
  }
  function retitled(): void {
    if (!live || !draft) return;
    const title = titleField?.value ?? draft.title;
    const tags = tagsField?.value ?? draft.tags ?? '';
    if (!title.trim()) return;
    const changedTags = tags !== (draft.tagsWas ?? '');
    live.retitle(title, changedTags ? parseTags(tags).tags : undefined);
  }
  /** Typed together, Done sends what is left and shows the page. */
  async function done(): Promise<void> {
    if (!draft || !live) return;
    if (!draft.title.trim()) { error = t('pg_needs_title'); return; }
    const id = draft.id;
    const at = scope(), writing = draft, editing = live;
    // A request that gets no answer at all (a connection that is gone without saying so) does not keep Done waiting.
    let clock: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      live.flush().then(() => true),
      new Promise<boolean>((done) => { clock = setTimeout(() => done(false), DONE_WAIT_MS); }),
    ]);
    clearTimeout(clock);
    if (!current(at) || draft !== writing || live !== editing || !draft || !live) return;
    if (live.pending) {
      // Without a connection the words stay here and go, and the page closes, once there is one again.
      if (liveStatus === 'offline' || !answered) { waiting = true; error = t('ui_offline_waiting'); }
      else if (liveStatus === 'error') error = t('pg_failed');
      return;
    }
    draft.was = written(draft);
    endWriting();
    if (id) void show(id);
  }
  async function pageFromChosen(file: File | undefined): Promise<void> {
    if (pageFileInput) pageFileInput.value = '';
    if (!file || !may.write) return;
    error = '';
    const at = scope();
    let text = '';
    try { text = await file.text(); } catch { if (current(at)) error = t('pgf_unreadable'); return; }
    if (!current(at)) return;
    const made = pageFromFile(file.name, file.size, text);
    if ('refused' in made) {
      error = made.refused === 'not_text' ? t('pgf_not_text') : made.refused === 'too_large' ? t('pgf_too_large') : made.refused === 'too_long' ? t('pgf_too_long') : t('pgf_empty');
      return;
    }
    write(null, made.title, made.body);
    if (draft && made.tags.length) draft.tags = made.tags.join(', ');
    keepSoon();
  }
  function downloadPage(from: Page): void {
    const file = pageToMarkdown(from);
    const url = URL.createObjectURL(new Blob([file.text], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = file.name; a.rel = 'noopener';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  async function loadBacklinks(id: string): Promise<void> {
    const at = scope();
    backlinks = [];
    const a = await ask('GET', `pages/${encodeURIComponent(id)}/backlinks`);
    if (current(at) && ok(a) && page?.id === id) backlinks = a.body.pages as Head[];
  }
  /** Words or `#tag`, in this channel or in all the channels of the community that may be read. */
  async function search(): Promise<void> {
    const at = scope();
    const text = query.trim();
    if (!text) { hits = null; return; }
    const tag = text.startsWith('#') ? text.slice(1) : '';
    const asked = tag ? `tag=${encodeURIComponent(tag)}` : `q=${encodeURIComponent(text)}`;
    const a = everywhere
      ? await ask('GET', `/servers/${encodeURIComponent(serverId)}/workspace/search?${asked}`)
      : await ask('GET', `pages/search?${asked}`);
    if (!current(at)) return;
    if (ok(a)) { hits = a.body.pages as Hit[]; error = ''; } else error = why(a);
  }
  async function showGraph(): Promise<void> {
    const at = scope();
    if (graph) { graph = null; return; }
    const a = await ask('GET', 'pages/graph');
    if (!current(at)) return;
    if (ok(a)) graph = a.body as unknown as Graph; else error = why(a);
  }
  async function moveTask(task: Task, by: -1 | 1): Promise<void> {
    // The button that would move past the first or the last column is not offered.
    await changeTask(task, { status: COLUMNS[COLUMNS.indexOf(statusOf(task)) + by]! }, () => undefined);
  }

  async function save(): Promise<void> {
    if (liveReady()) { await done(); return; }
    // Saved whole while the shared text was still loading: the server makes the shared text follow.
    stopLive();
    if (!draft || busy) return;
    if (!draft.title.trim()) { error = t('pg_needs_title'); return; }
    const at = scope(), writing = draft;
    busy = true; error = ''; waiting = false;
    keep();
    // Tags are sent only when they were changed; otherwise the page keeps the ones it has.
    const changedTags = (draft.tags ?? '') !== (draft.tagsWas ?? '');
    const words = { title: draft.title, body: draft.body, ...(changedTags ? { tags: parseTags(draft.tags ?? '').tags } : {}) };
    const sent = written(draft);
    const a = draft.id
      ? await ask('PUT', `pages/${encodeURIComponent(draft.id)}`, { ...words, version: draft.version })
      : await ask('POST', 'pages', words);
    if (!current(at)) return;
    busy = false;
    if (!draft || draft !== writing) return;
    const now = a.body.code === 'CHANGED' ? a.body.current as Page : null;
    // The answer to an earlier try was lost, not the words.
    const there = !!now && now.title === words.title.trim() && now.body === words.body;
    if (ok(a) || there) {
      const saved = (ok(a) ? a.body : now) as unknown as Page;
      page = saved; void load();
      // What was typed since goes on from there.
      if (written(draft) === sent) endWriting();
      else {
        draft.id = saved.id; draft.version = saved.version; draft.tagsWas = showTags(saved.tags);
        draft.was = wasOf(saved.title, saved.body, draft.tagsWas); theirs = null; keep();
      }
      return;
    }
    if (now) theirs = now;
    waiting = a.status === 0;
    error = theirs ? t('pg_changed') : why(a, true);
  }
  const takeTheirs = (): void => { page = theirs; endWriting(); error = ''; };
  /** The person has seen what is there now and wants their own words: they are made from that version. */
  const keepMine = (): void => { if (draft && theirs) { draft.version = theirs.version; theirs = null; void save(); } };

  async function remove(path: string, name: string): Promise<boolean> {
    const at = scope();
    if (!await confirmProductAction({ title: t('pg_delete_ask'), message: name, confirmLabel: t('msg_action_delete'), tone: 'danger' }) || !current(at)) return false;
    const a = await ask('DELETE', path, undefined, at);
    if (!current(at)) return false;
    error = ok(a) ? '' : why(a);
    void load();
    return ok(a);
  }
  async function showVersions(): Promise<void> {
    if (!page) return;
    if (versions) { versions = null; return; }
    const at = scope(), id = page.id;
    const a = await ask('GET', `pages/${encodeURIComponent(page.id)}/versions`);
    if (!current(at) || page?.id !== id) return;
    if (ok(a)) versions = a.body.versions as Version[]; else error = why(a);
  }
  /** An earlier version comes back as something one can still look at and change before it is saved. */
  async function bringBack(version: number): Promise<void> {
    if (!page) return;
    const from = page, at = scope();
    const a = await ask('GET', `pages/${encodeURIComponent(from.id)}/versions/${version}`);
    if (!current(at) || page !== from) return;
    if (!ok(a)) { error = why(a); return; }
    write(from);
    if (draft) { draft.title = String(a.body.title); draft.body = String(a.body.body); keep(); }
  }

  /** A step that could not reach the server waits on this device; false where it cannot be kept here. */
  async function wait(step: WaitingStep, at: Scope): Promise<boolean> {
    if (!sameLogin(at) || !await keepWaitingTask(at.owner, at.serverId, at.channelId, step)) return false;
    if (!current(at)) return true;
    waitingSteps = [...waitingSteps, step];
    error = t('ui_offline_waiting');
    return true;
  }
  const keyOf = (): string => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

  async function addTask(): Promise<void> {
    const title = newTask.trim();
    if (!title || busy) return;
    const at = scope(), seen = sameTitled(tasks, owner, title);
    busy = true;
    const a = await ask('POST', 'tasks', { title }, at);
    const kept = a.status === 0 && await wait({ kind: 'add', key: keyOf(), title, seen }, at);
    if (!current(at)) return;
    busy = false;
    if (kept) { newTask = ''; return; }
    error = ok(a) ? '' : why(a);
    if (ok(a)) newTask = '';
    void load();
  }
  async function changeTask(task: Task, change: Partial<Task>, back: () => void): Promise<void> {
    const at = scope();
    const a = await ask('PATCH', `tasks/${encodeURIComponent(task.id)}`, { ...change, version: task.version }, at);
    // It is shown as it will be, and goes once there is a connection.
    if (a.status === 0 && await wait({ kind: 'change', key: keyOf(), id: task.id, version: task.version, change: change as TaskChange }, at)) return;
    if (!current(at)) return;
    error = ok(a) ? '' : a.body.code === 'CHANGED' ? t('pg_task_changed') : why(a);
    // A field that shows what was refused goes back to what is true.
    if (ok(a)) tasks = tasks.map((one) => (one.id === task.id ? a.body as unknown as Task : one));
    else back();
    void load();
  }

  /**
   * What waits here goes, in the order it was made, each step decided by the server as if it came now. Without a
   * connection it waits on; a task somebody changed meanwhile is not overwritten, and the person is told.
   */
  async function sendWaitingTasks(): Promise<void> {
    const at = scope();
    if (flushing || !current(at) || !at.channelId) return;
    const token = {}; flushing = token;
    const channel = at.channelId;
    let sent = false;
    try {
      const steps = await readWaitingTasks(at.owner, channel);
      if (!current(at) || !steps.length) return;
      // The tasks as they are now, whichever tab is open: an added task an earlier answer made is not made again.
      const list = await ask('GET', 'tasks', undefined, at);
      if (!ok(list) || !current(at)) return;
      let there = list.body.tasks as Task[];
      for (const step of steps) {
        if (!current(at)) return;
        if (step.kind === 'add' && madeMeanwhile(step, there, at.owner)) { await dropWaitingTask(at.owner, channel, step.key); continue; }
        const a = step.kind === 'add'
          ? await ask('POST', 'tasks', { title: step.title }, at)
          : await ask('PATCH', `tasks/${encodeURIComponent(step.id)}`, { ...step.change, version: step.version }, at);
        if (!current(at) || a.status === 0) return;
        await dropWaitingTask(at.owner, channel, step.key);
        if (!current(at)) return;
        sent = true;
        if (ok(a)) {
          if (step.kind === 'add') there = [...there, a.body as unknown as Task];
          continue;
        }
        const now = a.body.code === 'CHANGED' ? a.body.current as Task | undefined : undefined;
        if (step.kind === 'change' && now && alreadyChanged(step.change, now)) continue;
        error = a.body.code === 'CHANGED' ? t('pg_task_changed') : why(a);
      }
      if (current(at) && error === t('ui_offline_waiting')) error = '';
    } finally {
      if (flushing === token) flushing = null;
      if (current(at)) {
        const remaining = await readWaitingTasks(at.owner, channel);
        if (current(at)) { waitingSteps = remaining; if (sent && tab === 'tasks') void load(); }
      } else if (visible) void sendWaitingTasks();
    }
  }

  async function turn(to: typeof tab): Promise<void> {
    const at = scope();
    if (to === tab || !await leaveDraft() || !current(at)) return;
    tab = to; error = ''; page = null; versions = null; hits = null; graph = null;
    void load();
  }
  /** What somebody may do here changed: the server is asked again; what is closed to them is gone at once. */
  const ACCESS = ['channel:access-revoked', 'membership:revoked', 'permissions:updated', 'role:granted', 'role:revoked'] as const;
  function onAccess(payload: unknown): void {
    const at = payload as { serverId?: string; channelId?: string | null } | null;
    if (!visible || (at?.channelId ? at.channelId !== channelId : !!at?.serverId && at.serverId !== serverId)) return;
    void load();
  }
  /** Lines with `#` are headings; what is between them is formatted like a message. */
  function parts(body: string): Array<{ heading: string; nodes: FormatNode[] }> {
    const out: Array<{ heading: string; nodes: FormatNode[] }> = [];
    let lines: string[] = [];
    let code = false;
    const flush = () => { if (lines.join('').trim()) out.push({ heading: '', nodes: formatMessage(lines.join('\n')) }); lines = []; };
    for (const line of body.split('\n')) {
      if (line.startsWith('```')) code = !code;
      const heading = code ? null : /^#{1,3} +(.+)$/.exec(line);
      if (heading) { flush(); out.push({ heading: heading[1]!, nodes: [] }); } else lines.push(line);
    }
    flush();
    return out;
  }
  const named = (title: string): Head | undefined => pages.find((one) => one.title.toLowerCase() === title.trim().toLowerCase());
  function follow(title: string): void {
    const to = named(title);
    if (to) void show(to.id); else if (may.write) write(null, title.trim());
  }

  function open(): void {
    const channel = BridgeRegistry.has('getCurrentChannel') ? BridgeRegistry.call<{ _id?: string; name?: string; serverId?: string } | null>('getCurrentChannel') : null;
    if (!channel?._id) { BridgeRegistry.call('toast', t('pg_channel_first'), 'error'); return; }
    closeExclusivePeers('pages');
    viewEpoch++; busy = false; stopLive(); clearTimeout(keepTimer);
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // A task that was half typed is still there after a look at the settings.
    if (channel._id !== channelId || me() !== owner) newTask = '';
    channelId = channel._id; channelName = channel.name ?? '';
    pages = []; tasks = []; waitingSteps = []; page = null; draft = null; theirs = null; versions = null; error = ''; waiting = false; loading = false; may = { write: false, moderate: false };
    hits = null; graph = null; backlinks = []; files = null; query = ''; keptAt = null;
    if (tab === 'files') tab = 'pages';
    const members = BridgeRegistry.has('getCurrentServerMembers') ? BridgeRegistry.call<Array<Record<string, unknown>>>('getCurrentServerMembers') ?? [] : [];
    people = members.map((m) => ({ id: String(m.userId ?? m._id ?? ''), name: String(m.nickname || m.displayName || m.username || '') })).filter((m) => m.id && m.name);
    visible = true;
    owner = me(); serverId = channel.serverId ?? '';
    void load();
    void resume(scope());
  }
  /** What was being written here when Bridge was closed or the connection was lost. */
  async function resume(at: Scope): Promise<void> {
    const kept = await readPageDraft(at.owner, at.channelId);
    if (!kept || !current(at) || draft) return;
    tab = 'pages'; draft = kept;
    void load();
    // Typed together: back in the shared text, where what was not sent yet goes on top of it.
    if (kept.id) void goLive(kept.id);
  }
  function close(restore = true): void {
    // A page being written, typed together or not, is opened again as being written: a look at the settings and back
    // goes on where it was. Cancel and Done end it.
    if (visible) keep();
    // A title that was being changed is saved as when one leaves its field.
    const at = document.activeElement;
    if (visible && at instanceof HTMLElement && at.matches('.pg-task-title')) at.blur();
    if (visible) void live?.flush();
    stopLive();
    visible = false; loads++; viewEpoch++; busy = false; draft = null; theirs = null;
    if (restore && returnFocus?.isConnected) queueMicrotask(() => returnFocus?.focus());
    returnFocus = null;
  }
  const leave = async (): Promise<void> => { const at = scope(); if (await leaveDraft() && current(at)) close(); };
  /** Somebody changed something here. What one is writing stays; saving says whether it is still up to date. */
  function onChanged(payload: unknown): void {
    const what = payload as { channelId?: unknown; kind?: unknown; id?: unknown; seq?: unknown } | null;
    if (!visible || what?.channelId !== channelId) return;
    if (live && draft && what.id === draft.id && typeof what.seq === 'number') void live.heard(what.seq);
    if (what.kind === 'form') { formsChanged++; return; }
    if (what.kind === 'playlist') { playlistsChanged++; return; }
    if (what.kind === (tab === 'pages' ? 'page' : 'task')) void load();
    if (page && !draft && what.id === page.id) void show(page.id, true);
  }
  /** What happened while the connection was gone was told to nobody here. */
  function onConnected(): void {
    if (!visible) return;
    if (live) { void live.flush(); void live.heard(live.seq + 1); }
    void sendWaitingTasks();
    if (waiting) { void save(); return; }
    if (!draft) error = '';
    void load();
    if (page && !draft) void show(page.id, true);
  }
  const onSessionEnded = (): void => { sessionEpoch++; close(false); newTask = ''; shut(); waitingSteps = []; owner = ''; };

  onMount(() => {
    BridgeRegistry.register('openChannelPages', open); BridgeRegistry.register('closeChannelPages', close);
    socket = BridgeRegistry.get<SocketLike>('socket') ?? null;
    socket?.on('channel:pages', onChanged); socket?.on('connect', onConnected); socket?.on('channel:page-caret', onCaret);
    for (const event of ACCESS) socket?.on(event, onAccess);
    window.addEventListener('pagehide', keep); window.addEventListener('online', onConnected);
    document.addEventListener('bridge:auth-logout', onSessionEnded, { capture: true });
  });
  onDestroy(() => {
    viewEpoch++; visible = false;
    BridgeRegistry.unregister('openChannelPages'); BridgeRegistry.unregister('closeChannelPages');
    socket?.off?.('channel:pages', onChanged); socket?.off?.('connect', onConnected); socket?.off?.('channel:page-caret', onCaret);
    for (const event of ACCESS) socket?.off?.(event, onAccess);
    window.removeEventListener('pagehide', keep); window.removeEventListener('online', onConnected);
    document.removeEventListener('bridge:auth-logout', onSessionEnded, true);
    clearTimeout(keepTimer);
    stopLive();
  });
</script>

{#snippet formatted(nodes: FormatNode[])}
  {#each nodes as node, index (index)}
    {#if node.kind === 'text'}{#each node.text.split(/\[\[([^[\]\n]{1,120})\]\]/) as piece, at (at)}{#if at % 2}<button type="button" class="pg-link" class:missing={!named(piece)} disabled={!named(piece) && !may.write} title={named(piece) ? undefined : t('pg_new')} onclick={() => follow(piece)}>{piece}</button>{:else}{piece}{/if}{/each}{:else if node.kind === 'strong'}<strong>{@render formatted(node.children)}</strong>{:else if node.kind === 'em'}<em>{@render formatted(node.children)}</em>{:else if node.kind === 'underline'}<u>{@render formatted(node.children)}</u>{:else if node.kind === 'strike'}<s>{@render formatted(node.children)}</s>{:else if node.kind === 'code'}<code>{node.text}</code>{:else if node.kind === 'codeblock'}<pre><code>{node.text}</code></pre>{:else if node.kind === 'quote'}<blockquote>{@render formatted(node.children)}</blockquote>{:else if node.kind === 'link'}<a href={node.href} target="_blank" rel="noopener noreferrer">{node.text}</a>{/if}
  {/each}
{/snippet}

{#if visible}
<div class="pg-overlay" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) void leave(); }}>
  <div class="pg-panel" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="pg-title" use:focusTrap={{ initialFocus: '.pg-close' }} onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); void leave(); } }}>
    <header>
      <h2 id="pg-title">{t('pg_title')} <span>#{channelName}</span></h2>
      <button class="pg-close" type="button" onclick={() => void leave()} aria-label={t('close')}>✕</button>
    </header>
    <div class="pg-tabs" role="group" aria-labelledby="pg-title">
      <button type="button" aria-pressed={tab === 'pages'} onclick={() => void turn('pages')}>{t('pg_pages')}</button>
      <button type="button" aria-pressed={tab === 'tasks'} onclick={() => void turn('tasks')}>{t('pg_tasks')}</button>
      <button type="button" aria-pressed={tab === 'forms'} onclick={() => void turn('forms')}>{t('fm_title', 'Formlar')}</button>
      <button type="button" aria-pressed={tab === 'playlists'} onclick={() => void turn('playlists')}>{t('mlc_tab')}</button>
      {#if serverId}<button type="button" aria-pressed={tab === 'files'} onclick={() => void turn('files')}>{t('ws_files', 'Dosyalar')}</button>{/if}
    </div>
    <div class="pg-body">
      {#if error}<p class="pg-error" role="alert">{error}</p>{/if}
      {#if tab === 'pages'}
        {#if draft}
          <form oninput={keepSoon} onsubmit={(e) => { e.preventDefault(); void save(); }}>
            <label>{t('forum_title')}<input maxlength="120" bind:value={draft.title} bind:this={titleField} oninput={retitled} /></label>
            <label>{t('pg_text')}<textarea rows="12" maxlength="50000" bind:value={draft.body} bind:this={bodyArea} oninput={typed} onkeyup={caretMoved} onclick={caretMoved} onselect={caretMoved}></textarea></label>
            {#if others.length}<ul class="pg-others" aria-label={t('pg_others_here')} data-testid="page-others">{#each others as o (o.replica)}<li>{t('pg_caret_at', undefined, { name: o.name, line: o.line, column: o.column })}</li>{/each}</ul>{/if}
            <label>{t('ws_tags', 'Etiketler')}<input bind:value={draft.tags} bind:this={tagsField} oninput={retitled} placeholder={t('ws_tags_hint', 'virgülle ayır: rehber, kurallar')} /></label>
            {#if draft.tags && parseTags(draft.tags).dropped}<p class="pg-muted">{t('ws_tags_dropped', 'En fazla 10 etiket; harf, rakam, - ve _ kullanılabilir. Uymayanlar kaydedilmez.')}</p>{/if}
            <p class="pg-muted">{t('pg_hint')}</p>
            {#if liveStatus}<p class="pg-muted pg-live" role="status" data-testid="page-live">{t('pg_live_together')} · {liveLabel(liveStatus)}</p>{/if}
            {#if theirs}
              <section class="pg-theirs" aria-label={t('pg_theirs')}><h3>{t('pg_theirs')}: {theirs.title}</h3><pre>{theirs.body}</pre></section>
              <div class="pg-row"><button type="button" onclick={takeTheirs}>{t('pg_take')}</button><button type="button" class="main" disabled={busy} onclick={keepMine}>{t('pg_keep')}</button></div>
            {:else}
              <div class="pg-row pg-foot"><button type="button" onclick={() => void leaveDraft()}>{t('cancel')}</button><button type="submit" class="main" disabled={busy}>{busy ? t('ui_saving') : liveStatus && liveStatus !== 'loading' ? t('pg_live_done') : t('save')}</button></div>
            {/if}
          </form>
        {:else if page}
          <article>
            <button type="button" onclick={() => { page = null; versions = null; error = ''; }}>← {t('pg_pages')}</button>
            <h3>{page.title}</h3>
            {#if keptAt}<p class="pg-muted" role="status" data-testid="page-kept">{t('pg_kept_at', undefined, { date: when(keptAt) })}</p>{/if}
            <p class="pg-muted">{t('pg_version', undefined, { version: page.version, date: when(page.updatedAt) })}</p>
            {#if page.tags?.length}<p class="pg-tags">{#each page.tags as tag (tag)}<button type="button" class="pg-tag" onclick={() => { page = null; query = `#${tag}`; void search(); }}>#{tag}</button>{/each}</p>{/if}
            <div class="pg-text">
              {#each parts(page.body) as part, index (index)}{#if part.heading}<h4>{part.heading}</h4>{:else}<div class="pg-words">{@render formatted(part.nodes)}</div>{/if}{/each}
            </div>
            <div class="pg-row pg-foot">
              <button type="button" data-testid="page-download" onclick={() => { if (page) downloadPage(page); }}>{t('pgf_download')}</button>
              {#if page.version > 1}<button type="button" aria-expanded={!!versions} onclick={() => void showVersions()}>{t('pg_versions')}</button>{/if}
              {#if page.createdBy === me() || may.moderate}<button type="button" class="danger" onclick={async () => { if (page && await remove(`pages/${encodeURIComponent(page.id)}`, page.title)) page = null; }}>{t('msg_action_delete')}</button>{/if}
              {#if may.write}<button type="button" class="main" onclick={() => write(page)}>{t('pg_edit')}</button>{/if}
            </div>
            {#if backlinks.length}
              <section class="pg-back" aria-label={t('ws_linked_from', 'Buraya bağlananlar')}><h4>{t('ws_linked_from', 'Buraya bağlananlar')}</h4>
                <ul>{#each backlinks as one (one.id)}<li><button type="button" class="pg-open" onclick={() => void show(one.id)}>{one.title}</button></li>{/each}</ul>
              </section>
            {/if}
            {#if versions}
              <ul>{#each versions as one (one.version)}<li><span>{one.title}<small>{t('pg_version', undefined, { version: one.version, date: when(one.savedAt) })}</small></span>{#if may.write}<button type="button" onclick={() => void bringBack(one.version)}>{t('pg_bring_back')}</button>{/if}</li>{/each}</ul>
            {/if}
          </article>
        {:else}
          <form class="pg-add" role="search" onsubmit={(e) => { e.preventDefault(); void search(); }}>
            <input type="search" bind:value={query} maxlength="101" aria-label={t('ws_search', 'Sayfalarda ara')} placeholder={t('ws_search_hint', 'Kelime ya da #etiket')} oninput={() => { if (!query.trim()) hits = null; }} />
            <label class="pg-inline"><input type="checkbox" bind:checked={everywhere} onchange={() => { if (query.trim()) void search(); }} />{t('ws_everywhere', 'Tüm kanallarda')}</label>
            <button type="submit">{t('ws_search_go', 'Ara')}</button>
          </form>
          <div class="pg-row">
            <button type="button" aria-pressed={!!graph} onclick={() => void showGraph()}>{t('ws_graph', 'Bağlantı haritası')}</button>
            {#if serverId}<button type="button" aria-pressed={asking} data-testid="ka-open" onclick={() => { asking = !asking; }}>{t('ka_open')}</button>{/if}
            {#if may.write}<button type="button" data-testid="page-from-file" onclick={() => pageFileInput?.click()}>{t('pgf_from_file')}</button><input class="pg-file" type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" bind:this={pageFileInput} data-testid="page-file" tabindex="-1" aria-hidden="true" onchange={(e) => void pageFromChosen((e.currentTarget as HTMLInputElement).files?.[0])} /><button type="button" class="main" onclick={() => write(null)}>{t('pg_new')}</button>{/if}
          </div>
          {#if asking && serverId}
            {#await import('./workspace/AskPart.svelte') then part}<part.default {serverId} {channelId} onOpen={(id) => { asking = false; void show(id); }} />{/await}
          {/if}
          {#if graph}<LinkGraph nodes={graph.nodes} edges={graph.edges} missing={graph.missing} onOpen={(id) => { graph = null; void show(id); }} />{/if}
          {#if hits}
            {#if !hits.length}<p class="pg-muted" role="status">{t('ws_no_hits', 'Bulunamadı.')}</p>{/if}
            <ul aria-label={t('ws_results', 'Bulunanlar')}>{#each hits as hit (hit.channelId + hit.id)}
              <li>{#if hit.channelId === channelId}<button type="button" class="pg-open" onclick={() => void show(hit.id)}>{hit.title}<small>{hit.snippet}</small></button>
              {:else}<span class="pg-hit">{hit.title} <small>#{hit.channelName} · {hit.snippet}</small></span>{/if}</li>
            {/each}</ul>
          {/if}
          {#if keptAt}<p class="pg-muted" role="status" data-testid="pages-kept">{t('pg_kept_at', undefined, { date: when(keptAt) })}</p>{/if}
          {#if loading && !pages.length}<p class="pg-muted" role="status">{t('loading')}</p>
          {:else if !pages.length && !error}<p class="pg-muted">{t('pg_none')}</p>{/if}
          {#if !hits}<ul>{#each pages as one (one.id)}<li><button type="button" class="pg-open" onclick={() => void show(one.id)}>{one.title}<small>{when(one.updatedAt)}{#if one.tags?.length} · {one.tags.map((x) => `#${x}`).join(' ')}{/if}</small></button></li>{/each}</ul>{/if}
        {/if}
      {:else if tab === 'forms'}
        {#key channelId}<FormsPart {channelId} changed={formsChanged} />{/key}
      {:else if tab === 'playlists'}
        {#key channelId}<PlaylistsPart {channelId} changed={playlistsChanged} />{/key}
      {:else if tab === 'files'}
        {#if loading && !files}<p class="pg-muted" role="status">{t('loading')}</p>
        {:else if files && !files.length}<p class="pg-muted">{t('ws_no_files', 'Okuyabildiğin kanallarda henüz dosya paylaşılmadı.')}</p>{/if}
        <ul>{#each files ?? [] as f (f.messageId)}
          <li><a class="pg-open" href={f.url} target="_blank" rel="noopener noreferrer">{f.name || f.url}<small>#{f.channelName} · {f.from} · {when(f.at)}</small></a></li>
        {/each}</ul>
      {:else}
        {#if may.write}
          <form class="pg-add" onsubmit={(e) => { e.preventDefault(); void addTask(); }}>
            <input maxlength="300" bind:value={newTask} placeholder={t('pg_task')} aria-label={t('pg_task')} />
            <button type="submit" class="main" disabled={busy || !newTask.trim()}>{t('markup_ekle_eeeb1da')}</button>
          </form>
        {/if}
        <div class="pg-row"><button type="button" aria-pressed={board} onclick={() => { board = !board; }}>{t('ws_board', 'Pano')}</button></div>
        {#if loading && !tasks.length}<p class="pg-muted" role="status">{t('loading')}</p>
        {:else if !tasks.length && !waitingAdds.length && !error}<p class="pg-muted">{t('pg_no_tasks')}</p>{/if}
        {#if waitingAdds.length}
          <ul class="pg-waiting" aria-label={t('ui_offline_waiting')}>{#each waitingAdds as step (step.key)}
            <li class="pg-task"><span class="pg-task-title">{step.title}</span><small class="pg-muted">{t('ui_offline_waiting')}</small></li>
          {/each}</ul>
        {/if}
        {#if board}
          <div class="pg-board">
            {#each COLUMNS as column, ci (column)}
              <section class="pg-col" aria-label={columnName(column)}>
                <h4>{columnName(column)} <small>{shownTasks.filter((x) => statusOf(x) === column).length}</small></h4>
                <ul>{#each shownTasks.filter((x) => statusOf(x) === column) as task (task.id)}
                  <li class="pg-card"><span>{task.title}</span>
                    {#if may.write}<span class="pg-moves">
                      <button type="button" disabled={ci === 0} aria-label={ci > 0 ? `${task.title}: ${columnName(COLUMNS[ci - 1]!)}` : task.title} onclick={() => void moveTask(task, -1)}>←</button>
                      <button type="button" disabled={ci === COLUMNS.length - 1} aria-label={ci < COLUMNS.length - 1 ? `${task.title}: ${columnName(COLUMNS[ci + 1]!)}` : task.title} onclick={() => void moveTask(task, 1)}>→</button>
                    </span>{/if}
                  </li>
                {/each}</ul>
              </section>
            {/each}
          </div>
        {:else}
        <ul>
          {#each shownTasks as task (task.id)}
            <li class="pg-task" class:done={task.done}>
              <input type="checkbox" checked={task.done} disabled={!may.write} aria-label={task.title} onchange={(e) => { const el = e.currentTarget; void changeTask(task, { done: el.checked }, () => { el.checked = task.done; }); }} />
              <textarea class="pg-task-title" rows={Math.min(5, Math.ceil(task.title.length / 34) || 1)} value={task.title} maxlength="300" readonly={!may.write} aria-label={t('pg_task')} onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} onchange={(e) => { const el = e.currentTarget; const back = () => { el.value = task.title; }; if (el.value.trim()) void changeTask(task, { title: el.value }, back); else back(); }}></textarea>
              <select value={task.assigneeId ?? ''} disabled={!may.write} aria-label={t('pg_who')} onchange={(e) => { const el = e.currentTarget; void changeTask(task, { assigneeId: el.value || null }, () => { el.value = task.assigneeId ?? ''; }); }}>
                <option value="">{t('markup_kimse_57f657e')}</option>
                {#if task.assigneeId && !people.some((one) => one.id === task.assigneeId)}<option value={task.assigneeId}>{t('pg_somebody')}</option>{/if}
                {#each people as one (one.id)}<option value={one.id}>{one.name}</option>{/each}
              </select>
              <input type="date" class:late={!task.done && !!task.dueAt && task.dueAt < Date.now()} value={dayOf(task.dueAt)} disabled={!may.write} aria-label={t('pg_due')} onchange={(e) => { const el = e.currentTarget; void changeTask(task, { dueAt: endOf(el.value) }, () => { el.value = dayOf(task.dueAt); }); }} />
              {#if may.write && (task.createdBy === me() || may.moderate)}<button type="button" class="danger" aria-label={`${t('msg_action_delete')}: ${task.title}`} onclick={() => void remove(`tasks/${encodeURIComponent(task.id)}`, task.title)}>✕</button>{/if}
            </li>
          {/each}
        </ul>
        {/if}
      {/if}
    </div>
  </div>
</div>
{/if}

<style>
.pg-overlay{position:fixed;inset:0;z-index:var(--layer-modal);display:grid;place-items:center;padding:max(24px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left));background:color-mix(in srgb,var(--bg-0) 82%,transparent)}
.pg-panel{width:min(820px,100%);height:min(760px,calc(min(var(--bridge-visual-viewport-height,100dvh),100dvh) - 48px));display:flex;flex-direction:column;overflow:hidden;color:var(--text-primary);background:var(--bg-2);border:1px solid var(--border-strong);border-radius:var(--radius-modal);box-shadow:var(--shadow-xl)}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px}
h2{margin:0;font-size:var(--text-lg);overflow-wrap:anywhere}
h2 span,small,.pg-muted{color:var(--text-muted);font-size:var(--text-sm);font-weight:400}
.pg-tabs{display:flex;flex-wrap:wrap;gap:6px;padding:0 18px 12px;border-bottom:1px solid var(--border)}
.pg-body{flex:1;padding:16px 18px 20px;overflow:auto;scroll-padding-bottom:72px}
button,input,select,textarea{font:inherit;color:var(--text-primary);border:1px solid var(--border);border-radius:var(--radius-control)}
button{min-height:32px;padding:6px 11px;background:var(--bg-3);cursor:pointer}
button[aria-pressed='true']{color:var(--brand-ink);background:var(--brand-bg);font-weight:700}
.main{color:var(--text-on-solid);background:var(--brand-ink);border-color:transparent;font-weight:700}
.danger{color:var(--danger-text);background:var(--danger-bg)}
button:disabled{opacity:.55;cursor:not-allowed}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
input,select,textarea{padding:7px 9px;background:var(--bg-input);min-width:0;box-sizing:border-box}
label{display:grid;gap:5px;margin-bottom:12px;color:var(--text-secondary);font-size:var(--text-sm)}
textarea{resize:vertical;line-height:1.5}
.pg-file{display:none}
.pg-row{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin:12px 0}
/* What is to be done with a page stays there however long it is. */
.pg-foot{position:sticky;bottom:-20px;margin:0;padding:10px 0;background:var(--bg-2);border-top:1px solid var(--border)}
ul{display:grid;gap:7px;margin:0;padding:0;list-style:none}
li{display:flex;align-items:center;gap:8px;justify-content:space-between;min-width:0}
li>span{min-width:0;overflow-wrap:anywhere}
li>button{flex:none}
li>.pg-open{flex:1}
.pg-task-title{resize:none;overflow-wrap:anywhere}
li small{display:block}
.pg-open{flex:1;min-width:0;padding:10px 12px;text-align:start;overflow-wrap:anywhere}
.pg-text{margin:12px 0;line-height:1.55;overflow-wrap:anywhere}
.pg-words{white-space:pre-wrap}
.pg-text pre,.pg-theirs pre{margin:6px 0;padding:10px;overflow:auto;white-space:pre-wrap;background:var(--bg-1);border-radius:var(--radius-control)}
.pg-text blockquote{margin:4px 0;padding-inline-start:10px;border-inline-start:3px solid var(--border-strong)}
.pg-text a,.pg-link{color:var(--brand-ink)}
.pg-link{display:inline;min-height:24px;padding:0 3px;background:none;border:0;text-decoration:underline}
.pg-link.missing{text-decoration-style:dashed}
.pg-theirs{max-height:220px;overflow:auto}
h3,h4{margin:12px 0 4px;overflow-wrap:anywhere}
.pg-add{display:flex;gap:8px;margin-bottom:14px}
.pg-add input,.pg-task-title{flex:1}
.pg-task select{max-width:150px}
.pg-task input[type='checkbox']{width:24px;height:24px;flex:none}
.pg-task.done .pg-task-title{color:var(--text-muted);text-decoration:line-through}
.late{color:var(--danger-text)}
.pg-tags{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0}
.pg-tag{min-height:26px;padding:2px 8px;font-size:var(--text-sm)}
.pg-inline{display:flex;align-items:center;gap:6px;margin:0;white-space:nowrap}
.pg-hit{flex:1;padding:8px 12px;overflow-wrap:anywhere}
.pg-back{margin-top:14px}
.pg-board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.pg-col{padding:8px;background:var(--bg-1);border-radius:var(--radius-control);min-width:0}
.pg-col h4{margin:0 0 8px}
.pg-card{padding:8px;background:var(--bg-3);border-radius:var(--radius-control);align-items:flex-start}
.pg-card>span:first-child{overflow-wrap:anywhere;min-width:0}
.pg-moves{display:flex;gap:4px;flex:none}
.pg-moves button{min-height:28px;padding:2px 8px}
a.pg-open{display:block;color:var(--text-primary);text-decoration:none;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-3)}
.pg-error{margin:0 0 12px;padding:9px 11px;color:var(--danger-text);background:var(--danger-bg);border-radius:var(--radius-control)}
@media(max-width:620px){
  .pg-overlay{padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left)}
  .pg-panel{height:min(var(--bridge-visual-viewport-height,100dvh),100dvh);border:0;border-radius:0}
  header{padding-top:max(14px,env(safe-area-inset-top))}
  .pg-body{padding-bottom:max(20px,env(safe-area-inset-bottom))}
  .pg-foot{bottom:calc(-1*max(20px,env(safe-area-inset-bottom)));padding-bottom:max(10px,env(safe-area-inset-bottom))}
  button{min-height:44px}
  .pg-link{min-height:24px}
  .pg-task{flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--border)}
  .pg-task-title{flex-basis:calc(100% - 40px)}
  .pg-task select{flex:1;max-width:none}
  .pg-board{grid-template-columns:1fr}
}
  .pg-others { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 12px; color: var(--text-muted); font-size: var(--text-sm); }
</style>
