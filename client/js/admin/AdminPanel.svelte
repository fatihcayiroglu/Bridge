<script lang="ts">
  import { t, localeTag} from '../core/i18n/reactive.svelte.ts';
  // client/js/admin/AdminPanel.svelte
  // Sprint 118: Admin paneli vanilla TS (10 dosya) → tek Svelte 5 Runes bileşeni
  // Kapsam: stats, users, servers, roles (AdminRoles.svelte), ip-bans, logs, broadcast, reaction-roles, marketplace
  // ADR-0008: BridgeRegistry üzerinden servis erişimi

  import { onMount, onDestroy } from 'svelte';
  import { BridgeRegistry } from '../core/bridge-registry.ts';
  import { apiFetch as canonicalApiFetch } from '../core/api-fetch.ts';
  import { getAPI } from '../core/globals.ts';
  import { ApiResponseError, safeApiErrorMessage } from '../core/api-error.ts';
  import { confirmProductAction } from '../core/product-dialog.ts';
  import { focusTrap } from '../core/a11y/focusTrap.ts';
  import AdminRoles from './AdminRoles.svelte';
  import { refusalText } from './role-names.ts';

  // ── Servis alıcıları (ADR-0008 sınır kuralı) ──────────────────
  const apiFetch = canonicalApiFetch;
  const toast = (msg: string, type: string): void => { void BridgeRegistry.call('toast', msg, type); };
  const API = getAPI();

  // ── State ──────────────────────────────────────────────────────
  type Tab = 'stats' | 'users' | 'servers' | 'roles' | 'ip-bans' | 'logs' | 'broadcast' | 'reaction-roles' | 'marketplace';

  // What the person may do (GET /api/admin/me). The server refuses the rest; the panel only leaves it out.
  let me = $state<{ owner: boolean; capabilities: string[] }>({ owner: false, capabilities: [] });
  const may = (capability: string): boolean => me.capabilities.includes(capability);

  let activeTab = $state<Tab>('stats');
  let loading   = $state(false);
  let error     = $state('');

  // ── P7 oturum sınırı ─────────────────────────────────────────
  // The dashboard is a privileged overlay mounted outside the app shell. It is
  // NOT torn down by a route change, so logout/account replacement must retire
  // it explicitly: stop in-flight work, drop every fetched row (the previous
  // account's e-mail addresses/logs/IP bans are PII), and close the overlay
  // before the login form or the next account is shown.
  class AdminSessionEnded extends Error {}
  let _sessionEpoch = 0;
  let _sessionLive  = true;

  function _expired(epoch: number): boolean {
    return !_sessionLive || epoch !== _sessionEpoch;
  }

  /**
   * Every privileged request goes through here: a response that arrives after
   * the session changed is discarded instead of being published in the next
   * account's panel / toasted as if it belonged to the new account.
   */
  async function adminFetch(epoch: number, url: string, init?: RequestInit): Promise<Response> {
    if (_expired(epoch)) throw new AdminSessionEnded();
    const response = await apiFetch(url, init);
    if (_expired(epoch)) throw new AdminSessionEnded();
    return response;
  }

  // Stats
  interface StatsData {
    totals: { totalUsers: number; totalServers: number; totalMessages: number; totalDMs: number;
               onlineUsers: number; verifiedEmails: number; twoFaEnabled: number; newUsers7d: number };
    msgsByDay: { day: number; n: number }[];
    topServers: { name: string; memberCount: number }[];
    topUsers: { displayName: string; msgCount: number }[];
  }
  let stats = $state<StatsData | null>(null);

  // Users
  interface AdminUser {
    _id: string; displayName: string; username: string;
    email?: string; emailVerified: boolean; isAdmin: boolean;
    twoFactorEnabled: boolean; createdAt: number;
  }
  let users         = $state<AdminUser[]>([]);
  let userTotal     = $state(0);
  let userPage      = $state(1);
  let userPages     = $state(1);
  let userQuery     = $state('');
  let userSearchDraft = $state('');

  // Servers
  interface AdminServer { _id: string; name: string; memberCount: number; discoverable: boolean; createdAt: number }
  let servers = $state<AdminServer[]>([]);

  // IP Bans
  interface IpBan { ip: string; reason?: string; bannedAt: number; expiresAt?: number | null }
  let bans         = $state<IpBan[]>([]);
  let banIp        = $state('');
  let banReason    = $state('');
  let banDuration  = $state('');

  // Logs
  interface LogEntry { _id: string; createdAt: number; adminUsername: string; action: string; target: string | null; detail: string | null }
  interface LogReport { intact: boolean; sealed: number; beforeSeals: number; head: { seq: number; seal: string } | null; problemCount: number }
  let logs      = $state<LogEntry[]>([]);
  let logReport = $state<LogReport | null>(null);

  // Broadcast
  let broadcastMsg = $state('');

  // Reaction Roles
  interface ReactionRule { _id: string; serverId: string; channelId: string; messageId: string; emoji: string; roleId: string }
  let reactionRules  = $state<ReactionRule[]>([]);
  let rrServerId     = $state('');
  let rrChannelId    = $state('');
  let rrMessageId    = $state('');
  let rrEmoji        = $state('');
  let rrRoleId       = $state('');

  // Marketplace
  interface BotEntry { _id: string; name: string; description: string; isFeatured: boolean; createdAt: number }
  let bots       = $state<BotEntry[]>([]);
  let botQuery   = $state('');
  let botSearchDraft = $state('');
  let newBotName = $state('');
  let newBotDesc = $state('');
  let newBotToken= $state('');

  // ── Tab meta ──────────────────────────────────────────────────
  const TABS: { id: Tab; icon: string; label: string; needs: string }[] = $derived.by(() => [
    { id: 'stats' as const,          icon: '📊', label: t("ui_istatistik", "İstatistik"),       needs: 'stats.read' },
    { id: 'users' as const,          icon: '👥', label: t("ui_kullanicilar", "Kullanıcılar"),   needs: 'users.read' },
    { id: 'servers' as const,        icon: '🖥️', label: t('servers', 'Sunucular'),              needs: 'servers.read' },
    { id: 'roles' as const,          icon: '🔑', label: t('adm_roles'),                         needs: 'roles.read' },
    { id: 'ip-bans' as const,        icon: '🚫', label: t("ui_ip_yasaklari", "IP Yasakları"),   needs: 'network.read' },
    { id: 'logs' as const,           icon: '📋', label: t('admin_logs', 'Loglar'),              needs: 'audit.read' },
    { id: 'broadcast' as const,      icon: '📢', label: t('admin_broadcast', 'Duyuru'),         needs: 'broadcast.send' },
    { id: 'reaction-roles' as const, icon: '⚡', label: t("ui_reaction_rol", "Reaction Rol"),   needs: 'servers.read' },
    { id: 'marketplace' as const,    icon: '🛒', label: 'Marketplace',                          needs: 'marketplace.moderate' },
  ].filter((tab) => may(tab.needs)));

  // ── Utils ─────────────────────────────────────────────────────
  function fmtDate(ts: number | null | undefined): string {
    if (!ts) return '—';
    return new Date(ts).toLocaleDateString(localeTag(), { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function fmtTime(ts: number | null | undefined): string {
    if (!ts) return '—';
    return new Date(ts).toLocaleString(localeTag());
  }
  function n(v: number | null | undefined) {
    return typeof v === 'number' ? v.toLocaleString(localeTag()) : '—';
  }

  /** The session's own requests, for a part of the panel that is a component of its own. */
  const rolesEpoch = _sessionEpoch;
  const rolesRequest = (path: string, init?: RequestInit): Promise<Response> => adminFetch(rolesEpoch, `${API}/api/admin${path}`, init);

  async function start(): Promise<void> {
    const epoch = _sessionEpoch;
    loading = true;
    try {
      const r = await adminFetch(epoch, `${API}/api/admin/me`);
      if (!r.ok) throw new ApiResponseError(r);
      const data = await r.json();
      if (_expired(epoch)) return;
      me = { owner: data?.owner === true, capabilities: Array.isArray(data?.capabilities) ? data.capabilities : [] };
      if (TABS[0]) return await loadTab(TABS[0].id);
      error = t('adm_no_rights');
    } catch (e) {
      if (_expired(epoch) || e instanceof AdminSessionEnded) return;
      error = safeApiErrorMessage(e, t("ui_admin_verileri_yuklenemedi", "Admin verileri yüklenemedi."), { report: true });
    }
    loading = false;
  }

  // ── Data loaders ──────────────────────────────────────────────
  async function loadTab(tab: Tab) {
    if (!_sessionLive) return;
    const epoch = _sessionEpoch;
    activeTab = tab;
    loading = true;
    error = '';
    try {
      if (tab === 'stats')           await fetchStats(epoch);
      if (tab === 'users')           await fetchUsers(userQuery, userPage, epoch);
      if (tab === 'servers')         await fetchServers(epoch);
      if (tab === 'ip-bans')         await fetchBans(epoch);
      if (tab === 'logs')            await fetchLogs(epoch);
      if (tab === 'reaction-roles')  await fetchReactionRoles(epoch);
      if (tab === 'marketplace')     await fetchBots(botQuery, epoch);
    } catch (e) {
      if (_expired(epoch) || e instanceof AdminSessionEnded) return;
      error = safeApiErrorMessage(e, t("ui_admin_verileri_yuklenemedi", "Admin verileri yüklenemedi."), { report: true });
    } finally {
      if (!_expired(epoch)) loading = false;
    }
  }

  async function fetchStats(epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    const r = await adminFetch(epoch, `${API}/api/admin/stats`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    stats = data;
  }

  async function fetchUsers(q = userQuery, page = userPage, epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    userQuery = q;
    userPage = page;
    const params = new URLSearchParams({ q, page: String(page), limit: '30' });
    const r = await adminFetch(epoch, `${API}/api/admin/users?${params}`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    users     = data.users;
    userTotal = data.total;
    userPages = data.pages || 1;
  }

  async function fetchServers(epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    const r = await adminFetch(epoch, `${API}/api/admin/servers`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    servers = data;
  }

  async function fetchBans(epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    const r = await adminFetch(epoch, `${API}/api/admin/ip-bans`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    bans = data;
  }

  async function fetchLogs(epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    const r = await adminFetch(epoch, `${API}/api/admin/logs`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    logs = data;
    logReport = null;
  }

  /** Whether the log is still what was written (server/lib/adminLogSeal.ts). */
  async function verifyLogs(epoch: number): Promise<void> {
    logReport = null;
    const r = await adminFetch(epoch, `${API}/api/admin/logs/verify`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    logReport = data;
  }

  function checkLogs(): void {
    const epoch = _sessionEpoch;
    trackAsyncAdminLoad(verifyLogs(epoch), epoch);
  }

  /**
   * Log controls are DOM events, not session epochs. Passing `fetchLogs`
   * directly handed the Event to the `epoch` parameter, so `_expired(event)`
   * was always true and refresh did nothing at all.
   */
  function reloadLogs(): void {
    const epoch = _sessionEpoch;
    trackAsyncAdminLoad(fetchLogs(epoch), epoch);
  }

  async function fetchReactionRoles(epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    const r = await adminFetch(epoch, `${API}/api/admin/reaction-roles`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    reactionRules = data;
  }

  async function fetchBots(q = botQuery, epoch = _sessionEpoch) {
    if (_expired(epoch)) return;
    botQuery = q;
    const params = q ? `?q=${encodeURIComponent(q)}` : '';
    const r = await adminFetch(epoch, `${API}/api/admin/marketplace${params}`);
    if (!r.ok) throw new ApiResponseError(r);
    const data = await r.json();
    if (_expired(epoch)) return;
    bots = data;
  }

  // ── AĞ REDDİ SESSİZ KALMAZ ────────────────────────────────────
  // ÖLÇÜLEN KUSUR: `apiFetch` bir ağ hatasında REDDEDER (alttaki `fetch`
  // reject'i yukarı taşınır; api-fetch.ts'te üst düzey try/catch yoktur).
  // Yükleyiciler `loadTab` içindeki try/catch ile korunuyordu, ama MUTASYON
  // işleyicilerinin hiçbiri korunmuyordu: çevrimdışı bir yönetici "Sil"e
  // bastığında istek gitmiyor, hiçbir bildirim çıkmıyor ve hata yalnızca
  // yakalanmamış bir promise reddi olarak kayboluyordu — yani panel sessizce
  // "hiçbir şey olmadı" diyordu.
  //
  // `handled` her mutasyonu sarar: HTTP hatası zaten her işleyicinin kendi
  // dalında bildiriliyor; buradaki catch yalnızca TAŞIMA katmanı çöktüğünde
  // devreye girer ve kullanıcıya güvenli, çevrilmiş bir mesaj gösterir.
  async function handled(fallback: string, run: () => Promise<void>, epoch = _sessionEpoch): Promise<void> {
    if (_expired(epoch)) return;
    try {
      await run();
    } catch (cause) {
      // A retired session does not get a toast in the next account's window.
      if (_expired(epoch) || cause instanceof AdminSessionEnded) return;
      toast(safeApiErrorMessage(cause, fallback, { report: true }), 'error');
    }
  }

  // ── User actions ──────────────────────────────────────────────
  async function toggleAdmin(userId: string, makeAdmin: boolean) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      const r = await adminFetch(epoch, `${API}/api/admin/users/${userId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isAdmin: makeAdmin }),
      });
      if (r.ok) { toast(makeAdmin ? t('adm_admin_given') : t('adm_admin_granted', 'Admin yetkisi alındı'), 'success'); await fetchUsers(userQuery, userPage, epoch); }
      else { const why = await refusalText(r); if (!_expired(epoch)) toast(why, 'error'); }
    }, epoch);
  }

  async function deleteUser(userId: string, username: string) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!await confirmProductAction({
        title: t("adm_delete_user", "Kullanıcıyı sil"),
        message: t('adm_delete_user_q', '@{user} kullanıcısı ve tüm verileri kalıcı olarak silinsin mi?\n\nBu işlem geri alınamaz!', { user: username }),
        confirmLabel: t("ui_kalici_olarak_sil", "Kalıcı olarak sil"),
        tone: 'danger',
      })) return;
      if (_expired(epoch)) return;
      const r = await adminFetch(epoch, `${API}/api/admin/users/${userId}`, { method: 'DELETE' });
      if (r.ok) { toast(t('admin_user_deleted', '@{username} silindi', { username }), 'success'); await fetchUsers(userQuery, userPage, epoch); return; }
      // Final21 Faz 19: sunucu kanonik politikayı uygular; başka üyeleri olan sunucunun/grup
      // sohbetinin sahibi SİLİNMEZ (409). Yönetici nedenini görmeli, genel bir hata değil.
      if (r.status === 409) {
        const body = await r.json().catch(() => ({})) as { blockers?: unknown[] };
        if (_expired(epoch)) return;
        toast(t('admin_user_delete_blocked', undefined, { user: username, count: Array.isArray(body.blockers) ? body.blockers.length : 1 }), 'error');
        return;
      }
      toast(t('common_delete_failed'), 'error');
    }, epoch);
  }

  // ── Server actions ────────────────────────────────────────────
  async function deleteServer(sid: string, name: string) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!await confirmProductAction({
        title: t("ui_sunucuyu_sil", "Sunucuyu sil"),
        message: t('adm_delete_srv_q', '"{name}" sunucusu ve tüm içeriği kalıcı olarak silinsin mi?\n\nBu işlem geri alınamaz!', { name }),
        confirmLabel: t("ui_kalici_olarak_sil", "Kalıcı olarak sil"),
        tone: 'danger',
      })) return;
      if (_expired(epoch)) return;
      const r = await adminFetch(epoch, `${API}/api/admin/servers/${sid}`, { method: 'DELETE' });
      if (r.ok) { toast(t('admin_item_deleted', '"{name}" silindi', { name }), 'success'); await fetchServers(epoch); }
      else toast(t('common_delete_failed'), 'error');
    }, epoch);
  }

  // ── IP ban actions ────────────────────────────────────────────
  async function addIpBan() {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!banIp.trim()) return toast('IP adresi zorunlu', 'error');
      const durationMs = banDuration === '' ? null : Number(banDuration);
      if (durationMs !== null && (!Number.isSafeInteger(durationMs) || durationMs <= 0)) {
        return toast(t('adm_invalid_ban_duration', 'Invalid ban duration'), 'error');
      }
      const r = await adminFetch(epoch, `${API}/api/admin/ip-bans`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: banIp.trim(), reason: banReason.trim() || 'Admin ban', durationMs }),
      });
      if (!r.ok) return toast(safeApiErrorMessage(r, t("ui_yasak_eklenemedi", "Yasak eklenemedi."), { report: true }), 'error');
      toast(t('adm_ip_banned', '{ip} yasaklandı 🚫', { ip: banIp }), 'success');
      banIp = ''; banReason = ''; banDuration = '';
      await fetchBans(epoch);
    }, epoch);
  }

  async function removeIpBan(ip: string) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!await confirmProductAction({
        title: t("ui_ip_yasagini_kaldir", "IP yasağını kaldır"),
        message: t('adm_ip_unban_q', '{ip} adresinin yasağı kaldırılsın mı?', { ip }),
        confirmLabel: t("mod_unban", "Yasağı kaldır"),
      })) return;
      if (_expired(epoch)) return;
      const r = await adminFetch(epoch, `${API}/api/admin/ip-bans/${encodeURIComponent(ip)}`, { method: 'DELETE' });
      if (r.ok) { toast(t('adm_ip_unbanned', '{ip} yasağı kaldırıldı ✅', { ip }), 'success'); await fetchBans(epoch); }
      else toast(t('dsc_remove_failed', 'Kaldırılamadı'), 'error');
    }, epoch);
  }

  // ── Broadcast ─────────────────────────────────────────────────
  async function sendBroadcast() {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!broadcastMsg.trim()) return toast(t('adm_msg_empty', 'Mesaj boş olamaz'), 'error');
      const r = await adminFetch(epoch, `${API}/api/admin/broadcast`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: broadcastMsg.trim() }),
      });
      if (r.ok) { toast(t('adm_announced', '📢 Duyuru gönderildi'), 'success'); broadcastMsg = ''; }
      else toast(t('thr_send_failed', 'Gönderilemedi'), 'error');
    }, epoch);
  }

  // ── Reaction roles ────────────────────────────────────────────
  async function addReactionRole() {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!rrServerId || !rrChannelId || !rrMessageId || !rrEmoji || !rrRoleId)
        return toast(t('adm_all_required', 'Tüm alanlar zorunlu'), 'error');
      const r = await adminFetch(epoch, `${API}/api/admin/reaction-roles`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: rrServerId, channelId: rrChannelId,
                               messageId: rrMessageId, emoji: rrEmoji, roleId: rrRoleId }),
      });
      if (r.ok) {
        toast(t("ui_reaction_rol_eklendi", "⚡ Reaction rol eklendi"), 'success');
        rrServerId = rrChannelId = rrMessageId = rrEmoji = rrRoleId = '';
        await fetchReactionRoles(epoch);
      } else toast(t('common_add_failed'), 'error');
    }, epoch);
  }

  async function deleteReactionRule(ruleId: string) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!await confirmProductAction({
        title: t("ui_reaction_rol_kuralini_sil", "Reaction rol kuralını sil"),
        message: t('adm_rr_delete_q', 'Bu reaction rol kuralı silinsin mi?'),
        confirmLabel: t("adm_delete_rule", "Kuralı sil"),
        tone: 'danger',
      })) return;
      if (_expired(epoch)) return;
      const r = await adminFetch(epoch, `${API}/api/admin/reaction-roles/${ruleId}`, { method: 'DELETE' });
      if (r.ok) { toast(t("ui_kural_silindi", "Kural silindi"), 'success'); await fetchReactionRoles(epoch); }
      else toast(t('common_delete_failed'), 'error');
    }, epoch);
  }

  // ── Marketplace actions ───────────────────────────────────────
  async function toggleFeatured(botId: string, featured: boolean) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      const r = await adminFetch(epoch, `${API}/api/admin/marketplace/${botId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isFeatured: featured }),
      });
      if (r.ok) { toast(featured ? t('adm_featured_on', '⭐ Öne çıkarıldı') : t('adm_featured_off', 'Öne çıkarma kaldırıldı'), 'success'); await fetchBots(botQuery, epoch); }
      else toast(t('adm_update_failed', 'Güncellenemedi'), 'error');
    }, epoch);
  }

  async function deleteBot(botId: string, name: string) {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!await confirmProductAction({
        title: t("ui_marketplace_botunu_sil", "Marketplace botunu sil"),
        message: t('adm_bot_delete_q', undefined, { name }),
        confirmLabel: t("ui_botu_sil", "Botu sil"),
        tone: 'danger',
      })) return;
      if (_expired(epoch)) return;
      const r = await adminFetch(epoch, `${API}/api/admin/marketplace/${botId}`, { method: 'DELETE' });
      if (r.ok) { toast(t('admin_item_deleted', '"{name}" silindi', { name }), 'success'); await fetchBots(botQuery, epoch); }
      else toast(t('common_delete_failed'), 'error');
    }, epoch);
  }

  async function addBot() {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      if (!newBotName.trim()) return toast(t('adm_bot_name_req', 'Bot adı zorunlu'), 'error');
      const r = await adminFetch(epoch, `${API}/api/admin/marketplace`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newBotName.trim(), description: newBotDesc.trim(), token: newBotToken.trim() }),
      });
      if (r.ok) {
        toast(t('admin_bot_added', 'Bot eklendi ✅'), 'success');
        newBotName = newBotDesc = newBotToken = '';
        await fetchBots(botQuery, epoch);
      } else toast(t('admin_bot_add_failed'), 'error');
    }, epoch);
  }

  async function refreshMarketplace() {
    const epoch = _sessionEpoch;
    await handled(t('adm_op_failed', 'İşlem başarısız'), async () => {
      const r = await adminFetch(epoch, `${API}/api/admin/marketplace/refresh`, { method: 'POST' });
      if (r.ok) { toast(t('admin_marketplace_refreshed'), 'success'); await fetchBots(botQuery, epoch); }
      else toast(t('common_refresh_failed'), 'error');
    }, epoch);
  }

  // ── Canvas chart ──────────────────────────────────────────────
  let chartCanvas = $state<HTMLCanvasElement | null>(null);

  $effect(() => {
    if (activeTab === 'stats' && stats?.msgsByDay && chartCanvas) {
      drawMsgChart(chartCanvas, stats.msgsByDay);
    }
  });

  function drawMsgChart(canvas: HTMLCanvasElement, msgsByDay: { day: number; n: number }[]) {
    const ctx = canvas.getContext('2d');
    if (!ctx || !msgsByDay?.length) return;
    const dpr = window.devicePixelRatio || 1;
    const W   = Math.max(200, (canvas.parentElement?.clientWidth ?? 400) - 40);
    const H   = 120;
    canvas.width  = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    ctx.scale(dpr, dpr);
    const vals = msgsByDay.map(d => d.n);
    const max  = Math.max(...vals, 1);
    const PAD  = { t: 10, b: 26, l: 10, r: 10 };
    const cH   = H - PAD.t - PAD.b;
    const step = (W - PAD.l - PAD.r) / vals.length;
    const BAR  = Math.max(4, step - 4);
    ctx.strokeStyle = '#1e1e38'; ctx.lineWidth = 1;
    [0.25, 0.5, 0.75, 1].forEach(f => {
      const y = PAD.t + cH * (1 - f);
      ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(W - PAD.r, y); ctx.stroke();
    });
    vals.forEach((v, i) => {
      const x  = PAD.l + i * step + (step - BAR) / 2;
      const bh = Math.max(2, (v / max) * cH);
      const y  = PAD.t + cH - bh;
      const g  = ctx.createLinearGradient(0, y, 0, y + bh);
      g.addColorStop(0, '#8892f8'); g.addColorStop(1, '#4a52c8');
      ctx.fillStyle = g;
      ctx.fillRect(x, y, BAR, bh);
    });
    ctx.fillStyle = '#555'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    const today = Math.floor(Date.now() / 86400000);
    vals.forEach((_, i) => {
      const d     = msgsByDay[i].day - today;
      const label = d === 0 ? t("ui_bugun", "Bugün") : d === -1 ? t("ui_dun", "Dün") : `${d}g`;
      ctx.fillText(label, PAD.l + i * step + step / 2, H - 8);
    });
  }

  // ── Debounce for search ───────────────────────────────────────
  // Search and pagination requests are not routed through loadTab's try/catch.
  // Observe their errors without reviving a retired administrator session.
  function trackAsyncAdminLoad(work: Promise<void>, epoch: number): void {
    void work.catch((cause: unknown) => {
      if (_expired(epoch) || cause instanceof AdminSessionEnded) return;
      error = safeApiErrorMessage(cause, t('ui_admin_verileri_yuklenemedi', 'Admin verileri yüklenemedi.'), { report: true });
    });
  }

  let userSearchTimer: ReturnType<typeof setTimeout> | null = null;
  function onUserSearch(q: string) {
    if (!_sessionLive) return;
    userSearchDraft = q;
    if (userSearchTimer) clearTimeout(userSearchTimer);
    const epoch = _sessionEpoch;
    userSearchTimer = setTimeout(() => {
      if (_expired(epoch)) return;
      trackAsyncAdminLoad(fetchUsers(q, 1, epoch), epoch);
    }, 200);
  }

  let botSearchTimer: ReturnType<typeof setTimeout> | null = null;
  function onBotSearch(q: string) {
    if (!_sessionLive) return;
    botSearchDraft = q;
    if (botSearchTimer) clearTimeout(botSearchTimer);
    const epoch = _sessionEpoch;
    botSearchTimer = setTimeout(() => {
      if (_expired(epoch)) return;
      trackAsyncAdminLoad(fetchBots(q, epoch), epoch);
    }, 200);
  }

  // ── P7 oturum sınırı ─────────────────────────────────────────
  function _clearTimers(): void {
    if (userSearchTimer) { clearTimeout(userSearchTimer); userSearchTimer = null; }
    if (botSearchTimer) { clearTimeout(botSearchTimer); botSearchTimer = null; }
  }

  /** Drop every fetched row so no previous account's data can be re-rendered. */
  function _resetState(): void {
    me = { owner: false, capabilities: [] };
    stats = null;
    users = []; userTotal = 0; userPage = 1; userPages = 1; userQuery = ''; userSearchDraft = '';
    servers = []; bans = []; banIp = ''; banReason = ''; banDuration = '';
    logs = []; logReport = null; broadcastMsg = '';
    reactionRules = []; rrServerId = rrChannelId = rrMessageId = rrEmoji = rrRoleId = '';
    bots = []; botQuery = ''; botSearchDraft = ''; newBotName = ''; newBotDesc = ''; newBotToken = '';
    loading = false; error = '';
  }

  function _onSessionChange(): void {
    // `bridge:auth-transition` and `bridge:auth-logout` may both follow one
    // change; retire this instance once.
    if (!_sessionLive) return;
    _sessionLive = false;
    _sessionEpoch += 1;
    _clearTimers();
    _resetState();
    // Closing is the lifecycle owner's job (admin-svelte.ts unmounts the Svelte
    // instance before it removes the container). Clearing above is the belt for
    // the window before that unmount runs, and for a host that keeps it mounted.
    void BridgeRegistry.call('closeAdminDashboard');
  }

  onMount(() => {
    document.addEventListener('bridge:auth-transition', _onSessionChange);
    document.addEventListener('bridge:auth-logout', _onSessionChange);
    void start();
  });

  onDestroy(() => {
    _sessionLive = false;
    _sessionEpoch += 1;
    _clearTimers();
    document.removeEventListener('bridge:auth-transition', _onSessionChange);
    document.removeEventListener('bridge:auth-logout', _onSessionChange);
  });
