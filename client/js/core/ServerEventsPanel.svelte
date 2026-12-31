<script lang="ts">
  import { localeTag, t } from './i18n/reactive.svelte.ts';
  import { onDestroy, onMount } from 'svelte';
  import { BridgeRegistry } from './bridge-registry.js';
  import { focusTrap } from './a11y/focusTrap.ts';
  import { createLogger } from './logger.js';
  import { confirmProductAction } from './product-dialog.ts';

  const log = createLogger('ServerEvents');
  const MANAGE_SERVER = 1 << 3;
  const ADMINISTRATOR = 1 << 30;
  type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;
  const filters = ['upcoming', 'past', 'all', 'communities'] as const;
  type Filter = typeof filters[number];
  type Rsvp = 'interested' | 'going' | 'not_going';
  type SocketLike = { on(event: string, handler: (payload: unknown) => void): void; off?(event: string, handler: (payload: unknown) => void): void };
  interface EventRow {
    id: string; title: string; description: string; location: string; startsAt: number; endsAt: number | null;
    serverId: string; serverName: string; nextOccurrenceAt: number | null;
    status: string; rsvpCount: number; myRsvp: Rsvp | null; channelId: string | null;
    pendingInvitation: boolean;
    recurrence: { freq: RepeatFreq; count: number } | null;
    /** Voice-channel activity the event is for (server migration 105); unknown values are dropped. */
    activity: ScheduledActivity | null;
    /** Cancelled occurrence indexes (server migration 101). */
    skips: number[];
  }
  type RepeatFreq = 'daily' | 'weekly' | 'monthly';
  type ScheduledActivity = 'watch-together' | 'chess' | 'draw-together';
  const SCHEDULED_ACTIVITIES: readonly ScheduledActivity[] = ['watch-together', 'chess', 'draw-together'];
  /** Activities the voice-room host (ActivityHostPanel) can mount. Watch Together has no client mount until the
   *  owner's CSP decision, so it is neither offered for new schedules nor started from an event. */
  const HOST_ACTIVITIES: readonly ScheduledActivity[] = ['chess', 'draw-together'];
  function activityLabel(activity: ScheduledActivity): string {
    if (activity === 'watch-together') return t('event_activity_watch_together', 'Etkinlik: Birlikte İzle');
    if (activity === 'chess') return t('event_activity_chess', 'Etkinlik: Satranç');
    return t('event_activity_draw_together', 'Etkinlik: Birlikte Çiz');
  }
  const REPEAT_FREQS: RepeatFreq[] = ['daily', 'weekly', 'monthly'];
  function activityOptionLabel(activity: ScheduledActivity): string {
    if (activity === 'watch-together') return t('event_activity_option_watch_together', 'Birlikte İzle');
    if (activity === 'chess') return t('event_activity_option_chess', 'Satranç');
    return t('event_activity_option_draw_together', 'Birlikte Çiz');
  }
  interface VoiceChannelOption { id: string; name: string }
  /** Voice channels of the open community: activities run in voice rooms (server ACTIVITY_NEEDS_VOICE_CHANNEL). */
  function voiceChannels(sid: string): VoiceChannelOption[] {
    let rows: unknown;
    try { rows = BridgeRegistry.call<unknown>('getCurrentServerChannels'); } catch { return []; }
    if (!Array.isArray(rows)) return [];
    const out: VoiceChannelOption[] = [];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as { _id?: unknown; name?: unknown; type?: unknown; serverId?: unknown };
      if (typeof row._id !== 'string' || !row._id) continue;
      if (String(row.type ?? '').toLowerCase() !== 'voice') continue;
      if (typeof row.serverId === 'string' && row.serverId !== sid) continue;
      out.push({ id: row._id, name: typeof row.name === 'string' && row.name ? row.name : row._id });
    }
    return out;
  }

  let visible = $state(false);
  let loading = $state(false);
  let loadingMore = $state(false);
  let creating = $state(false);
  let mutationBusy = $state('');
  let channelRequest = $state<AbortController | null>(null);
  let error = $state('');
  let serverId = $state('');
  let serverName = $state('');
  let filter = $state<Filter>('upcoming');
  let events = $state<EventRow[]>([]);
  let total = $state(0);
  let truncatedServers = $state(false);
  let invitationEventId = $state('');
  let inviteUsername = $state('');
  let invitationNotice = $state('');
  // D10-19-06: events made from a calendar file, and those left out with why.
  let importing = $state(false);
  let importInput = $state<HTMLInputElement | null>(null);
  let importResult = $state<{ created: number; skipped: Array<{ title: string | null; reason: string }> } | null>(null);
  let canManage = $state(false);
  let createOpen = $state(false);
  let editingId = $state('');
  let title = $state('');
  let description = $state('');
  let location = $state('');
  let startsAt = $state('');
  let endsAt = $state('');
  // X-P10-C recurrence (server migration 099): '' = one-off; count 2..52.
  let repeatFreq = $state<'' | RepeatFreq>('');
  let repeatCount = $state(4);
  // X-P10-C activity scheduling (server migration 105). '' = none. The originals are what the edited event had.
  let eventChannel = $state('');
  let eventActivity = $state<'' | ScheduledActivity>('');
  let originalChannel = $state('');
  let originalActivity = $state<'' | ScheduledActivity>('');
  let channelOptions = $state<VoiceChannelOption[]>([]);
  const activityAllowed = $derived(channelOptions.some((option) => option.id === eventChannel));
  // A stored activity the host cannot mount stays selectable so an edit never silently drops it.
  const pickerActivities = $derived(SCHEDULED_ACTIVITIES.filter((activity) => HOST_ACTIVITIES.includes(activity) || activity === originalActivity));
  let boundSocket: SocketLike | null = null;
  let returnFocus: HTMLElement | null = null;
  let loadVersion = 0;

  function api(): ApiFetch | null { return BridgeRegistry.get<ApiFetch>('apiFetch') ?? null; }
  function currentServer(): { _id?: string; name?: string } | null {
    try { return BridgeRegistry.call<{ _id?: string; name?: string } | null>('currentServer') ?? null; } catch { return null; }
  }
  function safeError(status: number, action: 'load' | 'rsvp' | 'create' | 'update' | 'delete' | 'occurrence'): string {
    if (status === 403) return action === 'create' || action === 'update' || action === 'delete' ? t("ui_etkinligi_yonetme_yetkin_yok", "Etkinliği yönetme yetkin yok.") : t("ui_bu_etkinlige_erisimin_yok", "Bu etkinliğe erişimin yok.");
    if (status === 404) return t("ui_etkinlik_artik_bulunamiyor", "Etkinlik artık bulunamıyor.");
    if (status === 429) return t("ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene", "Çok hızlı işlem yapılıyor. Biraz sonra tekrar dene.");
    if (action === 'rsvp') return t("ui_katilim_yaniti_kaydedilemedi", "Katılım yanıtı kaydedilemedi.");
    if (action === 'create') return t("ui_etkinlik_olusturulamadi", "Etkinlik oluşturulamadı.");
    if (action === 'update') return t("ui_etkinlik_guncellenemedi", "Etkinlik güncellenemedi.");
    if (action === 'delete') return t("ui_etkinlik_silinemedi", "Etkinlik silinemedi.");
    if (action === 'occurrence') return status === 409 ? t('event_occurrence_conflict', 'Bu tarih değiştirilemedi: en az bir tarih kalmalı veya etkinlik az önce değişti.') : t('event_occurrence_failed', 'Tarih güncellenemedi.');
    return t("ui_etkinlikler_yuklenemedi", "Etkinlikler yüklenemedi.");
  }
  function normalize(value: unknown, defaultServerId: string): EventRow | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id : '';
    const eventTitle = typeof row.title === 'string' ? row.title : '';
    const start = Date.parse(String(row.starts_at ?? ''));
    const next = Date.parse(String(row.next_occurrence_at ?? ''));
    const eventServer = defaultServerId || (typeof row.server_id === 'string' ? row.server_id : '');
    if (!id || !eventTitle || !eventServer || !Number.isFinite(start)) return null;
    const rawRsvp = typeof row.my_rsvp === 'string' ? row.my_rsvp : null;
    return {
      id, title: eventTitle,
      description: typeof row.description === 'string' ? row.description : '',
      location: typeof row.location === 'string' ? row.location : '',
      startsAt: start,
      endsAt: row.ends_at ? Date.parse(String(row.ends_at)) : null,
      serverId: eventServer,
      serverName: typeof row.server_name === 'string' ? row.server_name : '',
      nextOccurrenceAt: Number.isFinite(next) ? next : null,
      status: typeof row.status === 'string' ? row.status : 'scheduled',
      rsvpCount: Math.max(0, Number(row.rsvp_count) || 0),
      myRsvp: rawRsvp === 'going' || rawRsvp === 'interested' || rawRsvp === 'not_going' ? rawRsvp : null,
      channelId: typeof row.channel_id === 'string' ? row.channel_id : null,
      activity: SCHEDULED_ACTIVITIES.includes(row.activity as ScheduledActivity) ? row.activity as ScheduledActivity : null,
      pendingInvitation: row.my_invitation === 'pending',
      recurrence: REPEAT_FREQS.includes(row.recurrence_freq as RepeatFreq) && Number(row.recurrence_count) >= 2 && Number(row.recurrence_count) <= 52
        ? { freq: row.recurrence_freq as RepeatFreq, count: Number(row.recurrence_count) } : null,
      skips: Array.isArray(row.recurrence_skips)
        ? [...new Set(row.recurrence_skips.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0 && n < Number(row.recurrence_count)))].sort((a, b) => a - b)
        : [],
    };
  }
  function recurrenceBody(): { freq: RepeatFreq; count: number } | null {
    if (!repeatFreq) return null;
    return { freq: repeatFreq, count: Math.min(52, Math.max(2, Math.round(Number(repeatCount) || 2))) };
  }
  function recurrenceSummary(r: { freq: RepeatFreq; count: number }): string {
    if (r.freq === 'daily') return t('event_repeat_summary_daily', 'Her gün · {count} kez', { count: r.count });
    if (r.freq === 'weekly') return t('event_repeat_summary_weekly', 'Her hafta · {count} kez', { count: r.count });
    return t('event_repeat_summary_monthly', 'Her ay · {count} kez', { count: r.count });
  }
  /** Start of occurrence n in UTC: the same arithmetic as server/lib/eventRecurrence.ts occurrenceStart(). */
  function occurrenceAt(start: number, freq: RepeatFreq, n: number): number {
    if (freq === 'daily') return start + n * 86_400_000;
    if (freq === 'weekly') return start + n * 7 * 86_400_000;
    const from = new Date(start);
    const d = new Date(start);
    d.setUTCMonth(from.getUTCMonth() + n + 1, 0);
    d.setUTCDate(Math.min(from.getUTCDate(), d.getUTCDate()));
    return d.getTime();
  }
  async function setOccurrence(event: EventRow, at: number, cancelled: boolean): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (!fetcher || !sid || !canManage || mutationBusy || !event.recurrence) return;
    if (cancelled) {
      const confirmed = await confirmProductAction({
        title: t('event_cancel_occurrence', 'Bu tarihi iptal et'),
        message: t('event_cancel_occurrence_confirm', '{date} tarihindeki oturum iptal edilsin mi? Diğer tarihler değişmez.', { date: formatDate(at) }),
        confirmLabel: t('event_cancel_occurrence', 'Bu tarihi iptal et'), tone: 'danger',
      });
      if (!confirmed) return;
    }
    mutationBusy = `occurrence:${event.id}`; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/${encodeURIComponent(event.id)}/occurrences`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ at: new Date(at).toISOString(), cancelled }),
      });
      if (!response.ok) { error = safeError(response.status, 'occurrence'); await load(true, true); return; }
      await load(true);
    } catch (err) { log.error('event occurrence update failed', err); error = t('event_occurrence_failed', 'Tarih güncellenemedi.'); }
    finally { mutationBusy = ''; }
  }
  function formatDate(epoch: number): string {
    try { return new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(epoch); } catch { return new Date(epoch).toLocaleString(localeTag()); }
  }
  function filterLabel(value: Filter): string {
    switch (value) {
      case 'upcoming': return t('surface_yaklasan_c3e129');
      case 'past': return t('surface_gecmis_be3bbb');
      case 'communities': return t('event_filter_communities');
      case 'all': return t('all');
    }
  }
  function toIso(localValue: string): string | null {
    if (!localValue) return null;
    const date = new Date(localValue);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  // `keepError`: bir mutasyon REDDEDİLDİKTEN sonraki zorunlu tazeleme, o
  // reddin kullanıcıya gösterilen nedenini SİLMEMELİDİR. Aksi hâlde 403/404/429
  // yanıtları sessizce yutulur: liste tazelenir, seçim geri alınır ve kullanıcı
  // neden başarısız olduğunu HİÇ göremez. Elle tazeleme, açılış, filtre ve
  // soket kaynaklı yüklemeler eski hatayı temizlemeyi sürdürür.
  async function load(reset = true, keepError = false): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (!visible || !fetcher || !sid) return;
    const version = ++loadVersion;
    const discovery = filter === 'communities';
    const offset = reset ? 0 : events.length;
    if (reset) { loading = true; loadingMore = false; } else loadingMore = true;
    if (!keepError) error = '';
    try {
      const url = discovery ? '/api/servers/events/upcoming?limit=50'
        : `/api/servers/${encodeURIComponent(sid)}/events?filter=${filter}&limit=20&offset=${offset}`;
      const response = await fetcher(url);
      if (!visible || version !== loadVersion) return;
      if (!response.ok) { error = safeError(response.status, 'load'); if (reset) { events = []; total = 0; } return; }
      const body = await response.json() as { events?: unknown; total?: unknown; truncatedServers?: boolean };
      if (!visible || version !== loadVersion) return;
      const page = (Array.isArray(body.events) ? body.events : [])
        .map(row => normalize(row, discovery ? '' : sid)).filter((event): event is EventRow => event !== null);
      events = reset ? page : [...events, ...page.filter((event) => !events.some((existing) => existing.id === event.id))];
      truncatedServers = discovery && body.truncatedServers === true;
      total = discovery ? events.length : Math.max(events.length, Number(body.total) || 0);
    } catch (err) { log.error('event load failed', err); if (version === loadVersion && visible) error = t("ui_etkinlikler_yuklenemedi", "Etkinlikler yüklenemedi."); }
    finally { if (version === loadVersion) { if (reset) loading = false; else loadingMore = false; } }
  }

  async function loadPermission(): Promise<void> {
    const fetcher = api(); const sid = serverId;
    canManage = false;
    if (!fetcher || !sid) return;
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/me/permissions`);
      if (!response.ok) return;
      const body = await response.json() as { permissions?: unknown };
      const permissions = Number(body.permissions) || 0;
      canManage = (permissions & ADMINISTRATOR) !== 0 || (permissions & MANAGE_SERVER) !== 0;
    } catch { canManage = false; }
  }

  async function setRsvp(event: EventRow, status: Rsvp | null): Promise<void> {
    const fetcher = api(); const sid = event.serverId;
    if (!fetcher || !sid || mutationBusy) return;
    mutationBusy = `rsvp:${event.id}`; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/${encodeURIComponent(event.id)}/rsvp`, status
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) }
        : { method: 'DELETE' });
      if (!response.ok) { error = safeError(response.status, 'rsvp'); await load(true, true); return; }
      await load(true);
    } catch (err) { log.error('event rsvp failed', err); error = t("ui_katilim_yaniti_kaydedilemedi", "Katılım yanıtı kaydedilemedi."); }
    finally { mutationBusy = ''; }
  }

  function resetInvitation(): void {
    invitationEventId = ''; inviteUsername = ''; invitationNotice = '';
  }

  async function sendInvitation(event: EventRow): Promise<void> {
    const fetcher = api();
    const username = inviteUsername.trim();
    if (!fetcher || !username || !canManage || mutationBusy || event.serverId !== serverId) return;
    mutationBusy = `invite:${event.id}`; error = ''; invitationNotice = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(event.serverId)}/events/${encodeURIComponent(event.id)}/invitations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }),
      });
      if (!visible || invitationEventId !== event.id) return;
      if (!response.ok) { error = t('event_invite_failed'); return; }
      inviteUsername = '';
      invitationNotice = response.status === 201 ? t('event_invitation_sent') : t('event_invitation_exists');
    } catch (err) { log.error('event invitation failed', err); error = t('event_invite_failed'); }
    finally { mutationBusy = ''; }
  }

  async function respondToInvitation(event: EventRow, status: 'accepted' | 'declined'): Promise<void> {
    const fetcher = api();
    if (!fetcher || !event.pendingInvitation || mutationBusy) return;
    mutationBusy = `invite-response:${event.id}`; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(event.serverId)}/events/${encodeURIComponent(event.id)}/invitations/me`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
      });
      if (!response.ok) { error = t('event_invite_failed'); await load(true, true); return; }
      await load(true);
    } catch (err) { log.error('event invitation response failed', err); error = t('event_invite_failed'); }
    finally { mutationBusy = ''; }
  }


  // X-P10-C: the calendar file needs the authenticated request, so it is fetched and handed over as a local blob.
  async function downloadCalendar(event: EventRow): Promise<void> {
    const fetcher = api(); const sid = event.serverId;
    if (!fetcher || !sid || mutationBusy) return;
    mutationBusy = `ics:${event.id}`; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/${encodeURIComponent(event.id)}/ics`, { method: 'GET', cache: 'no-store' });
      if (!response.ok) { error = t('event_calendar_failed', 'Takvim dosyası indirilemedi.'); return; }
      const url = URL.createObjectURL(new Blob([await response.text()], { type: 'text/calendar' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'event.ics'; a.rel = 'noopener';
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) { log.error('event calendar export failed', err); error = t('event_calendar_failed', 'Takvim dosyası indirilemedi.'); }
    finally { mutationBusy = ''; }
  }

  const IMPORT_MAX_BYTES = 512 * 1024;
  function skipReason(reason: string): string {
    switch (reason) {
      case 'ALREADY_HERE': return t('ics_skip_already_here');
      case 'IN_THE_PAST': return t('ics_skip_past');
      case 'RECURRENCE_UNSUPPORTED': return t('ics_skip_recurrence');
      case 'NO_TITLE': return t('ics_skip_no_title');
      case 'CANCELLED': return t('ics_skip_cancelled');
      case 'CHANGED_OCCURRENCE': return t('ics_skip_changed');
      case 'TIMEZONE_UNKNOWN': return t('ics_skip_timezone');
      case 'TOO_MANY': return t('ics_skip_too_many');
      default: return t('ics_skip_unreadable');
    }
  }

  async function importCalendar(file: File | undefined): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (importInput) importInput.value = '';
    if (!file || !fetcher || !sid || !canManage || importing) return;
    error = ''; importResult = null;
    if (file.size > IMPORT_MAX_BYTES) { error = t('ics_too_large'); return; }
    importing = true;
    try {
      const ics = await file.text();
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/import`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ics, timeZone }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { code?: string } | null;
        error = body?.code === 'CALENDAR_INVALID' ? t('ics_not_calendar') : response.status === 403 ? t('ics_not_allowed') : t('ics_failed');
        return;
      }
      const body = await response.json() as { created?: number; skipped?: Array<{ title?: string | null; reason?: string }> };
      importResult = {
        created: Number(body.created) || 0,
        skipped: (Array.isArray(body.skipped) ? body.skipped : []).map((x) => ({ title: typeof x.title === 'string' ? x.title : null, reason: String(x.reason ?? '') })),
      };
      if (importResult.created) await load(true);
    } catch (err) { log.error('event calendar import failed', err); error = t('ics_failed'); }
    finally { importing = false; }
  }

  function cancelChannelRequest(): void {
    channelRequest?.abort();
    channelRequest = null;
  }

  async function openLinkedChannel(event: EventRow): Promise<void> {
    const fetch = api();
    if (!event.channelId || !fetch || channelRequest) return;
    const request = new AbortController();
    channelRequest = request;
    error = '';
    try {
      const url = `/api/servers/${encodeURIComponent(event.serverId)}/events/${encodeURIComponent(event.id)}`;
      const response = await fetch(url, { signal: request.signal });
      if (request.signal.aborted) return;
      if (!response.ok) { error = safeError(response.status, 'load'); return; }
      const data = await response.json() as { event?: unknown } | null;
      if (request.signal.aborted) return;
      const current = normalize(data?.event, event.serverId);
      if (current?.id !== event.id || current.channelId !== event.channelId || current.status !== 'scheduled') {
        error = t('gdm_gone');
        return;
      }
      const communities = BridgeRegistry.call<Array<{ _id: string }>>('getAvailableServers') ?? [];
      const target = communities.find(community => community._id === event.serverId);
      if (!target && currentServer()?._id !== event.serverId) {
        error = t('gdm_gone');
        return;
      }
      const opened = await BridgeRegistry.call<Promise<boolean> | boolean>(
        'navigateToChannel', event.channelId, undefined, target,
      );
      if (request.signal.aborted) return;
      if (!opened) { error = t('gdm_gone'); return; }
      if (current.activity && HOST_ACTIVITIES.includes(current.activity)) {
        // The host starts it once this client is in the voice channel and nothing runs there yet.
        try { BridgeRegistry.call('requestScheduledActivity', current.channelId, current.activity); }
        catch (err) { log.warn('scheduled activity hand-over failed', err); }
      }
      close();
    } catch {
      if (!request.signal.aborted) error = t('gdm_gone');
    } finally {
      if (channelRequest === request) channelRequest = null;
    }
  }

  function loadChannelOptions(): void { channelOptions = voiceChannels(serverId); }
  function onChannelChange(): void { if (!channelOptions.some((option) => option.id === eventChannel)) eventActivity = ''; }
  /** Fields of the form's channel/activity that a create (all chosen) or a patch (only changed) must send. */
  function channelActivityBody(patch: boolean): { channelId?: string; activity?: ScheduledActivity | null } {
    const body: { channelId?: string; activity?: ScheduledActivity | null } = {};
    if (eventChannel && (!patch || eventChannel !== originalChannel)) body.channelId = eventChannel;
    // A kept channel the picker cannot offer (not a listed voice channel) leaves the stored activity alone.
    if (patch && !activityAllowed && eventChannel === originalChannel) return body;
    const activity = activityAllowed ? eventActivity : '';
    if (patch ? activity !== originalActivity : activity) body.activity = activity || null;
    return body;
  }
  /** 400 ACTIVITY_NEEDS_VOICE_CHANNEL gets its own message; every other refusal keeps the generic safeError one. */
  const NEEDS_VOICE_CHANNEL_MESSAGE = () => t('event_activity_needs_voice_channel', 'Etkinlik yalnız bir ses kanalında planlanabilir.');
  async function needsVoiceChannel(response: Response): Promise<boolean> {
    if (response.status !== 400) return false;
    try {
      const body = await response.json() as { code?: unknown } | null;
      return body?.code === 'ACTIVITY_NEEDS_VOICE_CHANNEL';
    } catch { return false; /* unreadable body: generic message */ }
  }

  function toLocalInput(epoch: number | null): string {
    if (!epoch) return '';
    const date = new Date(epoch - new Date(epoch).getTimezoneOffset() * 60_000);
    return date.toISOString().slice(0, 16);
  }
  function beginEdit(event: EventRow): void {
    if (!canManage || mutationBusy) return;
    editingId = event.id; createOpen = true; error = '';
    title = event.title; description = event.description; location = event.location;
    startsAt = toLocalInput(event.startsAt); endsAt = toLocalInput(event.endsAt);
    repeatFreq = event.recurrence?.freq ?? ''; repeatCount = event.recurrence?.count ?? 4;
    loadChannelOptions();
    originalChannel = event.channelId ?? ''; eventChannel = originalChannel;
    originalActivity = event.activity ?? ''; eventActivity = originalActivity;
  }
  function resetEditor(): void {
    editingId = ''; title = ''; description = ''; location = ''; startsAt = ''; endsAt = ''; repeatFreq = ''; repeatCount = 4; createOpen = false;
    eventChannel = ''; eventActivity = ''; originalChannel = ''; originalActivity = '';
  }
  async function updateEvent(): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (!fetcher || !sid || !canManage || !editingId || creating) return;
    const startIso = toIso(startsAt); const endIso = endsAt ? toIso(endsAt) : null;
    if (!title.trim()) { error = t("ui_etkinlik_adi_gerekli", "Etkinlik adı gerekli."); return; }
    if (!startIso) { error = t("ui_gecerli_bir_baslangic_zamani_sec", "Geçerli bir başlangıç zamanı seç."); return; }
    if (endIso && new Date(endIso) <= new Date(startIso)) { error = t("ui_bitis_zamani_baslangictan_sonra_olmali", "Bitiş zamanı başlangıçtan sonra olmalı."); return; }
    creating = true; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/${encodeURIComponent(editingId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        // Empty texts are sent: what was removed from the form is removed from the event.
        body: JSON.stringify({ title: title.trim(), description: description.trim(), location: location.trim(), startsAt: startIso, endsAt: endIso ?? '', recurrence: recurrenceBody(), ...channelActivityBody(true) }),
      });
      if (!response.ok && await needsVoiceChannel(response)) { error = NEEDS_VOICE_CHANNEL_MESSAGE(); await load(true, true); return; }
      if (!response.ok) { error = safeError(response.status, 'update'); await load(true, true); return; }
      resetEditor(); await load(true);
    } catch (err) { log.error('event update failed', err); error = t("ui_etkinlik_guncellenemedi", "Etkinlik güncellenemedi."); }
    finally { creating = false; }
  }
  async function deleteEvent(event: EventRow): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (!fetcher || !sid || !canManage || mutationBusy) return;
    const confirmed = await confirmProductAction({ title: t("ui_etkinligi_sil", "Etkinliği sil"), message: t('event_delete_confirm', '{title} etkinliğini kalıcı olarak silmek istiyor musun?', { title: event.title }), confirmLabel: t("msg_action_delete", "Sil"), tone: 'danger' });
    if (!confirmed) return;
    mutationBusy = `delete:${event.id}`; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events/${encodeURIComponent(event.id)}`, { method: 'DELETE' });
      if (!response.ok) { error = safeError(response.status, 'delete'); await load(true, true); return; }
      if (editingId === event.id) resetEditor();
      await load(true);
    } catch (err) { log.error('event delete failed', err); error = t("ui_etkinlik_silinemedi", "Etkinlik silinemedi."); }
    finally { mutationBusy = ''; }
  }

  async function createEvent(): Promise<void> {
    const fetcher = api(); const sid = serverId;
    if (!fetcher || !sid || !canManage || creating) return;
    const startIso = toIso(startsAt); const endIso = endsAt ? toIso(endsAt) : null;
    if (!title.trim()) { error = t("ui_etkinlik_adi_gerekli", "Etkinlik adı gerekli."); return; }
    if (!startIso) { error = t("ui_gecerli_bir_baslangic_zamani_sec", "Geçerli bir başlangıç zamanı seç."); return; }
    if (endsAt && !endIso) { error = t("ui_gecerli_bir_bitis_zamani_sec", "Geçerli bir bitiş zamanı seç."); return; }
    if (endIso && new Date(endIso) <= new Date(startIso)) { error = t("ui_bitis_zamani_baslangictan_sonra_olmali", "Bitiş zamanı başlangıçtan sonra olmalı."); return; }
    creating = true; error = '';
    try {
      const response = await fetcher(`/api/servers/${encodeURIComponent(sid)}/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), description: description.trim() || undefined, location: location.trim() || undefined, startsAt: startIso, endsAt: endIso || undefined, recurrence: recurrenceBody(), ...channelActivityBody(false) }),
      });
      if (!response.ok && await needsVoiceChannel(response)) { error = NEEDS_VOICE_CHANNEL_MESSAGE(); return; }
      if (!response.ok) { error = safeError(response.status, 'create'); return; }
      resetEditor();
      await load(true);
    } catch (err) { log.error('event create failed', err); error = t("ui_etkinlik_olusturulamadi", "Etkinlik oluşturulamadı."); }
    finally { creating = false; }
  }

  function open(): void {
    const server = currentServer();
    if (!server?._id) return;
    cancelChannelRequest();
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    serverId = server._id; serverName = server.name ?? t('cp_category_server', 'Sunucu'); filter = 'upcoming'; events = []; total = 0; truncatedServers = false; error = ''; createOpen = false; editingId = ''; visible = true;
    resetInvitation();
    void Promise.all([load(true), loadPermission()]);
  }
  function close(): void {
    cancelChannelRequest();
    loadVersion += 1;
    visible = false; events = []; error = ''; mutationBusy = ''; createOpen = false; editingId = '';
    if (returnFocus?.isConnected) queueMicrotask(() => returnFocus?.focus());
    returnFocus = null;
  }
  function selectFilter(value: Filter): void {
    if (filter !== value) {
      cancelChannelRequest();
      events = []; total = 0; truncatedServers = false;
      resetInvitation();
      if (value === 'communities') resetEditor();
      filter = value;
    }
    void load(true);
  }
  function onRealtime(): void { if (visible) void load(true); }
  const realtimeEvents = ['server:event:created', 'server:event:updated', 'server:event:deleted', 'server:event:rsvp', 'server:event:invitation'];
  function bindSocket(): void {
    const next = BridgeRegistry.get<SocketLike>('socket') ?? null;
    if (next === boundSocket) return;
    if (boundSocket) for (const event of realtimeEvents) boundSocket.off?.(event, onRealtime);
    boundSocket = next;
    if (boundSocket) for (const event of realtimeEvents) boundSocket.on(event, onRealtime);
  }

  onMount(() => {
    BridgeRegistry.register('openServerEvents', open); BridgeRegistry.register('closeServerEvents', close); bindSocket();
    document.addEventListener('bridge:socket-ready', bindSocket); document.addEventListener('bridge:socket-reconnected', bindSocket);
  });
  onDestroy(() => {
    cancelChannelRequest();
    if (boundSocket) for (const event of realtimeEvents) boundSocket.off?.(event, onRealtime);
    document.removeEventListener('bridge:socket-ready', bindSocket); document.removeEventListener('bridge:socket-reconnected', bindSocket);
    BridgeRegistry.unregister('openServerEvents'); BridgeRegistry.unregister('closeServerEvents');
  });
