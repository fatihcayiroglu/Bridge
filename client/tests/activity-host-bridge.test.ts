// client/tests/activity-host-bridge.test.ts
// ════════════════════════════════════════════════════════════════════════════
// ACTIVITY KÖPRÜSÜ — saf röle sözleşme testleri (Round 8)
// ════════════════════════════════════════════════════════════════════════════
// Kaynak sözleşmeler (bu testlerin KANONİK sahipleri):
//   · server/socket/handlers/activities.ts            — activity:join yükü
//   · server/socket/handlers/activities/chess-arbiter.ts — chess:join/move
//   · server/socket/handlers/activities/draw-together.ts — draw:join/…
//   · client/activities/chess/index.html:460-524       — sayfa mesajları
//   · client/activities/draw-together/index.html:220-253, 505 — sayfa mesajları
//
// Güvenlik odakları:
//   · yanlış pencere / yanlış origin → yok sayılır
//   · beyaz liste dışı socket olayı ASLA iletilmez
//   · oturum kimliği uyuşmayan sayfa mesajı yok sayılır (bayat çerçeve)
//   · sunucu chess olayları sessionId ENJEKTE EDİLEREK iletilir

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createActivityBridge, type ActivityBridgeOptions } from '../js/core/activity-bridge.ts';

// ── Sahte sınırlar ───────────────────────────────────────────────────────────