</script>

<!-- ── Shell ──────────────────────────────────────────────────── -->
<div class="admin-overlay" role="dialog" aria-modal="true" tabindex="-1" aria-label={t('markup_admin_paneli_558cee8', "Admin Paneli")} use:focusTrap={{ active: true, initialFocus: 'button.admin-close-btn' }} onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); BridgeRegistry.call('closeAdminDashboard'); } }}>
  <div class="admin-shell">

    <!-- Sidebar -->
    <aside class="admin-sidebar">
      <div class="admin-sidebar-header">
        <span class="admin-sidebar-icon" aria-hidden="true">🛡️</span>
        <div>
          <div class="admin-sidebar-title">{t('markup_admin_paneli_558cee8', "Admin Paneli")}</div>
          <div class="admin-sidebar-sub">Bridge</div>
        </div>
      </div>
      <nav class="admin-nav" aria-label={t('attr_admin_sekmeleri_6552c09', "Admin sekmeleri")}>
        {#each TABS as tab}
          <button
            class="admin-nav-btn"
            class:active={activeTab === tab.id}
            aria-current={activeTab === tab.id ? 'page' : undefined}
            onclick={() => loadTab(tab.id)}
          >
            <span aria-hidden="true">{tab.icon}</span>
            <span>{tab.label}</span>
          </button>
        {/each}
      </nav>
      <div class="admin-sidebar-footer">
        <button class="admin-close-btn" onclick={() => void BridgeRegistry.call('closeAdminDashboard')}>
          {t('close')}
        </button>
      </div>
    </aside>

    <!-- Content -->
    <main class="admin-content" id="admin-content">
      {#if loading}
        <div class="admin-loading" aria-live="polite">{t('mod_loading', 'Yükleniyor…')}</div>
      {:else if error}
        <div class="admin-error" role="alert">⚠️ {error}</div>

      {:else if activeTab === 'stats' && stats}
        <!-- ── Stats ─────────────────────────────────────────── -->
        <h2 class="section-title">{t('adm_general_stats', '📊 Genel İstatistikler')}</h2>
        <div class="stat-grid">
          {#each [
            { icon: '👥', label: t("surface_toplam_kullan_c_4defaa"), val: stats.totals.totalUsers,    color: '#8892f8' },
            { icon: '🖥️', label: t("surface_toplam_sunucu_a34936"),    val: stats.totals.totalServers,  color: '#8892f8' },
            { icon: '💬', label: t("surface_toplam_mesaj_822dcb"),      val: stats.totals.totalMessages, color: '#2ecc9a' },
            { icon: '📨', label: t("surface_toplam_dm_ad180c"),         val: stats.totals.totalDMs,      color: '#2ecc9a' },
            { icon: '🟢', label: t("online"),         val: stats.totals.onlineUsers,   color: '#2ecc9a' },
            { icon: '📧', label: t("surface_e_posta_dogrul_a635db"),   val: stats.totals.verifiedEmails,color: '#faa61a' },
            { icon: '🔐', label: '2FA Aktif',         val: stats.totals.twoFaEnabled,  color: '#faa61a' },
            { icon: '🆕', label: t("surface_bu_hafta_kay_t_7a91e5"),    val: stats.totals.newUsers7d,    color: '#2d9cdb' },
          ] as item}
            <div class="stat-card">
              <div class="stat-label"><span>{item.icon}</span><span>{item.label}</span></div>
              <div class="stat-value" style="color:{item.color}">{n(item.val)}</div>
            </div>
          {/each}
        </div>
        <div class="card" style="margin-bottom:28px">
          <div class="card-label">{t('adm_msg_traffic_7d', '📈 Son 7 Günlük Mesaj Trafiği')}</div>
          <canvas bind:this={chartCanvas} height="120" style="width:100%;display:block"></canvas>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px">
          <div class="card">
            <div class="card-label">{t('adm_biggest_servers', '🏆 En Büyük Sunucular')}</div>
            {#each stats.topServers as s, i}
              <div class="row-item">
                <span class="row-label">{i+1}. {s.name}</span>
                <span style="color:#8892f8;font-weight:600">{t("ui_member_count", undefined, { count: n(s.memberCount) })}</span>
              </div>
            {:else}
              <div class="empty">{t('markup_sunucu_yok_0a6c1da', "Sunucu yok")}</div>
            {/each}
          </div>
          <div class="card">
            <div class="card-label">{t('adm_most_active_30d', '💬 En Aktif Kullanıcılar (30 gün)')}</div>
            {#each stats.topUsers as u, i}
              <div class="row-item">
                <span class="row-label">{i+1}. {u.displayName}</span>
                <span style="color:#2ecc9a;font-weight:600">{n(u.msgCount)} msg</span>
              </div>
            {:else}
              <div class="empty">{t('markup_veri_yok_84eb31e', "Veri yok")}</div>
            {/each}
          </div>
        </div>

      {:else if activeTab === 'users'}
        <!-- ── Users ──────────────────────────────────────────── -->
        <h2 class="section-title">{t('adm_users_heading', '👥 Kullanıcılar')}</h2>
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:18px">
          <input
            class="search-input"
            placeholder={t('adm_search_users_ph', 'Kullanıcı adı, e-posta ara…')}
            value={userSearchDraft}
            oninput={(e) => onUserSearch((e.target as HTMLInputElement).value)}
            aria-label={t('adm_search_users', 'Kullanıcı ara')}
          />
          <span class="muted-count">{t("ui_user_count", undefined, { count: n(userTotal) })}</span>
        </div>
        <div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>{t('mod_user', 'Kullanıcı')}</th><th>{t('markup_e_posta_0ff610b', "E-posta")}</th><th>2FA</th><th>Admin</th><th>{t('adm_registered', 'Kayıt')}</th><th style="text-align:right">{t('adm_actions', 'İşlemler')}</th>
              </tr>
            </thead>
            <tbody>
              {#each users as u}
                <tr>
                  <td>
                    <div class="user-name">{u.displayName}</div>
                    <div class="user-handle">@{u.username}</div>
                  </td>
                  <td class="tc">
                    {#if u.email}
                      <span title={u.email}>{u.emailVerified ? '✅' : '⚠️'}</span>
                    {:else}
                      <span class="muted">—</span>
                    {/if}
                  </td>
                  <td class="tc">{#if u.twoFactorEnabled}🔐{:else}<span class="muted">—</span>{/if}</td>
                  <td class="tc">{u.isAdmin ? '⭐' : '—'}</td>
                  <td class="tc muted nowrap">{fmtDate(u.createdAt)}</td>
                  <td style="text-align:right">
                    <div class="action-row">
                      {#if me.owner}
                        <button
                          class="btn-action"
                          class:danger={u.isAdmin}
                          onclick={() => toggleAdmin(u._id, !u.isAdmin)}
                        >{u.isAdmin ? '⬇ Yetkiyi Al' : '⬆ Admin Yap'}</button>
                      {/if}
                      {#if may('users.delete')}
                        <button class="btn-icon-danger" onclick={() => deleteUser(u._id, u.username)} aria-label={t('adm_delete_user', 'Kullanıcıyı sil')}>🗑</button>
                      {/if}
                    </div>
                  </td>
                </tr>
              {:else}
                <tr><td colspan="6" class="empty">{t('adm_no_users', 'Kullanıcı bulunamadı')}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="pagination" aria-label="Sayfalama">
          {#if userPage > 1}
            <button class="btn-page" onclick={() => { const epoch = _sessionEpoch; trackAsyncAdminLoad(fetchUsers(userQuery, userPage - 1, epoch), epoch); }}>{t('adm_prev', '← Önceki')}</button>
          {/if}
          <span class="muted">{userPage} / {userPages}</span>
          {#if userPage < userPages}
            <button class="btn-page" onclick={() => { const epoch = _sessionEpoch; trackAsyncAdminLoad(fetchUsers(userQuery, userPage + 1, epoch), epoch); }}>{t('markup_sonraki_acceaf9', "Sonraki →")}</button>
          {/if}
        </div>

      {:else if activeTab === 'servers'}
        <!-- ── Servers ─────────────────────────────────────────── -->
        <h2 class="section-title">🖥️ {t('servers', 'Sunucular')} ({n(servers.length)})</h2>
        <div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr><th>{t('cp_category_server')}</th><th>{t('adm_members', 'Üyeler')}</th><th>{t('adm_discover', 'Keşif')}</th><th>{t('adm_created', 'Oluşturulma')}</th><th style="text-align:right">{t('adm_action', 'İşlem')}</th></tr>
            </thead>
            <tbody>
              {#each servers as s}
                <tr>
                  <td>
                    <div class="user-name">{s.name}</div>
                    <div class="mono muted">{s._id}</div>
                  </td>
                  <td class="tc" style="color:#8892f8;font-weight:600">{n(s.memberCount)}</td>
                  <td class="tc">{s.discoverable ? '✅' : '—'}</td>
                  <td class="tc muted nowrap">{fmtDate(s.createdAt)}</td>
                  <td style="text-align:right">
                    {#if may('servers.delete')}<button class="btn-icon-danger" onclick={() => deleteServer(s._id, s.name)}>{t('delete')}</button>{/if}
                  </td>
                </tr>
              {:else}
                <tr><td colspan="5" class="empty">{t('markup_sunucu_yok_0a6c1da', "Sunucu yok")}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>

      {:else if activeTab === 'roles'}
        <h2 class="section-title">🔑 {t('adm_roles')}</h2>
        <AdminRoles request={rolesRequest} canManage={may('roles.manage')} notify={toast}
          guard={(run) => handled(t('adm_op_failed', 'İşlem başarısız'), run, rolesEpoch)} />

      {:else if activeTab === 'ip-bans'}
        <!-- ── IP Bans ─────────────────────────────────────────── -->
        <h2 class="section-title">{t('adm_ip_bans', '🚫 IP Yasakları')}</h2>
        {#if may('network.ban')}
        <div class="card" style="margin-bottom:24px">
          <div class="card-label">{t('adm_new_ip_ban', '➢ Yeni IP Yasağı')}</div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px">
            <label class="field-label">
              {t('markup_ip_adresi_62003eb', "IP Adresi *")}
              <input class="field-input" bind:value={banIp} placeholder="192.168.1.1 veya ::1" maxlength="45" />
            </label>
            <label class="field-label">
              {t('reason')}
              <input class="field-input" bind:value={banReason} placeholder="Spam, brute force…" maxlength="200" />
            </label>
            <label class="field-label">
              {t('duration')}
              <select class="field-input" bind:value={banDuration}>
                <option value="">{t('adm_permanent', 'Kalıcı')}</option>
                <option value="3600000">{t('ui_1_saat')}</option>
                <option value="86400000">{t('adm_one_day', '1 Gün')}</option>
                <option value="604800000">{t('markup_1_hafta_e3401e1', "1 Hafta")}</option>
                <option value="2592000000">{t('adm_thirty_days', '30 Gün')}</option>
              </select>
            </label>
          </div>
          <button class="btn-primary" onclick={addIpBan}>{t('markup_yasak_ekle_47c5664', "🚫 Yasak Ekle")}</button>
        </div>
        {/if}
        <div class="muted" style="font-weight:600;margin-bottom:12px">Aktif Yasaklar ({bans.length})</div>
        {#if bans.length}
          <div class="table-wrap">
            <table class="admin-table">
              <thead>
                <tr><th>IP</th><th>{t('reason')}</th><th>{t('markup_tarih_6ddab1b', "Tarih")}</th><th>{t('cperm_end', 'Bitiş')}</th><th style="text-align:right">{t('adm_action', 'İşlem')}</th></tr>
              </thead>
              <tbody>
                {#each bans as b}
                  {@const expired = b.expiresAt && b.expiresAt <= Date.now()}
                  <tr>
                    <td class="mono" style="color:#2d9cdb;font-weight:600">{b.ip}</td>
                    <td class="muted">{b.reason || '—'}</td>
                    <td class="muted nowrap">{fmtTime(b.bannedAt)}</td>
                    <td class="nowrap">
                      {#if !b.expiresAt}
                        <span style="color:#faa61a">{t('adm_permanent', 'Kalıcı')}</span>
                      {:else if expired}
                        <span style="color:#e55">{t('adm_expired', 'Süresi Doldu')}</span>
                      {:else}
                        <span class="muted">{fmtTime(b.expiresAt)}</span>
                      {/if}
                    </td>
                    <td style="text-align:right">
                      {#if may('network.ban')}<button class="btn-success" onclick={() => removeIpBan(b.ip)}>{t('adm_remove_ok', '✅ Kaldır')}</button>{/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <div class="empty">{t('adm_no_ip_bans', 'Aktif IP yasağı yok')}</div>
        {/if}

      {:else if activeTab === 'logs'}
        <!-- ── Logs ────────────────────────────────────────────── -->
        <h2 class="section-title">{t('markup_loglar_e75839f', "📋 Loglar")}</h2>
        <div style="display:flex;gap:12px;margin-bottom:18px;align-items:center">
          <button class="btn-page" onclick={reloadLogs}>{t('markup_yenile_3e186b7', "🔄 Yenile")}</button>
          {#if may('audit.verify')}<button class="btn-page" data-testid="admin-log-check" onclick={checkLogs}>{t('adm_log_check', 'Kaydı doğrula')}</button>{/if}
        </div>
        {#if logReport}
          <div class="card" style="margin-bottom:18px" role={logReport.intact ? 'status' : 'alert'}>
            <p>{logReport.intact
              ? t('adm_log_intact', '{count} mühürlü satırda değişiklik görülmedi.', { count: logReport.sealed })
              : t('adm_log_broken', 'Kayıt yazıldığı gibi değil. Bulunan sorun: {count}', { count: logReport.problemCount })}</p>
            {#if logReport.beforeSeals}
              <p>{t('adm_log_before', 'Mühürlemeden önceki {count} satır doğrulanamaz.', { count: logReport.beforeSeals })}</p>
            {/if}
            {#if logReport.head}
              <p style="overflow-wrap:anywhere">{t('adm_log_head', 'Son satırların silinip silinmediği buradan görülmez. Karşılaştırmak için saklayın: {seq} · {seal}', { ...logReport.head })}</p>
            {/if}
          </div>
        {/if}
        {#if logs.length}
          <div class="table-wrap">
            <table class="admin-table">
              <thead><tr><th>{t('markup_zaman_444dff3', "Zaman")}</th><th>{t('adm_log_admin', 'Yönetici')}</th><th>{t('adm_action', 'İşlem')}</th><th>{t('adm_log_target', 'Hedef')}</th><th>{t('adm_log_detail', 'Ayrıntı')}</th></tr></thead>
              <tbody>
                {#each logs as l (l._id)}
                  <tr>
                    <td class="muted nowrap mono">{fmtTime(l.createdAt)}</td>
                    <td>{l.adminUsername}</td>
                    <td class="mono">{l.action}</td>
                    <td class="mono">{l.target || '—'}</td>
                    <td class="muted">{l.detail || '—'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <div class="empty">{t('adm_no_logs', 'Log bulunamadı')}</div>
        {/if}

      {:else if activeTab === 'broadcast'}
        <!-- ── Broadcast ───────────────────────────────────────── -->
        <h2 class="section-title">{t('markup_sistem_duyurusu_300c33d', "📢 Sistem Duyurusu")}</h2>
        <div class="card" style="max-width:600px">
          <div class="card-label">{t('adm_broadcast_hint', 'Tüm bağlı kullanıcılara sistem mesajı gönder')}</div>
          <textarea
            class="broadcast-textarea"
            bind:value={broadcastMsg}
            placeholder={t('attr_duyuru_metni_e2e300a', "Duyuru metni…")}
            rows="5"
            aria-label={t('attr_duyuru_metni_de48e9d', "Duyuru metni")}
          ></textarea>
          <div style="display:flex;gap:10px;margin-top:14px;align-items:center">
            <button class="btn-primary" onclick={sendBroadcast}>{t('adm_send', '📢 Gönder')}</button>
            <span class="muted" style="font-size:12px">{broadcastMsg.length} karakter</span>
          </div>
        </div>

      {:else if activeTab === 'reaction-roles'}
        <!-- ── Reaction Roles ──────────────────────────────────── -->
        <h2 class="section-title">{t('markup_reaction_roller_97bd747', "⚡ Reaction Roller")}</h2>
        <div class="card" style="margin-bottom:24px">
          <div class="card-label">{t('markup_yeni_kural_ekle_25013b1', "➢ Yeni Kural Ekle")}</div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px">
            {#each [
              { label: t("surface_sunucu_id_a89a4e"),  bind: 'rrServerId',  ph: 'server-id' },
              { label: t("surface_kanal_id_fff445"),   bind: 'rrChannelId', ph: 'channel-id' },
              { label: t("surface_mesaj_id_5d5520"),   bind: 'rrMessageId', ph: 'message-id' },
              { label: 'Emoji *',      bind: 'rrEmoji',     ph: '👍 veya :thumbsup:' },
              { label: t("surface_rol_id_460d56"),     bind: 'rrRoleId',    ph: 'role-id' },
            ] as f}
              <label class="field-label">
                {f.label}
                {#if f.bind === 'rrServerId'}
                  <input class="field-input" bind:value={rrServerId} placeholder={f.ph} />
                {:else if f.bind === 'rrChannelId'}
                  <input class="field-input" bind:value={rrChannelId} placeholder={f.ph} />
                {:else if f.bind === 'rrMessageId'}
                  <input class="field-input" bind:value={rrMessageId} placeholder={f.ph} />
                {:else if f.bind === 'rrEmoji'}
                  <input class="field-input" bind:value={rrEmoji} placeholder={f.ph} />
                {:else}
                  <input class="field-input" bind:value={rrRoleId} placeholder={f.ph} />
                {/if}
              </label>
            {/each}
          </div>
          <button class="btn-primary" onclick={addReactionRole}>{t('markup_kural_ekle_17e703b', "⚡ Kural Ekle")}</button>
        </div>
        {#if reactionRules.length}
          <div class="table-wrap">
            <table class="admin-table">
              <thead><tr><th>{t('cp_category_server')}</th><th>{t('ui_kanal')}</th><th>{t('message')}</th><th>{t('emoji')}</th><th>{t('markup_rol_a73f134', "Rol")}</th><th>{t('adm_action', 'İşlem')}</th></tr></thead>
              <tbody>
                {#each reactionRules as rule}
                  <tr>
                    <td class="mono muted" style="font-size:11px">{rule.serverId}</td>
                    <td class="mono muted" style="font-size:11px">{rule.channelId}</td>
                    <td class="mono muted" style="font-size:11px">{rule.messageId}</td>
                    <td style="font-size:20px;text-align:center">{rule.emoji}</td>
                    <td class="mono muted" style="font-size:11px">{rule.roleId}</td>
                    <td>
                      <button class="btn-icon-danger" onclick={() => deleteReactionRule(rule._id)} aria-label={t('adm_delete_rule', 'Kuralı sil')}>🗑</button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <div class="empty">{t('adm_no_reaction_roles', 'Reaction rol kuralı yok')}</div>
        {/if}

      {:else if activeTab === 'marketplace'}
        <!-- ── Marketplace ─────────────────────────────────────── -->
        <h2 class="section-title">{t('markup_bot_marketplace_0fa982d', "🛒 Bot Marketplace")}</h2>
        <div style="display:flex;gap:12px;margin-bottom:18px;align-items:center">
          <input class="search-input" placeholder={t('attr_bot_ara_52f815f', "Bot ara…")} value={botSearchDraft}
            oninput={(e) => onBotSearch((e.target as HTMLInputElement).value)} aria-label={t('attr_bot_ara_0294678', "Bot ara")} />
          <button class="btn-page" onclick={refreshMarketplace}>{t('markup_yenile_3e186b7', "🔄 Yenile")}</button>
        </div>
        <div class="card" style="margin-bottom:24px">
          <div class="card-label">{t('markup_yeni_bot_ekle_83a4518', "➢ Yeni Bot Ekle")}</div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px">
            <label class="field-label">{t('markup_ad_248f2c6', "Ad *")} <input class="field-input" bind:value={newBotName} placeholder={t('adm_bot_name_ph', 'BotAdı')} /></label>
            <label class="field-label">{t('adm_description', 'Açıklama')} <input class="field-input" bind:value={newBotDesc} placeholder={t('adm_description_ph', 'Açıklama…')} /></label>
            <label class="field-label">Token <input class="field-input" type="password" bind:value={newBotToken} placeholder="bot-token" /></label>
          </div>
          <button class="btn-primary" onclick={addBot}>{t('markup_bot_ekle_f0a2644', "➕ Bot Ekle")}</button>
        </div>
        <div class="table-wrap">
          <table class="admin-table">
            <thead><tr><th>{t('markup_bot_3a3192e', "Bot")}</th><th>{t('adm_featured', 'Öne Çıkan')}</th><th>{t('markup_eklenme_8133164', "Eklenme")}</th><th style="text-align:right">{t('adm_actions', 'İşlemler')}</th></tr></thead>
            <tbody>
              {#each bots as bot}
                <tr>
                  <td>
                    <div class="user-name">{bot.name}</div>
                    <div class="muted" style="font-size:11px">{bot.description}</div>
                  </td>
                  <td class="tc">{bot.isFeatured ? '⭐' : '—'}</td>
                  <td class="tc muted nowrap">{fmtDate(bot.createdAt)}</td>
                  <td style="text-align:right">
                    <div class="action-row">
                      <button class="btn-action" onclick={() => toggleFeatured(bot._id, !bot.isFeatured)}>
                        {bot.isFeatured ? '★ Geri Al' : t("surface_one_c_kar_e3982b")}
                      </button>
                      <button class="btn-icon-danger" onclick={() => deleteBot(bot._id, bot.name)} aria-label={t('ui_botu_sil')}>🗑</button>
                    </div>
                  </td>
                </tr>
              {:else}
                <tr><td colspan="4" class="empty">{t('adm_no_bots', 'Bot bulunamadı')}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </main>
  </div>
</div>

<style>
  .admin-overlay {
    position: fixed; inset: 0; height: var(--bridge-visual-viewport-height, 100dvh);
    background: rgba(0,0,0,.82); /* Yonetim ortusu bir MODALDIR; modal katmani zaten tanimli. */
    z-index: var(--z-modal);
    display: flex; align-items: stretch; font-family: inherit;
  }
  .admin-shell { display: flex; width: 100%; height: 100%; overflow: hidden; }

  @media (max-width: 720px) {
    .admin-overlay {
      padding-top: env(safe-area-inset-top);
      padding-right: env(safe-area-inset-right);
      padding-bottom: env(safe-area-inset-bottom);
      padding-left: env(safe-area-inset-left);
      box-sizing: border-box;
    }
    .admin-shell { flex-direction: column; min-height: 0; }
    .admin-sidebar { width: 100%; min-width: 0; max-height: 42%; border-right: 0; border-bottom: 1px solid #1e1e35; }
    .admin-nav { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .admin-nav-btn { min-height: 44px; }
    .admin-content { min-height: 0; padding: 20px 16px; }
  }

  /* Sidebar */
  .admin-sidebar {
    width: 210px; min-width: 210px; background: #12121f;
    display: flex; flex-direction: column; border-right: 1px solid #1e1e35;
  }
  .admin-sidebar-header {
    padding: 20px 16px 12px; display: flex; align-items: center; gap: 10px;
    border-bottom: 1px solid #1e1e35;
  }
  .admin-sidebar-icon { font-size: 22px; }
  .admin-sidebar-title { font-weight: 700; font-size: 15px; color: #e0e0f0; }
  .admin-sidebar-sub  { font-size: 11px; color: #555; }
  .admin-nav { padding: 8px 0; flex: 1; overflow-y: auto; }
  .admin-nav-btn {
    width: 100%; background: none; border: none; color: #6e6e9a; padding: 10px 18px;
    text-align: left; cursor: pointer; font-size: 13.5px; display: flex; align-items: center;
    gap: 10px; transition: background .12s, color .12s;
  }
  .admin-nav-btn:hover { background: rgba(45,156,219,.1); color: #aab0e8; }
  .admin-nav-btn.active { background: rgba(45,156,219,.18); color: #8892f8; font-weight: 600; }
  .admin-sidebar-footer { padding: 12px; }
  .admin-close-btn {
    width: 100%; padding: 9px; background: #1e1e35; border: none; color: #888;
    border-radius: 8px; cursor: pointer; font-size: 13px;
  }
  .admin-close-btn:hover { background: #2a2a45; color: #ccc; }

  /* Content */
  .admin-content { flex: 1; overflow-y: auto; background: #0f0f1a; padding: 28px 32px; }
  .admin-loading { color: #444; padding: 40px; text-align: center; font-size: 14px; }
  .admin-error   { color: #e55; padding: 20px; font-size: 14px; }
  .section-title { color: #d0d0f0; margin: 0 0 20px; font-size: 18px; font-weight: 700; }

  /* Stat cards */
  .stat-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin-bottom: 28px; }
  .stat-card { background: #161627; border-radius: 12px; padding: 18px 20px; border: 1px solid #1e1e38; }
  .stat-label { color: #555; font-size: 12px; margin-bottom: 6px; display: flex; align-items: center; gap: 6px; }
  .stat-value { font-size: 26px; font-weight: 700; }

  /* Cards */
  .card { background: #161627; border-radius: 12px; padding: 20px; border: 1px solid #1e1e38; }
  .card-label { color: #888; font-size: 13px; margin-bottom: 14px; font-weight: 600; }
  .row-item { display: flex; justify-content: space-between; padding: 7px 0; border-bottom: 1px solid #1e1e38; font-size: 13px; }
  .row-label { color: #bbb; }

  /* Tables */
  .table-wrap { overflow-x: auto; border-radius: 10px; border: 1px solid #1e1e38; }
  .admin-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .admin-table thead tr { background: #12121f; }
  .admin-table th { text-align: left; padding: 11px 14px; color: #555; font-weight: 600; border-bottom: 1px solid #1e1e38; white-space: nowrap; }
  .admin-table tbody tr { border-bottom: 1px solid #1a1a2e; }
  .admin-table tbody tr:hover { background: rgba(255,255,255,.02); }
  .admin-table td { padding: 10px 14px; }

  /* Form controls */
  .field-label { font-size: 11px; color: #666; display: block; }
  .field-input {
    width: 100%; background: #0f0f1a; color: #ccc; border: 1px solid #2a2a45;
    border-radius: 7px; padding: 9px 12px; font-size: 13px; box-sizing: border-box;
    margin-top: 5px;
  }
  .field-input:focus { outline: none; border-color: #4a52c8; }
  .search-input {
    flex: 1; max-width: 320px; background: #161627; border: 1px solid #2a2a45; color: #ccc;
    border-radius: 8px; padding: 9px 14px; font-size: 13px;
  }
  .search-input:focus { outline: none; border-color: #4a52c8; }
  .broadcast-textarea {
    width: 100%; background: #0f0f1a; color: #ccc; border: 1px solid #2a2a45;
    border-radius: 8px; padding: 12px; font-size: 13px; box-sizing: border-box;
    resize: vertical; font-family: inherit;
  }

  /* Buttons */
  .btn-primary { background: #2d9cdb; color: #fff; border: none; border-radius: 8px; padding: 9px 22px; cursor: pointer; font-size: 13px; font-weight: 600; }
  .btn-primary:hover { background: #2489c4; }
  .btn-page { background: #161627; color: #888; border: 1px solid #1e1e38; padding: 6px 16px; border-radius: 7px; cursor: pointer; font-size: 13px; }
  .btn-page:hover { color: #ccc; }
  .btn-action { background: #1a1e3a; color: #8892f8; border: 1px solid #2a3070; border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 11px; font-weight: 600; white-space: nowrap; }
  .btn-action.danger { background: #2a1010; color: #e55; border-color: #3a1515; }
  .btn-action:hover { opacity: .85; }
  .btn-icon-danger { background: #1e1a1a; color: #e55; border: 1px solid #3a2020; border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px; }
  .btn-success { background: #0f2018; color: #2ecc9a; border: 1px solid #1a3a28; border-radius: 6px; padding: 4px 12px; cursor: pointer; font-size: 11px; font-weight: 600; }

  /* Helpers */
  .muted { color: #555; }
  .muted-count { color: #555; font-size: 13px; }
  .nowrap { white-space: nowrap; }
  .mono { font-family: monospace; }
  .tc { text-align: center; }
  .empty { color: #444; padding: 40px; text-align: center; font-size: 14px; }
  .action-row { display: flex; gap: 6px; justify-content: flex-end; }
  .user-name { font-weight: 600; color: #d0d0f0; }
  .user-handle { color: #555; font-size: 11px; }
  .pagination { display: flex; gap: 8px; margin-top: 18px; justify-content: center; align-items: center; }
</style>
