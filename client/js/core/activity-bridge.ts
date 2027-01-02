// client/js/core/activity-bridge.ts
// ════════════════════════════════════════════════════════════════════════════
// ACTIVITY KÖPRÜSÜ — Round 8 Activities entegrasyonu (istemci yarısı, saf röle)
// ════════════════════════════════════════════════════════════════════════════
//
// EKSİK OLAN ŞEY (Round 8 öncesi ürün gerçeği):
//   · Sunucuda tam bir activity sözleşmesi vardı (activity:start/join/leave/
//     list + chess arbiter + draw-together), client/activities/ altında
//     çalışan sayfalar vardı — ama bunları KANALA bağlayan konak kodu YOKTU.
//     app.ts:159'daki `initActivities` import'u olmayan bir modüle işaret
//     ediyordu (ölü yorum). CSP `frame-src 'none'` iframe'i zaten engelliyordu.
//
// BU MODÜL NE YAPAR:
//   ActivityHostPanel (konak) ile same-origin activity iframe'i (chess /
//   draw-together) arasındaki postMessage ↔ socket çevirisi. SAFPUR röle:
//   framework bilmez, DOM üretmez, abonelik sahiplenmez. Panel; yaşam döngüsü,
//   socket abonelikleri ve yeniden bağlanmayı sahiplenir ve olayları
//   `handleSocketEvent` ile buraya taşır.
//
// GÜVENLİK MODELİ:
//   · Gelen sayfa mesajları YALNIZ kendi iframe penceremizden kabul edilir
//     (`e.source === frame.contentWindow` — YÜKÜ TAŞIYAN kimlik denetimi)
//     ve origin ya bizim originimiz ya da sandbox'lı çerçevenin opak
//     origin'i `'null'` olmalıdır (Round 9: konak allow-same-origin
//     OLMADAN gömer; başka hiçbir origin — ve başka hiçbir pencere —
//     geçmez). Sayfanın kendisi de simetrik denetimi parent yönünde yapar
//     (client/activities dizinindeki index.html sayfaları).
//     NOT: bu başlıkta "dizin-glob" (`/...­/*`) YAZILMAZ — hem registry
//     sahiplik taraması hem üretim erişilebilirlik tarayıcısı yorumları
//     soldukları sırayla soyar; satır yorumu içindeki `/*` dizisi kapanışı
//     olmayan blok yorum gibi okunup SONRAKİ DOSYALARDAKİ GERÇEK KODU yutuyor.
//   · Sayfa HİÇBİR ZAMAN keyfi socket olayı yayamaz: page→socket eşlemesi
//     sabit beyaz listeyledir (chess:join/chess:move, draw:* alt kümesi).
//   · channelId/sessionId köprünün kendi değerleriyle eşleşmeli; sayfanın
//     gönderdiği eşleşmeyen kimlik yok sayılır (bayat çerçeve koruması).
//   · Sunucudan chess olayları sessionId TAŞIMAZ; sayfa sessionId'ye göre
//     süzer — köprü kendi oturum sessionId'sini ENJEKTE ederek iletir.
//
// PROTOKOL KAYNAKLARI (sözleşme sahipleri):
//   · server/socket/handlers/activities.ts        — activity:* yaşam döngüsü
//   · server/socket/handlers/activities/chess-arbiter.ts — chess:* olayları
//   · server/socket/handlers/activities/draw-together.ts — draw:* olayları
//   · client/activities/chess/index.html          — sayfa tarafı chess protokolü
//   · client/activities/draw-together/index.html  — sayfa tarafı draw protokolü

export type ActivityId = 'chess' | 'draw-together';

export interface ActivityIdentity {
  userId: string;
  displayName: string;
  avatarColor: string;
}