function makeHarness(overrides: Partial<ActivityBridgeOptions> = {}) {
  const socketEmit = vi.fn();
  const pagePostMessage = vi.fn();
  const frameWindow = { postMessage: pagePostMessage } as unknown as Window;

  const options: ActivityBridgeOptions = {
    activityId: 'chess',
    channelId: 'channel-1',
    sessionId: 'session-abc',
    isHost: true,
    identity: { userId: 'user-1', displayName: 'Ali', avatarColor: '#ff0000' },
    socket: { emit: socketEmit },
    getFrameWindow: () => frameWindow,
    ...overrides,
  };
  const bridge = createActivityBridge(options);

  /** Sayfadan gelmiş gibi MessageEvent kur (source = köprünün çerçevesi). */
  function fromPage(data: unknown, o: { origin?: string; source?: unknown } = {}): void {
    bridge.handlePageMessage(new MessageEvent('message', {
      data,
      origin: o.origin ?? location.origin,
      source: (o.source ?? frameWindow) as Window,
    }));
  }

  return { bridge, socketEmit, pagePostMessage, frameWindow, fromPage };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('activity-bridge — chess (sayfa → socket)', () => {
  it('chess:ready → önce activity:join, sonra chess:join (sunucu katılım sırası)', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenCalledTimes(2);
    expect(h.socketEmit).toHaveBeenNthCalledWith(1, 'activity:join', { channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(2, 'chess:join', { channelId: 'channel-1' });
  });

  it('oturum kimliği uyuşmayan chess:ready yok sayılır (bayat çerçeve koruması)', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'BAŞKA-OTURUM' });
    h.fromPage({ type: 'chess:ready', channelId: 'başka-kanal', sessionId: 'session-abc' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('chess:move → cebirsel hamle kanala bağlanarak iletilir', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:move', from: 'e2', to: 'e4', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenCalledWith('chess:move', {
      channelId: 'channel-1', from: 'e2', to: 'e4', sessionId: 'session-abc',
    });
  });

  it('geçersiz kare biçimi (sunucunun reddedeceği) emit bile yapılmaz', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:move', from: 'z9', to: 'e4', channelId: 'channel-1', sessionId: 'session-abc' });
    h.fromPage({ type: 'chess:move', from: '', to: '', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — chess (socket → sayfa)', () => {
  it('chess:move_applied sayfaya sessionId ENJEKTE EDİLEREK iletilir (sunucu taşımaz)', () => {
    const h = makeHarness();
    const move = { from: [6, 4], to: [4, 4] };
    const state = { board: [], turn: 'b', whiteUserId: 'user-1', blackUserId: 'user-2' };
    h.bridge.handleSocketEvent('chess:move_applied', { move, state });
    // state İKİ koltuğu taşıdığından köprü önce chess:participants sentezler
    // (ikinci oyuncunun katılımı görünür olur), sonra hamleyi iletir.
    expect(h.pagePostMessage).toHaveBeenCalledTimes(2);
    expect(h.pagePostMessage.mock.calls[0][0]).toMatchObject({ type: 'chess:participants' });
    const [message, targetOrigin] = h.pagePostMessage.mock.calls[1];
    // Round 9: alıcı sandbox'lı çerçeve OPAK originlidir; somut bir origin
    // hedeflenemez (tarayıcı postMessage hedef origin'i alıcının origin'iyle
    // karşılaştırır — opak origin ancak '*' ile eşleşir). Güvenlik yapısal
    // olarak korunur: postMessage ÇERÇEVENİN KENDİ pencere nesnesi üzerinde
    // çağrılır, başka pencere bu mesajı ALAMAZ.
    expect(targetOrigin).toBe('*');
    expect(message).toMatchObject({ type: 'chess:move_applied', move, state, sessionId: 'session-abc' });
  });

  it('chess:invalid de sessionId iletilir (sayfa süzmesi için zorunlu)', () => {
    const h = makeHarness();
    h.bridge.handleSocketEvent('chess:invalid', { reason: 'Sıra sende değil.' });
    const [message] = h.pagePostMessage.mock.calls[0];
    expect(message).toMatchObject({ type: 'chess:invalid', reason: 'Sıra sende değil.', sessionId: 'session-abc' });
  });

  it('chess:started iki koltuk dolunca chess:participants sentezler ([0]=siyah, [1]=beyaz)', () => {
    const h = makeHarness({
      resolveUserName: (uid: string) => (uid === 'user-1' ? 'Ali' : uid === 'user-2' ? 'Veli' : null),
    });
    // Tek koltuk → henüz participants GÖNDERİLMEZ (bekleme perdesi erken kapanmasın)
    h.bridge.handleSocketEvent('chess:started', { state: { whiteUserId: 'user-1', blackUserId: null } });
    expect(h.pagePostMessage).not.toHaveBeenCalled();
    // İkinci koltuk doluyor
    h.bridge.handleSocketEvent('chess:joined', { color: 'b', state: { whiteUserId: 'user-1', blackUserId: 'user-2' } });
    expect(h.pagePostMessage).toHaveBeenCalledTimes(1);
    const [message] = h.pagePostMessage.mock.calls[0];
    expect(message).toMatchObject({
      type: 'chess:participants',
      participants: [
        { userId: 'user-2', name: 'Veli' },   // [0] → siyah isim slotu (sayfa sözleşmesi)
        { userId: 'user-1', name: 'Ali' },    // [1] → beyaz isim slotu
      ],
    });
  });

  it('isim çözümlenemezse sayfanın kendi fallback değerleri korunur', () => {
    const h = makeHarness();   // resolveUserName yok
    h.bridge.handleSocketEvent('chess:started', { state: { whiteUserId: 'user-1', blackUserId: 'user-2' } });
    const [message] = h.pagePostMessage.mock.calls[0];
    expect(message).toMatchObject({
      participants: [
        { userId: 'user-2', name: 'Siyah' },
        { userId: 'user-1', name: 'Beyaz' },
      ],
    });
  });
});

describe('activity-bridge — draw-together (iki aşamalı el sıkışma)', () => {
  function drawHarness(overrides: Partial<ActivityBridgeOptions> = {}) {
    return makeHarness({ activityId: 'draw-together', isHost: true, ...overrides });
  }

  it('aleni ready → sayfaya init kimliği gönderilir (userId, isim, renk, host)', () => {
    const h = drawHarness();
    h.fromPage({ type: 'draw-together:ready' });
    expect(h.pagePostMessage).toHaveBeenCalledTimes(1);
    const [message, targetOrigin] = h.pagePostMessage.mock.calls[0];
    // Round 9: hedef '*' — alıcı opak originli sandbox çerçevesi (bkz. yukarı).
    expect(targetOrigin).toBe('*');
    expect(message).toMatchObject({
      type: 'draw-together:init',
      channelId: 'channel-1',
      sessionId: 'session-abc',
      userId: 'user-1',
      displayName: 'Ali',
      avatarColor: '#ff0000',
      isHost: true,
    });
  });

  it('ready {channelId, sessionId} → activity:join + draw:join (sunucu İKİSİNİ de ister)', () => {
    const h = drawHarness();
    h.fromPage({ type: 'draw-together:ready', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(1, 'activity:join', { channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(2, 'draw:join', { channelId: 'channel-1', sessionId: 'session-abc' });
  });

  it('draw-together:send beyaz listeli olayı channelId OTORİTER değeriyle iletir', () => {
    const h = drawHarness();
    h.fromPage({
      type: 'draw-together:send',
      event: 'draw:stroke',
      payload: { channelId: 'sahte-kanal', strokeId: 's1', points: [{ x: 1, y: 2 }] },
    });
    expect(h.socketEmit).toHaveBeenCalledTimes(1);
    expect(h.socketEmit).toHaveBeenCalledWith('draw:stroke', {
      channelId: 'channel-1',          // sayfanın iddiası ezildi
      strokeId: 's1',
      points: [{ x: 1, y: 2 }],
    });
  });

  it('beyaz liste DIŞI olay asla iletilmez (keyfi socket emit yok)', () => {
    const h = drawHarness();
    for (const event of ['admin:deleteServer', 'message:send', 'channel:join', 'draw:evil', 'chess:move']) {
      h.fromPage({ type: 'draw-together:send', event, payload: { channelId: 'channel-1' } });
    }
    h.fromPage({ type: 'draw-together:send', event: 'draw:stroke', payload: null });  // yük nesne değil
    h.fromPage({ type: 'bilinmeyen:tip' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — draw-together (socket → sayfa önek çevirisi)', () => {
  function drawHarness() {
    return makeHarness({ activityId: 'draw-together' });
  }

  it.each([
    ['draw:state', { strokes: [], participants: [] }, 'draw-together:state'],
    ['draw:stroke', { id: 's1', userId: 'user-2' }, 'draw-together:stroke'],
    ['draw:stroke-end', { strokeId: 's1', points: [] }, 'draw-together:stroke-end'],
    ['draw:undo', { strokeId: 's1' }, 'draw-together:undo'],
    ['draw:clear', { byUserId: 'user-1' }, 'draw-together:clear'],
    ['draw:cursor', { userId: 'user-2', x: 0.5, y: 0.5 }, 'draw-together:cursor'],
    ['draw:participant-joined', { userId: 'user-2', displayName: 'Veli' }, 'draw-together:participant-joined'],
    ['draw:participant-left', { userId: 'user-2' }, 'draw-together:participant-left'],
    ['draw:error', { message: 'Geçersiz' }, 'draw-together:error'],
  ])('%s → %s', (socketEvent, payload, pageType) => {
    const h = drawHarness();
    h.bridge.handleSocketEvent(socketEvent, payload);
    expect(h.pagePostMessage).toHaveBeenCalledTimes(1);
    const [message] = h.pagePostMessage.mock.calls[0];
    expect(message).toMatchObject({ type: pageType, ...payload as Record<string, unknown> });
  });

  it('iletilmeyen draw olayları (draw:tool, draw:host-changed) sayfaya çıkmaz', () => {
    const h = drawHarness();
    h.bridge.handleSocketEvent('draw:tool', { tool: 'eraser' });
    h.bridge.handleSocketEvent('draw:host-changed', { hostUserId: 'user-2' });
    h.bridge.handleSocketEvent('draw:yeni-bilinmeyen', {});
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — kenar yolları ve savunma dalları', () => {
  it('chess:started kayıt olmayan state ile koltuk izlemez, sayfaya bir şey gönderilmez', () => {
    const h = makeHarness();
    h.bridge.handleSocketEvent('chess:started', { state: null });
    h.bridge.handleSocketEvent('chess:started', { state: 'dizge' });
    h.bridge.handleSocketEvent('chess:started', null);
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });

  it('koltuk kimliği dizge DEĞİLSE koltuk boş sayılır (participants gönderilmez)', () => {
    const h = makeHarness();
    h.bridge.handleSocketEvent('chess:started', { state: { whiteUserId: 123, blackUserId: 'user-2' } });
    expect(h.pagePostMessage).not.toHaveBeenCalled();   // beyaz koltuk dolmadı
  });

  it('chess:move oturum kimliği uyuşmayan çerçeveden gelirse iletilmez', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:move', from: 'e2', to: 'e4', channelId: 'channel-1', sessionId: 'BASKA-OTURUM' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('chess:move from/to dizge değilse emit yapılmaz', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:move', from: 7, to: 'e4', channelId: 'channel-1', sessionId: 'session-abc' });
    h.fromPage({ type: 'chess:move', from: 'e2', to: null, channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('draw hazır yanıtı oturum uyuşmuyorsa katılım yapılmaz', () => {
    const h = makeHarness({ activityId: 'draw-together' });
    h.fromPage({ type: 'draw-together:ready', channelId: 'channel-1', sessionId: 'BASKA-OTURUM' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('draw-together:send olay adı dizge değilse yok sayılır', () => {
    const h = makeHarness({ activityId: 'draw-together' });
    h.fromPage({ type: 'draw-together:send', event: 5, payload: { channelId: 'channel-1' } });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('bilinmeyen chess olayı köprüden sayfaya çıkmaz (switch default)', () => {
    const h = makeHarness();
    h.bridge.handleSocketEvent('chess:yeni-bilinmeyen', { herSey: true });
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });

  it('draw olayı kayıt olmayan yük ile iletilmez', () => {
    const h = makeHarness({ activityId: 'draw-together' });
    h.bridge.handleSocketEvent('draw:state', null);
    h.bridge.handleSocketEvent('draw:stroke', 'dizge');
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });

  it('sayfa mesajı kayıt değilse veya tip dizge değilse yok sayılır', () => {
    const h = makeHarness();
    h.fromPage(null);
    h.fromPage('dizge');
    h.fromPage({ type: 5 });
    expect(h.socketEmit).not.toHaveBeenCalled();
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — opak origin uyumu (Round 9: allow-same-origin kaldırıldı)', () => {
  it("sandbox'lı sayfa (origin 'null') mesajları KABUL edilir — source kimliği asıl denetimdir", () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'null' });
    expect(h.socketEmit).toHaveBeenCalledTimes(2);
    expect(h.socketEmit).toHaveBeenNthCalledWith(1, 'activity:join', { channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(2, 'chess:join', { channelId: 'channel-1' });
  });

  it("opak origin ANCAK kendi çerçeve penceremizden geçer — source tanımsızsa reddedilir", () => {
    const h = makeHarness({ getFrameWindow: () => null });
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'null' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('opak originli draw sayfası da iki aşamalı el sıkışmayı tamamlar', () => {
    const h = makeHarness({ activityId: 'draw-together' });
    h.fromPage({ type: 'draw-together:ready' }, { origin: 'null' });
    expect(h.pagePostMessage).toHaveBeenCalledTimes(1);   // init kimliği gitti
    h.fromPage({ type: 'draw-together:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'null' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(1, 'activity:join', { channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).toHaveBeenNthCalledWith(2, 'draw:join', { channelId: 'channel-1', sessionId: 'session-abc' });
  });

  it('yabancı origin (opak da değil, bizim de değil) yine reddedilir', () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'https://evil.example' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('çerçeve penceresinden gelen YABANCI origin opak kabulüne sızamaz', () => {
    const h = makeHarness();
    // source DOĞRU pencere ama origin ikisinden de değil → reddedilmeli.
    // (Böyle bir pencere gerçekte olamaz — bir pencerenin origin'i kendisidir;
    // iddia, kaynak denetiminin ihmal edilmediğini regreseyonlar.)
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'https://framed.example' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — güvenlik sınırları', () => {
  it("farklı origin'den gelen mesaj yok sayılır", () => {
    const h = makeHarness();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { origin: 'https://evil.example' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('farklı pencereden (source) gelen mesaj yok sayılır', () => {
    const h = makeHarness();
    const baskaPencere = { postMessage: vi.fn() } as unknown as Window;
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' }, { source: baskaPencere });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('çerçeve penceresi yokken (getFrameWindow null) mesaj yok sayılır', () => {
    const h = makeHarness({ getFrameWindow: () => null });
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('dispose sonrası ne soket emit ne sayfa postMessage yapılır', () => {
    const h = makeHarness();
    h.bridge.dispose();
    h.fromPage({ type: 'chess:ready', channelId: 'channel-1', sessionId: 'session-abc' });
    h.bridge.handleSocketEvent('chess:move_applied', { move: {}, state: {} });
    expect(h.socketEmit).not.toHaveBeenCalled();
    expect(h.pagePostMessage).not.toHaveBeenCalled();
  });
});

describe('activity-bridge — draw-together saved whiteboards (D10-11-07)', () => {
  const DRAW = { activityId: 'draw-together' as const };
  const ID = '0b6f9d2e-4f43-4c51-9d1e-1f0c2a3b4c5d';

  it('the page’s words go with init; with none given the page gets an empty set', () => {
    const h = makeHarness({ ...DRAW, labels: { save: 'Save' } });
    h.fromPage({ type: 'draw-together:ready' });
    expect(h.pagePostMessage.mock.calls[0]![0]).toMatchObject({ type: 'draw-together:init', labels: { save: 'Save' } });
    const bare = makeHarness(DRAW);
    bare.fromPage({ type: 'draw-together:ready' });
    expect(bare.pagePostMessage.mock.calls[0]![0]).toMatchObject({ labels: {} });
  });

  it('save and open go out with the bridge’s own channel; their answers come back to the page', () => {
    const h = makeHarness(DRAW);
    h.fromPage({ type: 'draw-together:send', event: 'draw:save-board', payload: { channelId: 'other', title: 'Plan', boardId: ID, version: 2 } });
    h.fromPage({ type: 'draw-together:send', event: 'draw:open-board', payload: { boardId: ID } });
    expect(h.socketEmit.mock.calls).toEqual([
      ['draw:save-board', { channelId: 'channel-1', title: 'Plan', boardId: ID, version: 2 }],
      ['draw:open-board', { channelId: 'channel-1', boardId: ID }],
    ]);
    h.bridge.handleSocketEvent('draw:board-saved', { board: { id: ID, title: 'Plan', version: 3 }, byUserId: 'u', displayName: 'U' });
    h.bridge.handleSocketEvent('draw:board-opened', { boardId: ID, title: 'Plan', version: 3, byUserId: 'u' });
    h.bridge.handleSocketEvent('draw:board-error', { code: 'CHANGED' });
    expect(h.pagePostMessage.mock.calls.map((c) => (c[0] as { type: string }).type))
      .toEqual(['draw-together:board-saved', 'draw-together:board-opened', 'draw-together:board-error']);
  });

  it('the host reads the list for the page and passes only the summaries, marking the user’s own', async () => {
    const listBoards = vi.fn().mockResolvedValue({
      boards: [
        { id: ID, title: 'Plan', strokeCount: 3, version: 2, createdBy: 'user-1', updatedAt: 9, strokes: [{ secret: true }] },
        { id: 'bad id/../x', title: 'Odd', strokeCount: 1, version: 1, createdBy: 'u2', updatedAt: 1 },
        { id: 'b-2', title: 'Theirs', strokeCount: 0, version: 1, createdBy: null, updatedAt: 2 },
      ],
      may: { save: true, manage: 'yes' },
    });
    const h = makeHarness({ ...DRAW, listBoards });
    h.fromPage({ type: 'draw-together:list-boards', channelId: 'channel-1', sessionId: 'stale' });
    expect(listBoards).not.toHaveBeenCalled();
    h.fromPage({ type: 'draw-together:list-boards', channelId: 'channel-1', sessionId: 'session-abc' });
    await vi.waitFor(() => expect(h.pagePostMessage).toHaveBeenCalled());
    expect(h.pagePostMessage.mock.calls[0]![0]).toEqual({
      type: 'draw-together:boards',
      boards: [
        { id: ID, title: 'Plan', strokeCount: 3, version: 2, mine: true, updatedAt: 9 },
        { id: 'b-2', title: 'Theirs', strokeCount: 0, version: 1, mine: false, updatedAt: 2 },
      ],
      may: { save: true, manage: false },
    });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('a list the host could not read reaches the page as a failure', async () => {
    const h = makeHarness({ ...DRAW, listBoards: vi.fn().mockRejectedValue(new Error('403')) });
    h.fromPage({ type: 'draw-together:list-boards', channelId: 'channel-1', sessionId: 'session-abc' });
    await vi.waitFor(() => expect(h.pagePostMessage).toHaveBeenCalled());
    expect(h.pagePostMessage.mock.calls[0]![0]).toMatchObject({ type: 'draw-together:boards', boards: [], failed: true });
  });

  it('the host reads the earlier versions of a board for the page, and passes only what each was (D10-20-10)', async () => {
    const listBoardVersions = vi.fn().mockResolvedValue({
      versions: [
        { version: 2, title: 'Plan', strokeCount: 3, savedAt: 9, strokes: [{ secret: true }], savedBy: 'u' },
        { version: 0, title: 'Bad', strokeCount: 1, savedAt: 1 },
        { version: 1, title: 'First', strokeCount: 'x', savedAt: 'y' },
      ],
    });
    const h = makeHarness({ ...DRAW, listBoardVersions });
    h.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'stale', boardId: ID });
    h.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'session-abc', boardId: '../../x' });
    h.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'session-abc' });
    expect(listBoardVersions).not.toHaveBeenCalled();
    h.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'session-abc', boardId: ID });
    expect(listBoardVersions.mock.calls).toEqual([[ID]]);
    await vi.waitFor(() => expect(h.pagePostMessage).toHaveBeenCalled());
    expect(h.pagePostMessage.mock.calls[0]![0]).toEqual({
      type: 'draw-together:board-versions',
      boardId: ID,
      versions: [{ version: 2, title: 'Plan', strokeCount: 3, savedAt: 9 }, { version: 1, title: 'First', strokeCount: 0, savedAt: 0 }],
    });
    expect(h.socketEmit).not.toHaveBeenCalled();
  });

  it('versions the host could not read reach the page as a failure; opening one goes to the server as any board', async () => {
    const h = makeHarness({ ...DRAW, listBoardVersions: vi.fn().mockRejectedValue(new Error('403')) });
    h.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'session-abc', boardId: ID });
    await vi.waitFor(() => expect(h.pagePostMessage).toHaveBeenCalled());
    expect(h.pagePostMessage.mock.calls[0]![0]).toEqual({ type: 'draw-together:board-versions', boardId: ID, versions: [], failed: true });
    h.fromPage({ type: 'draw-together:send', event: 'draw:open-board', payload: { channelId: 'elsewhere', boardId: ID, version: 1 } });
    expect(h.socketEmit).toHaveBeenLastCalledWith('draw:open-board', { channelId: 'channel-1', boardId: ID, version: 1 });
    const bare = makeHarness(DRAW);
    bare.fromPage({ type: 'draw-together:list-board-versions', channelId: 'channel-1', sessionId: 'session-abc', boardId: ID });
    expect(bare.pagePostMessage).not.toHaveBeenCalled();
  });

  it('a download asks the host only for a board id of the right shape, and only from this session', () => {
    const downloadBoard = vi.fn();
    const h = makeHarness({ ...DRAW, downloadBoard });
    h.fromPage({ type: 'draw-together:download-board', channelId: 'channel-1', sessionId: 'session-abc', boardId: '../../account' });
    h.fromPage({ type: 'draw-together:download-board', channelId: 'channel-1', sessionId: 'old', boardId: ID });
    h.fromPage({ type: 'draw-together:download-board', channelId: 'channel-1', sessionId: 'session-abc', boardId: ID });
    expect(downloadBoard.mock.calls).toEqual([[ID]]);
  });

  it('a chess bridge, or one with no list given, ignores these asks', () => {
    const chess = makeHarness({ listBoards: vi.fn(), downloadBoard: vi.fn() });
    chess.fromPage({ type: 'draw-together:list-boards', channelId: 'channel-1', sessionId: 'session-abc' });
    const bare = makeHarness(DRAW);
    bare.fromPage({ type: 'draw-together:list-boards', channelId: 'channel-1', sessionId: 'session-abc' });
    bare.fromPage({ type: 'draw-together:download-board', channelId: 'channel-1', sessionId: 'session-abc', boardId: ID });
    expect(chess.pagePostMessage).not.toHaveBeenCalled();
    expect(bare.pagePostMessage).not.toHaveBeenCalled();
  });
});
