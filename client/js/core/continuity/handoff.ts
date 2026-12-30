// client/js/core/continuity/handoff.ts — Bridge Continuity (D10-17; server/routes/accountHandoff.ts). Offer what one is
// doing to another of one's own devices, and take up what another device offers, only when the person here says so.
// Loaded the first time it is needed (handoff-listen.ts, the panel).
import { t } from '../i18n/reactive.svelte.ts';
import { apiFetch } from '../api-fetch.ts';
import { BridgeRegistry } from '../bridge-registry.ts';
import { confirmProductAction } from '../product-dialog.ts';
import { nativeDeepLinkRegistryDeps, routeNativeDeepLink } from '../native-deeplink.ts';
import { flushLocalFirstDraft, persistLocalFirstDraft } from '../local-first/draft-runtime.ts';

export type HandoffKind = 'conversation' | 'message' | 'link' | 'call' | 'game' | 'clipboard';
export interface Device { id: string; client: string | null; usedAt: number | null; online: boolean }
export interface Offer { id: string; kind: HandoffKind; from: { id: string; client: string | null }; notice: Record<string, unknown>; expiresAt: number }
export type Payload =
  | { kind: 'conversation'; place: 'channel'; serverId: string; channelId: string; draft: string }
  | { kind: 'conversation'; place: 'dm'; userId: string; draft: string }
  | { kind: 'conversation'; place: 'gdm'; groupId: string; draft: string }
  | { kind: 'message'; serverId?: string; channelId: string; messageId: string }
  | { kind: 'link'; url: string }
  | { kind: 'call'; serverId: string; channelId: string; camera: boolean }
  | { kind: 'game'; serverId?: string; channelId: string; activity: string }
  | { kind: 'clipboard'; text: string };