export interface ActivityBridgeOptions {
  activityId: ActivityId;
  channelId: string;
  sessionId: string;
  isHost: boolean;
  identity: ActivityIdentity;
  /** Yalnız `emit` gerekir — abonelikler panelin işidir. */
  socket: { emit(event: string, payload?: unknown): void };
  /** Köprünün ait olduğu iframe'in canlı penceresi (render sonrası değişir). */
  getFrameWindow(): Window | null;
  /** Chess katılımcı adları: ses odası peer listesinden (voice:room-update). */
  resolveUserName?(userId: string): string | null;
  /** Draw: the channel's saved whiteboards (D10-11-07), read by the host with the user's own session. */
  listBoards?(): Promise<BoardList>;
  /** Draw: the earlier versions of a saved board (D10-20-10), read by the host with the user's own session. */
  listBoardVersions?(boardId: string): Promise<BoardVersions>;
  /** Draw: the host saves a board's SVG for the user (the sandboxed page may not download). */
  downloadBoard?(boardId: string): void;
  /** Draw: the page's labels in the user's language; the page keeps its own words for any left out. */
  labels?: Record<string, string>;
}

export interface BoardList {
  boards: Array<{ id: string; title: string; strokeCount: number; version: number; createdBy: string | null; updatedAt: number }>;
  may: { save: boolean; manage: boolean };
}

export interface BoardVersions {
  versions: Array<{ version: number; title: string; strokeCount: number; savedAt: number }>;
}

export interface ActivityBridge {
  /** Panelin window 'message' dinleyicisinden çağrılır. */
  handlePageMessage(event: MessageEvent): void;
  /** Panelin socket aboneliklerinden çağrılır (yalnızca bu activity'nin olayları). */
  handleSocketEvent(event: string, payload: unknown): void;
  dispose(): void;
}

// ── Beyaz listeler (sayfanın yayabildiği TEK socket olayları) ────────────────

const CHESS_MOVE_RE = /^[a-h][1-8]$/;

/** Sayfanın `draw-together:send {event}` sarmalayıcısıyla yayabildiği olaylar. */
const DRAW_SEND_WHITELIST: ReadonlySet<string> = new Set([
  'draw:stroke',
  'draw:stroke-end',
  'draw:undo',
  'draw:clear',
  'draw:cursor',
  'draw:tool',
  'draw:save-board',
  'draw:open-board',
]);

/** Sunucudan sayfaya iletilecek draw olayları (draw:X → draw-together:X). */
const DRAW_FORWARD_EVENTS: ReadonlySet<string> = new Set([
  'draw:state',
  'draw:stroke',
  'draw:stroke-end',
  'draw:undo',
  'draw:clear',
  'draw:cursor',
  'draw:participant-joined',
  'draw:participant-left',
  'draw:error',
  'draw:board-saved',
  'draw:board-opened',
  'draw:board-error',
]);

const BOARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createActivityBridge(options: ActivityBridgeOptions): ActivityBridge {
  const { activityId, channelId, sessionId, isHost, identity, socket } = options;

  // Chess koltuk takibi — chess:participants sentezi için.
  let whiteUserId: string | null = null;
  let blackUserId: string | null = null;
  let disposed = false;

  function postToPage(message: Record<string, unknown>): void {
    if (disposed) return;
    // Round 9: alıcı allow-same-origin'siz sandbox altında OPAK originlidir;
    // postMessage hedef origin'i tarayıcıda ALICININ origin'iyle
    // karşılaştırılır ve opak origin yalnız '*' jokeriyle eşleşir. Bu
    // yapısal olarak güvenlidir: çağrı ÇERÇEVENİN KENDİ pencere nesnesi
    // üzerinde yapılır — mesajı başka hiçbir pencere alamaz.
    options.getFrameWindow()?.postMessage(message, '*');
  }

  function resolveName(userId: string | null): string | null {
    if (!userId) return null;
    return options.resolveUserName?.(userId) ?? null;
  }

  /**
   * Sayfaya `chess:participants` sentezle. Sayfa sözleşmesi (index.html:515):
   *   participants[0] → SİYAH isim slotu, participants[1] → BEYAZ isim slotu;
   *   bekleme perdesi yalnız `length >= 2` iken kapanır. Bu yüzden İKİ koltuk
   *   dolmadan gönderilmez (tek oyuncuyla perde yanlış kapanmasın).
   */
  function sendParticipants(): void {
    if (!whiteUserId || !blackUserId) return;
    postToPage({
      type: 'chess:participants',
      participants: [
        { userId: blackUserId, name: resolveName(blackUserId) ?? 'Siyah' },
        { userId: whiteUserId, name: resolveName(whiteUserId) ?? 'Beyaz' },
      ],
    });
  }

  /** chess:joined/state/started/move_applied taşıyan `state` koltukları okur. */
  function trackSeats(state: unknown): void {
    if (!isRecord(state)) return;
    const w = typeof state.whiteUserId === 'string' ? state.whiteUserId : null;
    const b = typeof state.blackUserId === 'string' ? state.blackUserId : null;
    let changed = false;
    if (w && w !== whiteUserId) { whiteUserId = w; changed = true; }
    if (b && b !== blackUserId) { blackUserId = b; changed = true; }
    if (changed) sendParticipants();
  }

  /** Sayfa mesajının bu oturuma ait olup olmadığı (bayat çerçeve koruması). */
  function claimsThisSession(data: Record<string, unknown>): boolean {
    return data.channelId === channelId && data.sessionId === sessionId;
  }

  // ── Sayfa → Socket ─────────────────────────────────────────────────────────

  function handleChessPageMessage(data: Record<string, unknown>): void {
    if (data.type === 'chess:ready') {
      if (!claimsThisSession(data)) return;
      // Önce activity oturumuna katıl (sunucu tarafı katılımcı listesi,
      // fail-closed yetki), sonra arbiter'de koltuk al.
      socket.emit('activity:join', { channelId, sessionId });
      socket.emit('chess:join', { channelId });
      return;
    }
    if (data.type === 'chess:move') {
      if (!claimsThisSession(data)) return;
      const from = typeof data.from === 'string' ? data.from : '';
      const to   = typeof data.to   === 'string' ? data.to   : '';
      // Sunucu cebirsel kare bekler ("e2"); köprü biçimi doğrulamadan
      // iletmez — sayfada üretilmeyen biçim sunucuda zaten reddedilir ama
      // gereksiz yere emit etmemek daha dürüst.
      if (!CHESS_MOVE_RE.test(from) || !CHESS_MOVE_RE.test(to)) return;
      // Include the bridge's authoritative sessionId: the server rejects
      // unscoped moves once the channel has an activity or a session-bound
      // game, and a stale frame must not be allowed to mutate a new activity.
      socket.emit('chess:move', { channelId, from, to, sessionId });
    }
  }

  function handleDrawPageMessage(data: Record<string, unknown>): void {
    if (data.type === 'draw-together:ready') {
      // İki aşamalı el sıkışma (index.html:225/233/505):
      //   1) sayfa yüklenince aleni `ready` → kimlik ver
      //   2) sayfa `ready {channelId, sessionId}` yanıtını verir → katıl
      if (typeof data.channelId !== 'string' || typeof data.sessionId !== 'string') {
        postToPage({
          type: 'draw-together:init',
          channelId,
          sessionId,
          userId: identity.userId,
          displayName: identity.displayName,
          avatarColor: identity.avatarColor,
          isHost,
          labels: options.labels ?? {},
        });
        return;
      }
      if (!claimsThisSession(data)) return;
      socket.emit('activity:join', { channelId, sessionId });
      socket.emit('draw:join', { channelId, sessionId });
      return;
    }
    if (data.type === 'draw-together:list-boards') {
      if (!claimsThisSession(data) || !options.listBoards) return;
      // The page cannot fetch (opaque origin, no credentials); the host reads the list and passes only the summaries.
      options.listBoards().then(
        (list) => postToPage({
          type: 'draw-together:boards',
          boards: list.boards
            .filter((b) => isRecord(b) && typeof b.id === 'string' && BOARD_ID_RE.test(b.id))
            .map((b) => ({ id: b.id, title: String(b.title), strokeCount: Number(b.strokeCount) || 0,
              version: Number(b.version) || 0, mine: b.createdBy === identity.userId, updatedAt: Number(b.updatedAt) || 0 })),
          may: { save: list.may?.save === true, manage: list.may?.manage === true },
        }),
        () => postToPage({ type: 'draw-together:boards', boards: [], may: { save: false, manage: false }, failed: true }),
      );
      return;
    }
    if (data.type === 'draw-together:list-board-versions') {
      if (!claimsThisSession(data) || !options.listBoardVersions) return;
      if (typeof data.boardId !== 'string' || !BOARD_ID_RE.test(data.boardId)) return;
      const boardId = data.boardId;
      // As for the list: the host reads, and the page is given only what each version was, never who or anything more.
      options.listBoardVersions(boardId).then(
        (got) => postToPage({
          type: 'draw-together:board-versions',
          boardId,
          versions: (Array.isArray(got?.versions) ? got.versions : [])
            .filter((v) => isRecord(v) && Number.isSafeInteger(v.version) && v.version >= 1)
            .map((v) => ({ version: v.version, title: String(v.title), strokeCount: Number(v.strokeCount) || 0, savedAt: Number(v.savedAt) || 0 })),
        }),
        () => postToPage({ type: 'draw-together:board-versions', boardId, versions: [], failed: true }),
      );
      return;
    }
    if (data.type === 'draw-together:download-board') {
      if (!claimsThisSession(data) || !options.downloadBoard) return;
      if (typeof data.boardId === 'string' && BOARD_ID_RE.test(data.boardId)) options.downloadBoard(data.boardId);
      return;
    }
    if (data.type === 'draw-together:send') {
      const event = typeof data.event === 'string' ? data.event : '';
      if (!DRAW_SEND_WHITELIST.has(event)) return;           // keyfi emit yok
      if (!isRecord(data.payload)) return;
      // channelId köprünün otoriter değeridir; sayfanın iddiası ezilir.
      socket.emit(event, { ...data.payload, channelId });
    }
  }

  // ── Socket → Sayfa ─────────────────────────────────────────────────────────

  function handleChessSocketEvent(event: string, payload: unknown): void {
    switch (event) {
      // Sayfanın tükettiği iki olay: sunucu yüklerinde sessionId YOKTUR —
      // köprü kendi oturum sessionId'sini enjekte eder (sayfa süzer).
      case 'chess:move_applied':
        if (isRecord(payload)) {
          trackSeats(payload.state);
          postToPage({ ...payload, type: 'chess:move_applied', sessionId });
        }
        return;
      case 'chess:invalid':
        if (isRecord(payload)) {
          postToPage({ ...payload, type: 'chess:invalid', sessionId });
        }
        return;
      // Koltuk bildiren olaylar: iletilmez (sayfa bilmez), yalnız
      // participants sentezinde kullanılır.
      case 'chess:joined':
      case 'chess:state':
      case 'chess:started':
        if (isRecord(payload)) trackSeats(payload.state);
        return;
      default:
        return;
    }
  }

  function handleDrawSocketEvent(event: string, payload: unknown): void {
    if (!DRAW_FORWARD_EVENTS.has(event)) return;
    if (!isRecord(payload)) return;
    // draw:X → draw-together:X önek çevirisi; yük olduğu gibi iletilir.
    postToPage({ ...payload, type: `draw-together:${event.slice('draw:'.length)}` });
  }

  // ── Genel arayüz ───────────────────────────────────────────────────────────

  return {
    handlePageMessage(messageEvent: MessageEvent): void {
      if (disposed) return;
      // Origin: kendi originimiz VEYA sandbox'lı çerçevenin opak origin'i
      // ('null'). Asıl yükü TAŞIYAN denetim aşağıdaki source kimliğidir:
      // mesaj tam olarak KENDİ iframe penceremizden gelmelidir; başka
      // pencere (reklam, data:URL, başka site) bu koşulu sağlayamaz.
      if (messageEvent.origin !== location.origin && messageEvent.origin !== 'null') return;
      const frameWindow = options.getFrameWindow();
      if (!frameWindow || messageEvent.source !== frameWindow) return;
      const data = messageEvent.data;
      if (!isRecord(data) || typeof data.type !== 'string') return;
      if (activityId === 'chess') handleChessPageMessage(data);
      else handleDrawPageMessage(data);
    },

    handleSocketEvent(event: string, payload: unknown): void {
      if (disposed) return;
      if (activityId === 'chess') handleChessSocketEvent(event, payload);
      else handleDrawSocketEvent(event, payload);
    },

    dispose(): void {
      disposed = true;
      whiteUserId = null;
      blackUserId = null;
    },
  };
}