</script>

{#if visible}
<div class="events-overlay" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) close(); }}>
  <div class="events-panel" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="events-title" use:focusTrap={{ initialFocus: '.events-close' }} onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } }}>
    <header><div><small>{t('markup_sunucu_etkinlikleri_0b1faaa', "Sunucu etkinlikleri")}</small><h2 id="events-title">{serverName}</h2></div><div class="header-actions">{#if canManage && filter !== 'communities'}<button type="button" class="secondary" data-testid="event-import" disabled={importing} onclick={() => importInput?.click()}>{importing ? t('ics_importing') : t('ics_import')}</button><input class="x-hidden-file" type="file" accept=".ics,text/calendar" bind:this={importInput} data-testid="event-import-file" tabindex="-1" aria-hidden="true" onchange={(e) => void importCalendar((e.currentTarget as HTMLInputElement).files?.[0])}/><button type="button" class="primary" onclick={() => { if (createOpen) resetEditor(); else { resetEditor(); loadChannelOptions(); createOpen = true; error = ''; } }}>{createOpen ? t("ccp_cancel") : t("surface_etkinlik_olustur_6a830b")}</button>{/if}<button type="button" class="events-close secondary" onclick={close} aria-label={t('attr_etkinlikleri_kapat_9860632', "Etkinlikleri kapat")}>✕</button></div></header>
    <div class="events-toolbar" aria-label={t('attr_etkinlik_filtresi_7f5640f', 'Etkinlik filtresi')}>
      {#each filters as value}
        <button type="button" data-testid={`event-filter-${value}`} class:active={filter === value} aria-pressed={filter === value} onclick={() => selectFilter(value)}>{filterLabel(value)}</button>
      {/each}
    </div>
    <div class="events-body">
      {#if createOpen && canManage}<section class="create-box" aria-labelledby="event-create-title"><h3 id="event-create-title">{editingId ? t("surface_etkinligi_duzenle_e47555") : t("surface_yeni_etkinlik_3ab9c1")}</h3><input maxlength="100" bind:value={title} placeholder={t("event_name")} aria-label={t("event_name")}/><textarea maxlength="1000" rows="3" bind:value={description} placeholder={t("adm_description")} aria-label={t("adm_description")}></textarea><input maxlength="200" bind:value={location} placeholder={t("event_location_link")} aria-label={t("ui_location")}/><div class="date-row"><label>{t("audit_start")}<input type="datetime-local" bind:value={startsAt}/></label><label>{t("event_end_optional")}<input type="datetime-local" bind:value={endsAt}/></label></div><div class="date-row"><label>{t('event_repeat_label', 'Tekrar')}<select bind:value={repeatFreq} data-testid="event-repeat-freq"><option value="">{t('event_repeat_none', 'Tekrarlanmaz')}</option><option value="daily">{t('event_repeat_daily', 'Her gün')}</option><option value="weekly">{t('event_repeat_weekly', 'Her hafta')}</option><option value="monthly">{t('event_repeat_monthly', 'Her ay')}</option></select></label>{#if repeatFreq}<label>{t('event_repeat_count', 'Kaç kez (2–52)')}<input type="number" min="2" max="52" step="1" bind:value={repeatCount} data-testid="event-repeat-count"/></label>{/if}</div><div class="date-row"><label>{t('event_channel_label', 'Ses kanalı')}<select bind:value={eventChannel} onchange={onChannelChange} data-testid="event-channel">{#if !originalChannel}<option value="">{t('event_channel_none', 'Kanal yok')}</option>{:else if !channelOptions.some((option) => option.id === originalChannel)}<option value={originalChannel}>{t('event_channel_current', 'Mevcut kanal')}</option>{/if}{#each channelOptions as option (option.id)}<option value={option.id}>{option.name}</option>{/each}</select></label><label>{t('event_activity_label', 'Etkinlik türü')}<select bind:value={eventActivity} disabled={!activityAllowed} data-testid="event-activity-select"><option value="">{t('event_activity_none', 'Yok')}</option>{#each pickerActivities as activity (activity)}<option value={activity}>{activityOptionLabel(activity)}</option>{/each}</select></label></div><div class="create-actions"><button type="button" class="primary" disabled={creating} onclick={() => void (editingId ? updateEvent() : createEvent())}>{creating ? t("ui_saving") : editingId ? t("surface_degisiklikleri_kaydet_922350") : t("create")}</button></div></section>{/if}
      {#if error}<p class="events-error" role="alert">{error}</p>{/if}
      {#if importResult}<section class="import-result" role="status" data-testid="event-import-result"><p>{importResult.created ? t('ics_created', undefined, { count: importResult.created }) : t('ics_created_none')}</p>{#if importResult.skipped.length}<p>{t('ics_left_out', undefined, { count: importResult.skipped.length })}</p><ul>{#each importResult.skipped as item, i (i)}<li><strong>{item.title ?? t('ics_untitled')}</strong>: {skipReason(item.reason)}</li>{/each}</ul>{/if}<button type="button" class="secondary" onclick={() => { importResult = null; }}>{t('ics_dismiss')}</button></section>{/if}
      <div class="event-list" aria-busy={loading}>
        {#if loading && events.length === 0}<p class="events-state" role="status">{t("events_loading")}</p>{:else if !loading && events.length === 0}<p class="events-state">{t('markup_bu_filtrede_etkinlik_yok_c0575a5', "Bu filtrede etkinlik yok.")}</p>{/if}
        {#each events as event (event.id)}
          {@const displayStart = event.nextOccurrenceAt ?? event.startsAt}
          {@const displayEnd = event.endsAt ? displayStart + (event.endsAt - event.startsAt) : null}
          <article class="event-card">
            <div class="event-head">
              <div>
                <h3>{event.title}</h3>
                {#if filter === 'communities' && event.serverName}<p>{event.serverName}</p>{/if}
                <p><time datetime={new Date(displayStart).toISOString()}>{formatDate(displayStart)}</time>{#if displayEnd} – {formatDate(displayEnd)}{/if}</p>
              </div>
              <span class="event-count">{t('ui_person_count', undefined, { count: event.rsvpCount })}</span>
            </div>
            {#if event.activity}<p class="recurrence" data-testid="event-activity" data-activity={event.activity}>{activityLabel(event.activity)}</p>{/if}
            {#if event.recurrence}<p class="recurrence" data-testid="event-recurrence">{recurrenceSummary(event.recurrence)}</p>
              {#if event.skips.length}{@const rec = event.recurrence}<div class="cancelled-dates" data-testid="event-cancelled-dates"><span>{t('event_cancelled_dates', 'İptal edilen tarihler')}:</span>{#each event.skips as n (n)}<span class="cancelled-date"><s><time datetime={new Date(occurrenceAt(event.startsAt, rec.freq, n)).toISOString()}>{formatDate(occurrenceAt(event.startsAt, rec.freq, n))}</time></s>{#if canManage && filter !== 'communities' && event.status === 'scheduled'}<button type="button" class="secondary" data-testid="event-restore-occurrence" disabled={Boolean(mutationBusy)} aria-label={t('event_restore_occurrence_aria', '{date} tarihini geri al', { date: formatDate(occurrenceAt(event.startsAt, rec.freq, n)) })} onclick={() => void setOccurrence(event, occurrenceAt(event.startsAt, rec.freq, n), false)}>{t('event_restore_occurrence', 'Geri al')}</button>{/if}</span>{/each}</div>{/if}
            {/if}
            {#if event.description}<p class="description">{event.description}</p>{/if}
            {#if event.location}<p class="location">{event.location}</p>{/if}
            {#if canManage && filter !== 'communities'}
              <div class="event-manage">
                <button type="button" class="secondary" disabled={Boolean(mutationBusy)} onclick={() => beginEdit(event)}>{t('edit')}</button>
                <button type="button" class="secondary danger" disabled={Boolean(mutationBusy)} onclick={() => void deleteEvent(event)}>{t('delete')}</button>
                {#if filter === 'upcoming' && event.status === 'scheduled' && event.recurrence && event.nextOccurrenceAt !== null}
                  {@const nextAt = event.nextOccurrenceAt}
                  <button type="button" class="secondary" data-testid="event-cancel-occurrence" disabled={Boolean(mutationBusy)} aria-label={t('event_cancel_occurrence_aria', '{date} tarihini iptal et', { date: formatDate(nextAt) })} onclick={() => void setOccurrence(event, nextAt, true)}>{t('event_cancel_occurrence', 'Bu tarihi iptal et')}</button>
                {/if}
                {#if filter === 'upcoming' && event.status === 'scheduled'}
                  <button type="button" class="secondary" aria-expanded={invitationEventId === event.id} disabled={Boolean(mutationBusy)} onclick={() => {
                    if (invitationEventId === event.id) resetInvitation();
                    else { resetInvitation(); invitationEventId = event.id; }
                  }}>{t('event_invite_member')}</button>
                {/if}
              </div>
            {/if}
            {#if invitationEventId === event.id}
              <form class="event-invitation" onsubmit={(e) => { e.preventDefault(); void sendInvitation(event); }}>
                <label>{t('fr_username')}<input maxlength="64" bind:value={inviteUsername} required/></label>
                <button type="submit" class="secondary" disabled={Boolean(mutationBusy)}>{t('event_invite_send')}</button>
                {#if invitationNotice}<p role="status">{invitationNotice}</p>{/if}
              </form>
            {/if}
            {#if event.pendingInvitation}
              <div class="rsvp-actions" role="group" aria-label={t('event_invitation')}>
                <span>{t('event_invitation')}</span>
                <button type="button" disabled={Boolean(mutationBusy)} onclick={() => void respondToInvitation(event, 'accepted')}>{t('event_invitation_accept')}</button>
                <button type="button" disabled={Boolean(mutationBusy)} onclick={() => void respondToInvitation(event, 'declined')}>{t('event_invitation_decline')}</button>
              </div>
            {/if}
            <div class="rsvp-actions" aria-label={t('ui_event_rsvp_aria', undefined, { event: event.title })}>
              {#each [['going', t('surface_kat_lacag_m_1fd3e5')], ['interested', t('surface_ilgileniyorum_edc4db')], ['not_going', t('surface_kat_lmayacag_m_936246')]] as choice}
                <button type="button" class:active={event.myRsvp === choice[0]} aria-pressed={event.myRsvp === choice[0]} disabled={Boolean(mutationBusy)} onclick={() => void setRsvp(event, choice[0] as Rsvp)}>{choice[1]}</button>
              {/each}
              {#if event.myRsvp}<button type="button" class="secondary" disabled={Boolean(mutationBusy)} onclick={() => void setRsvp(event, null)}>{t('event_remove_response')}</button>{/if}
            </div>
            <div class="event-extra">
              {#if event.channelId && event.status === 'scheduled'}
                <button type="button" class="secondary" data-testid="event-open-channel" disabled={channelRequest !== null} onclick={() => void openLinkedChannel(event)}>{event.activity && HOST_ACTIVITIES.includes(event.activity) ? t('event_join_activity', 'Aktiviteye katıl') : t('event_open_linked_channel', 'Etkinlik kanalını aç')}</button>
              {/if}
              <button type="button" class="secondary" data-testid="event-add-to-calendar" disabled={Boolean(mutationBusy)} aria-label={t('event_add_to_calendar_aria', '{event} etkinliğini takvime ekle', { event: event.title })} onclick={() => void downloadCalendar(event)}>{t('event_add_to_calendar', 'Takvime ekle')}</button>
            </div>
          </article>
        {/each}
        {#if truncatedServers}<p class="events-state" role="status" data-testid="events-truncated">{t('event_communities_truncated')}</p>{/if}
      </div>
      {#if events.length < total}<button type="button" class="load-more secondary" disabled={loadingMore} onclick={() => void load(false)}>{loadingMore ? t("loading") : t("ui_show_more_count", undefined, { shown: events.length, total })}</button>{/if}
    </div>
  </div>
</div>
{/if}

<style>
.events-overlay{position:fixed;inset:0;z-index:var(--layer-modal);display:grid;place-items:center;padding:max(24px,var(--safe-top)) max(24px,var(--safe-right)) max(24px,var(--safe-bottom)) max(24px,var(--safe-left));background:color-mix(in srgb,var(--bg-0) 82%,transparent);backdrop-filter:blur(8px)}.events-panel{display:flex;flex-direction:column;width:min(820px,100%);max-height:min(820px,calc(min(var(--bridge-visual-viewport-height,100dvh),100dvh) - 48px));overflow:hidden;border:1px solid var(--border-strong);border-radius:var(--radius-modal);background:var(--bg-2);box-shadow:var(--shadow-xl);color:var(--text-primary)}header,.header-actions,.events-toolbar,.event-head,.rsvp-actions,.date-row{display:flex;align-items:center}header{justify-content:space-between;gap:12px;padding:16px 18px;border-bottom:1px solid var(--border)}header small{color:var(--text-muted);font-size:var(--text-xs);font-weight:700;letter-spacing:.06em;text-transform:uppercase}header h2{margin:2px 0 0;font-size:var(--type-title)}.header-actions,.rsvp-actions,.event-manage{gap:7px}.events-toolbar{gap:4px;padding:10px 18px;border-bottom:1px solid var(--border)}button,input,textarea,select{font:inherit}.events-toolbar button,.secondary,.rsvp-actions button{padding:7px 10px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-3);color:var(--text-secondary);cursor:pointer}.events-toolbar button.active,.rsvp-actions button.active{border-color:var(--brand);background:var(--brand-muted);color:var(--text-primary)}.primary{padding:8px 12px;border:0;border-radius:var(--radius-control);background:var(--brand-ink);color:var(--text-on-solid);font-weight:700;cursor:pointer}.events-body{padding:16px 18px max(20px,env(safe-area-inset-bottom));overflow:auto}.create-box{display:grid;gap:8px;padding:14px;margin-bottom:14px;border:1px solid var(--border);border-radius:var(--radius-surface);background:var(--bg-1)}.create-box h3{margin:0 0 2px;font-size:var(--text-base)}input,textarea,select{box-sizing:border-box;width:100%;padding:9px 10px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-input);color:var(--text-primary)}.date-row{gap:10px}.date-row label{display:grid;flex:1;gap:5px;color:var(--text-muted);font-size:var(--text-sm)}.create-actions{display:flex;justify-content:flex-end}.x-hidden-file{display:none}.import-result{display:grid;gap:6px;padding:10px 12px;margin:0 0 12px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--bg-1);font-size:var(--text-sm)}.import-result p,.import-result ul{margin:0}.import-result ul{padding-left:18px;color:var(--text-secondary)}.import-result button{justify-self:end}.events-error{padding:9px 11px;margin:0 0 12px;border-radius:var(--radius-control);background:var(--danger-bg);color: var(--danger-text)}.event-list{display:grid;gap:9px}.events-state{padding:30px;text-align:center;color:var(--text-muted)}.event-card{padding:13px;border:1px solid var(--border);border-radius:var(--radius-surface);background:var(--bg-1)}.event-head{justify-content:space-between;gap:12px}.event-head h3{margin:0;font-size:var(--text-base)}.event-head p,.description,.location,.recurrence{margin:5px 0 0;color:var(--text-secondary);font-size:var(--text-sm)}.event-count{flex:0 0 auto;color:var(--text-muted);font-size:var(--text-sm)}.rsvp-actions{flex-wrap:wrap;margin-top:11px}.event-manage{display:flex;justify-content:flex-end;margin-top:10px}.event-extra{display:flex;margin-top:8px}.cancelled-dates{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:5px 0 0;color:var(--text-muted);font-size:var(--text-sm)}.cancelled-date{display:inline-flex;align-items:center;gap:5px}.cancelled-date button{padding:3px 7px}.danger{color:var(--danger)}.load-more{display:block;margin:12px auto 0}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}button:disabled{opacity:.55;cursor:not-allowed}@media(max-width:640px){.events-overlay{padding:0 var(--safe-right) 0 var(--safe-left)}.events-panel{height:min(var(--bridge-visual-viewport-height,100dvh),100dvh);max-height:none;border-radius:0}header{padding-top:max(16px,env(safe-area-inset-top))}.header-actions{align-items:flex-end;flex-direction:column}.date-row{align-items:stretch;flex-direction:column}.rsvp-actions{align-items:stretch;flex-direction:column}}
/* A low window (a phone on its side, or 400 % zoom): the whole panel scrolls, so that the tabs under a tall header stay in reach. */
@media(max-height:480px){.events-panel{overflow-y:auto}.events-body{overflow:visible}.header-actions{flex-direction:row;flex-wrap:wrap;justify-content:flex-end}}
.events-toolbar,.event-manage{flex-wrap:wrap}.event-extra{flex-wrap:wrap;gap:8px}.event-invitation{display:flex;align-items:end;flex-wrap:wrap;gap:8px;margin-top:10px}.event-invitation label{display:grid;gap:4px}
</style>