type Answer = { status: number; body: Record<string, unknown> };
async function ask(method: string, path: string, body?: object): Promise<Answer> {
  try {
    const r = await apiFetch(`/api/account/handoff${path}`, body
      ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  } catch { return { status: 0, body: {} }; }
}
const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;

/** A session as the person knows it: "Firefox · Linux", "Bridge for phones · Android". */
export function deviceName(client: string | null | undefined): string {
  const [app = '', system = '', tablet] = (client ?? '').split('/');
  const apps: Record<string, string> = {
    mobile: t('ho_app_mobile', 'Bridge telefon uygulaması'), desktop: t('ho_app_desktop', 'Bridge masaüstü'),
    chrome: 'Chrome', firefox: 'Firefox', safari: 'Safari', edge: 'Edge', opera: 'Opera', samsung: 'Samsung Internet',
  };
  const systems: Record<string, string> = { android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS', linux: 'Linux' };
  const parts = [apps[app] ?? (app && app !== 'other' ? app : t('ho_app_unknown', 'Başka bir cihaz')), systems[system]].filter(Boolean);
  return `${parts.join(' · ')}${tablet ? ` (${t('ho_tablet', 'tablet')})` : ''}`;
}

/** What an offer is, in words, from what the other device was told (never its contents). */
export function offerWords(kind: HandoffKind, notice: Record<string, unknown> = {}): string {
  switch (kind) {
    case 'conversation': return notice.hasDraft ? t('ho_what_conversation_draft', 'bir sohbet ve yarım kalan yazın') : t('ho_what_conversation', 'bir sohbet');
    case 'message': return t('ho_what_message', 'bir mesaj ve dosyası');
    case 'link': return t('ho_what_link', 'bir bağlantı');
    case 'call': return notice.camera ? t('ho_what_video', 'görüntülü bir görüşme') : t('ho_what_call', 'sesli bir görüşme');
    case 'game': return t('ho_what_game', 'bir oyun');
    default: return t('ho_what_clipboard', 'panoya kopyaladığın metin');
  }
}

export function refusalWords(code: unknown): string {
  switch (code) {
    case 'NO_SUCH_DEVICE': return t('ho_err_device', 'Bu cihazda artık oturum açık değil.');
    case 'CLIPBOARD_OFF': return t('ho_err_clipboard', 'Pano aktarımı kapalı.');
    case 'TOO_MANY_OFFERS': return t('ho_err_many', 'Çok fazla teklif bekliyor; biraz sonra yeniden dene.');
    case 'HANDOFF_GONE': return t('ho_err_gone', 'Bu teklifin süresi doldu ya da geri alındı.');
    case 'SENDER_GONE': return t('ho_err_sender', 'Teklif eden cihazın oturumu kapandı.');
    case 'INVALID_LINK': return t('ho_err_link', 'Yalnız http:// ve https:// bağlantıları gönderilebilir.');
    case 'NO_SESSION': return t('ho_err_session', 'Bu cihazda yeniden oturum aç.');
    default: return t('ho_err_failed', 'Olmadı. Yeniden dene.');
  }
}

export async function listDevices(): Promise<{ devices: Device[]; clipboard: boolean } | { error: string }> {
  const a = await ask('GET', '/devices');
  if (!ok(a)) return { error: a.status === 0 ? t('ui_offline_waiting') : refusalWords(a.body.code) };
  const devices = (a.body.devices as Device[]) ?? [];
  devices.sort((x, y) => Number(y.online) - Number(x.online) || Number(y.usedAt ?? 0) - Number(x.usedAt ?? 0));
  return { devices, clipboard: (a.body.continuity as { clipboard?: boolean } | undefined)?.clipboard === true };
}

export async function setClipboard(on: boolean): Promise<string | null> {
  const a = await ask('PUT', '/settings', { clipboard: on });
  return ok(a) ? null : refusalWords(a.body.code);
}

export async function offer(to: string, payload: Payload): Promise<{ id: string } | { error: string }> {
  const { kind, ...rest } = payload;
  const a = await ask('POST', '', { to, kind, payload: rest });
  return ok(a) ? { id: String(a.body.id) } : { error: a.status === 0 ? t('ui_offline_waiting') : refusalWords(a.body.code) };
}

export async function takeBack(id: string): Promise<void> { await ask('POST', `/${encodeURIComponent(id)}/decline`); }

/** What this device is doing now that another could carry on. */
export function whatIsHere(): Payload[] {
  const out: Payload[] = [];
  const rtc = BridgeRegistry.get<{ isInVoice?: () => boolean; currentChannelId?: string | null; currentServerId?: string | null }>('rtc');
  const game = BridgeRegistry.has('getActivityState') ? BridgeRegistry.call<{ activity: string; channelId: string } | null>('getActivityState') : null;
  if (rtc?.isInVoice?.() && rtc.currentChannelId && rtc.currentServerId) {
    const control = BridgeRegistry.has('voicePanel:getControlState') ? BridgeRegistry.call<{ videoOn?: boolean } | null>('voicePanel:getControlState') : null;
    if (game?.channelId === rtc.currentChannelId) out.push({ kind: 'game', serverId: rtc.currentServerId, channelId: rtc.currentChannelId, activity: game.activity });
    out.push({ kind: 'call', serverId: rtc.currentServerId, channelId: rtc.currentChannelId, camera: control?.videoOn === true });
  }
  const channel = BridgeRegistry.has('getCurrentChannel') ? BridgeRegistry.call<{ _id?: string; type?: string; serverId?: string } | null>('getCurrentChannel') : null;
  const server = BridgeRegistry.has('getCurrentServer') ? BridgeRegistry.call<{ _id?: string } | null>('getCurrentServer') : null;
  const serverId = channel?.serverId ?? server?._id;
  if (channel?._id && serverId && (channel.type ?? 'text') !== 'voice') {
    const draft = BridgeRegistry.has('getDraft') ? String(BridgeRegistry.call<string>('getDraft') ?? '') : '';
    out.push({ kind: 'conversation', place: 'channel', serverId, channelId: channel._id, draft: draft.slice(0, 2000) });
  }
  return out;
}

function me(): string {
  const who = BridgeRegistry.has('getMe') ? BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe') : null;
  return who?._id ?? who?.id ?? '';
}

/** Carries out what was accepted, through the same paths a person here would take; every check of them still holds. */
export async function carryOut(p: Payload): Promise<boolean> {
  switch (p.kind) {
    case 'conversation': {
      if (p.place === 'channel') {
        const userId = me();
        if (p.draft && userId) {
          const identity = { userId, kind: 'channel' as const, conversationId: p.channelId, serverId: p.serverId };
          persistLocalFirstDraft(identity, p.draft, false);
          await flushLocalFirstDraft(identity);
        }
        return routeNativeDeepLink({ kind: 'channel', channelId: p.channelId, serverId: p.serverId }, nativeDeepLinkRegistryDeps);
      }
      return routeNativeDeepLink(p.place === 'dm' ? { kind: 'dm', userId: p.userId } : { kind: 'gdm', groupId: p.groupId }, nativeDeepLinkRegistryDeps);
    }
    case 'message':
      return routeNativeDeepLink({ kind: 'channel', channelId: p.channelId, messageId: p.messageId, ...(p.serverId ? { serverId: p.serverId } : {}) }, nativeDeepLinkRegistryDeps);
    case 'call':
    case 'game':
      // The call is joined here anew, through the SFU's own checks; the game running in it is found by the usual list.
      return routeNativeDeepLink({ kind: 'channel', channelId: p.channelId, ...(p.serverId ? { serverId: p.serverId } : {}) }, nativeDeepLinkRegistryDeps);
    case 'link':
      window.open(p.url, '_blank', 'noopener,noreferrer');
      return true;
    default:
      try { await navigator.clipboard.writeText(p.text); return true; } catch { return false; }
  }
}

/** Another device offers something: the person here decides, and nothing happens without them. */
export async function receive(o: Offer): Promise<void> {
  const what = offerWords(o.kind, o.notice);
  const link = o.kind === 'link';
  const yes = await confirmProductAction({
    title: t('ho_receive_title', 'Burada devam edilsin mi?'),
    message: t('ho_receive_message', undefined, { device: deviceName(o.from.client), what }),
    ...(link ? { warning: t('ho_receive_link', 'Bağlantının adresi kabul edince gösterilir ve yeni bir sekmede açılır.') } : {}),
    confirmLabel: t('ho_continue', 'Devam et'),
    cancelLabel: t('ho_decline', 'Hayır'),
  });
  if (!yes) { await ask('POST', `/${encodeURIComponent(o.id)}/decline`); return; }
  const a = await ask('POST', `/${encodeURIComponent(o.id)}/accept`);
  if (!ok(a)) { BridgeRegistry.call('toast', a.status === 0 ? t('ui_offline_waiting') : refusalWords(a.body.code), 'error'); return; }
  const payload = a.body.payload as Payload;
  if (payload.kind === 'link') {
    // The address is shown before it is opened: it came from another device of the person, but is opened only on their word.
    const open = await confirmProductAction({ title: t('ho_open_link', 'Bağlantı açılsın mı?'), message: payload.url, confirmLabel: t('ho_open', 'Aç') });
    if (!open) return;
  }
  const done = await carryOut(payload);
  if (payload.kind === 'clipboard') BridgeRegistry.call('toast', done ? t('ho_clipboard_done', 'Metin panoya kopyalandı.') : t('ho_clipboard_failed', 'Metin panoya kopyalanamadı.'), done ? 'success' : 'error');
}

/** Offers that came while this device was not connected and are still good. */
export async function pending(): Promise<Offer[]> {
  const a = await ask('GET', '/pending');
  return ok(a) ? ((a.body.offers as Offer[]) ?? []) : [];
}
